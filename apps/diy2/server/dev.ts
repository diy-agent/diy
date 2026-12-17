// server/dev.ts —— **单端口**开发入口：vite 以 middleware 方式挂进 diy2 自己的 HTTP server。
//
// 为什么不再「vite 一个端口 + API 一个端口 + /api 代理」（##dev-app 构建对齐）：
//   · dev 与 prod 的拓扑不一致 —— prod 一个进程一个地址，dev 两个端口加代理，
//     于是「哪个是入口 URL」每次都要问人，`/api` 的 SSE 还要穿过代理（缓冲 / 断连坑）；
//   · 端口要两处硬编码（vite `--port`、代理目标），改一处就静默连错；
//   · 两个进程两套日志两份 pid，`stop` 只能按端口杀（会误杀长连接的客户端）。
// 现在：一个端口、同源、无代理；UI 走 vite transform（HMR 仍由 vite 的 WS 提供，
// 复用同一个 HTTP server 的 upgrade 通道），/api 走同一个进程内的 handler。
//
// 参数面同生产入口（src/cli/options 的 devOptions，缺省 mode = development），
// **不读** `DIY2_*` 环境变量：dev 入口的环境写死在代码里（development），
// 于是「外层 shell 漏出 production → 一次实验写脏真库」这条路从根上没了。
//
// 退出码：75 = 「服务端代码变了，请重启我」（sha.sh dev 的看护循环据此重起）；
// 0 / 其他 = 正常退出 / 真失败，由看护循环原样透传。

import { createServer } from 'node:http';
import { watch } from 'node:fs';
import { join } from 'node:path';

import { createServer as createViteServer } from 'vite';

import { describeConfig, modelConfigHint, resolveConfig } from './config';
import { declareRuntimeEnv } from './runtime-env';
import { markAgentHosted } from './agent-hosted';
import { contentCapturePlanOf } from '@diy-agent/agent';
import { installAppLog } from './log';
import { installTracing, traceCapText } from './trace';
import { announce, retract } from './registry';
import { createDiy2App } from './app';
import { resumeIfEnabled, resumeNotice } from './resume';
import { startRetentionSweep } from './retention';
import { createMigrateModeApp, probeMigration } from './migrate-mode';
import { listenWithStickyPort } from './listen';
import { autoStartOnBoot, formatServiceStatus, superviseOnBoot } from './services';
import { liveMonitorConfig } from './monitor-config';
import { devOptions, parseEntryOptions, toOverrides } from '../src/cli/options';
import { createDevChaos } from './dev-chaos';

/** 看护循环约定的「请重启」退出码（`sysexits.h` 的 EX_TEMPFAIL） */
export const RESTART_CODE = 75;

const USAGE = `用法：npx tsx server/dev.ts [options]

options:
  --launch <名字>        入口名（缺省 lab；只是标签，不决定路径）
  --home <dir>           数据根（**必给**；./sha.sh dev 传 run/diy2/<launch>）
  -p, --port <n>         端口；0 = 内核分配（缺省沿用 <home>/app.port）
      --name <名字>       实例名
      --mode <...>       运行环境（缺省 development；显式 production 需配 --allow-prod-home）
      --tools <shell|files>
                         工具面（缺省 shell）
      --web-dir <dir>    UI 产物目录（dev 不用：页面与 HMR 由挂进同一 server 的 vite 提供）
      --allow-prod-home  显式放行生产数据根
      --resume <auto|off>
                         启动时自动恢复未投递消息（缺省 off —— 启动后由恢复清单列出来让人勾选；
                         auto 只续「上次重启断掉的」）
  -h, --help             本帮助`;

const options = parseEntryOptions(devOptions, process.argv.slice(2), USAGE);
if (options.exit !== null) process.exit(options.exit);

const config = await resolveConfig({
    moduleDir: import.meta.dirname,
    /*
     * 用户敲命令时所在的目录（`sha.sh` 在 `cd` 到脚本目录之前把它存进环境变量）。
     *
     * 为什么不能直接用 `process.cwd()`：`sha.sh` 开篇就 `cd "$SCRIPT_DIR"`，
     * 于是进程的 cwd 是 `apps/diy2` —— 拿它当 bot 的工作目录，bot 就在
     * 源码子目录里干活（错得很隐蔽，所以留这段注释）。
     */
    ...(process.env.LAUNCH_DIR === undefined || process.env.LAUNCH_DIR === ''
        ? {}
        : { launchDir: process.env.LAUNCH_DIR }),
    mode: options.input.mode,
    overrides: toOverrides(options.input),
});
// 下游包的身份信号**必须在一切读 env 的装配之前**写完（DIY_HOME / DIY_MODEL_CONFIG / DIY_ENV）
// —— 顺序不是洁癖：`installTracing` 之后的启动行要报告「正文捕获开没开」，那条裁决读的正是
// `process.env.DIY_ENV`；晚一步就会读到外层 shell 继承来的值（见 ./runtime-env）。
declareRuntimeEnv({ home: config.home, modelConfigPath: config.modelConfigPath, env: config.env });
// 本进程及其全部子进程（bot 的 bash / 后台 job）=「从实例里长出来的」—— CLI 据此拒绝
// agent 对生产实例的 web / stop（#119；见 ./agent-hosted）。
markAgentHosted();

// dev 入口也装配日志：agent 的 onError 走 OTel 接口（默认 noop），不装就只有文件里看得见
// —— 开发时反而更要看终端。装配在 config 之后（要 home）。
const appLog = installAppLog({
    home: config.home,
    level: process.env['DIY_LOG_LEVEL'],
    env: config.env,
    launch: config.launch,
});
const boot = appLog.open('dev');
// 调用链与生产入口同一处裁决（./trace）：dev 的 env 是 development ⇒ 全采。
// 缺省就落 <home>/log/trace/（自包含）；给了 OTEL_EXPORTER_OTLP_ENDPOINT 再加一条 OTLP。
const tracing = installTracing({
    home: config.home,
    launch: config.launch,
    env: config.env,
    // 与生产入口同一处裁决（config 给布尔），trace 层不比 env
    sampleAll: config.traceSampleAll,
    // 外送出口挂起 / 恢复（##110）：只在状态迁移时喊一句，不刷屏
    log: (level, message, detail) => (level === 'warn' ? boot.warn(message, detail) : boot.info(message, detail)),
});
if (tracing.enabled && tracing.dir !== undefined) {
    // 与生产入口同一句话：正文捕获开没开（u12）—— dev 下缺省开，但值得人人看见
    const content = contentCapturePlanOf();
    boot.info('调用链落本地文件', {
        dir: tracing.dir,
        // 捕获永远开（u47）：本地这份**恒带正文**，只有外送受开关控
        content: `on (≤${String(content.maxChars)} 字/条；本地恒带)`,
        contentExported: content.enabled ? 'on' : 'off（外送只发元数据）',
        // 体积上限（u48）：正文默认开以后一轮 ~600KB，得让人知道盘上最多占多少
        cap: traceCapText(),
    });
    // 管道自检（u81）：与生产入口同一句 —— 探针没进内存环就是「埋点这一层没接上」，
    // 症状是执行视图整片空白，而日志里一个字都不会有。
    if (!tracing.probeOk) {
        boot.error('调用链自检失败：探针 span 没进内存环 —— 埋点这一层没接上，执行视图会看不到任何东西');
    }
}
// 与生产入口同一句话：推了外部后端就得让人一眼看见，否则「有没有上行」只能靠猜
if (tracing.enabled && tracing.exports.length > 0) {
    // 多出口时逐条列出来 —— 只说第一条会让人以为「另一个后端没推」
    for (const item of tracing.exports) {
        boot.info('调用链外送已开', { name: item.name, otlp: item.endpoint, auth: item.authSource });
    }
}
if (appLog.otlp !== undefined) boot.info('应用日志外送已开', { otlp: appLog.otlp, auth: appLog.authSource });
if (appLog.authSource === 'invalid') {
    boot.warn('OTLP 认证头没解析出任何键值：OTEL_EXPORTER_OTLP_HEADERS 应是 k=v,k2=v2');
}

for (const note of config.notes) boot.warn(note);

// dev 入口**不碰生产数据根**：即使有人显式 `--mode production`（或数据根本身在 `~/.diy` 下），
// 也必须再加 --allow-prod-home 才放行 —— 一次实验就写脏真库的代价太大。
// 判据（什么算生产根）在 config 一处（`config.homeIsProd`），这里只做处置（拒启 + 给出口）。
if (config.homeIsProd && options.input.allowProdHome !== true) {
    boot.error(`dev 入口拒绝使用生产数据根：${config.home}`);
    boot.error('请用 `./sha.sh dev`（数据根 run/diy2/lab），或加 --allow-prod-home');
    process.exit(1);
}
const hint = modelConfigHint(config);
if (hint !== null) boot.warn(hint);

const httpServer = createServer();
const portOf = (): number | null => {
    const address = httpServer.address();
    return typeof address === 'object' && address !== null ? address.port : null;
};
/**
 * 故障注入器 —— **dev 入口才建**（2026-12-06）。
 *
 * 原来是 dev 仓的一个独立代理进程：起代理 → 把 lab 的 `model.yaml` baseURL 指到 4517 → 才有故障。
 * 两个代价都很实在：验证要开两个 app；代理没起时那个 lab 的模型请求全挂（实测踩过）。
 * 现在这一跳落在本进程的 fetch 上，一个 app、一个端口、一个窗口就能验重试。
 * 语义（剧本解析 / 匹配 / 预算）不另写一份 —— 它就是 `@diy-agent/test-llm` 的 scenario 契约，
 * 与自动测试共用同一份（见 ./dev-chaos 文件头）。
 */
const chaos = createDevChaos({ log: (line) => boot.info(line) });
/** 命令行给的剧本（`--chaos status=500,epipe`）：逗号分隔，与面板上的 apply 同一套解析 */
const chaosInput = (options.input.chaos ?? '')
    .split(',')
    .map((line) => line.trim())
    .filter((line) => line !== '');
// 剧本可以从命令行起（`--chaos status=500`），也可以起来后在设置页那块面板上换
if (chaosInput.length > 0) {
    const applied = chaos.apply(chaosInput);
    if (applied.rejected.length > 0) boot.warn(`chaos：认不出这几条剧本，已忽略`, { rejected: applied.rejected });
    boot.info(`chaos：注入已开（${chaos.state().cites.join(',')}）—— 关掉用面板或 dev.off`);
}

// 前端监控 DSN（u64）：与生产入口同一套取值器（受管 Bugsink 起来后才下发）
const monitor = liveMonitorConfig(process.env, config);
const refreshMonitor = monitor.refresh;

const buildApp = () =>
    createDiy2App({
        config,
        tracing,
        monitor: monitor.get,
        // dev 的页面来自 vite，不来自 build/prod/web（null = 明确不要，不是「按配置来」）
        webDir: null,
        port: portOf,
        decorateFetch: chaos.decorate,
        devChaos: chaos,
    });

// ── 启动闸门（与生产入口 server/index.ts 同一套，2026-11-27）───────────────
// `createDiy2App()` 一上手就 openStore，而迁移是同步的 —— 不过这道闸门的话，
// lab 里根本看不到迁移屏，刷新一问「库已经是新的了」（实测踩到）。
// 先只读探一次：有待迁移就装「迁移态」，非 /api 的请求仍然交给 vite（页面照常渲染）。
const migration = probeMigration(config.dbPath);
if (migration.pending) {
    boot.info('库还有未完成的迁移，先停在迁移页', { applied: migration.applied, total: migration.total });
}

let app = migration.pending ? null : await buildApp();
/** 执行内容清理（#15）：与生产入口同一套（启动即扫 + 定时）；不进 createDiy2App，测试装配不受影响。 */
let stopRetentionSweep: (() => void) | undefined;
const startRetentionLoop = (): void => {
    stopRetentionSweep?.();
    stopRetentionSweep = startRetentionSweep({
        sweep: () => app?.sweepRetention() ?? Promise.resolve(undefined),
        intervalHours: config.retention.sweepIntervalHours,
        onResult: (result) => {
            const total =
                result.reasoningEntries +
                result.reasoningMessages +
                result.toolEntries +
                result.toolDirsRemoved +
                result.legacyTooloutRemoved;
            if (total > 0) boot.info('清理历史执行内容', { ...result });
        },
        onError: (error) => boot.warn('清理历史执行内容失败', { error: error instanceof Error ? error.message : String(error) }),
    });
};
const migrator = migration.pending
    ? await createMigrateModeApp({
          config,
          port: portOf,
          info: () => ({
              app: 'diy2',
              pid: process.pid,
              port: portOf() ?? (config.port === 0 ? null : config.port),
              home: config.home,
              env: config.env,
              variant: config.launch,
              launch: config.launch,
              name: config.name,
              tools: config.tools,
          }),
          // 上面已只读探过一次 —— 迁移态直接复用，别重复读库
          probe: migration,
          onDone: async () => {
              app = await buildApp();
              const restarted = app;
              startRetentionLoop();
              resumeIfEnabled(config, () => restarted.resume());
          },
      })
    : null;

const vite = await createViteServer({
    root: config.appRoot,
    appType: 'spa',
    server: {
        middlewareMode: true,
        // HMR 的 WebSocket 复用本 server 的 upgrade 通道（否则 vite 会另开 24678，
        // 多 worktree 并存时又变成「谁先起谁得」）
        ws: { server: httpServer },
    },
});

httpServer.on('request', (req, res) => {
    const pathname = (req.url ?? '/').split('?')[0] ?? '/';
    // `/metrics` 是给外部监控读的机器面，不属于 vite 的页面路由；必须走 app 的 handle。
    // 少了这条，dev 下 `/metrics` 会拿到 SPA 的 index.html（VictoriaMetrics 报「不是 Prometheus 文本」）。
    // `/repo/…` 同理（2026-11-29）：它是**仓库文档**的产物地址，vite 会把它当页面路由 → 一律回
    // index.html（实测点开是首页，`text/html` 同 etag）。产物链接点不开有一半是这里。
    if (
        pathname === '/api' ||
        pathname.startsWith('/api/') ||
        pathname === '/metrics' ||
        pathname.startsWith('/repo/')
    ) {
        // 迁移态只有迁移那几个接口能用，其余 /api 由它自己回 503
        void (app ?? migrator)!.handle(req, res);
        return;
    }
    vite.middlewares(req, res, () => {
        res.statusCode = 404;
        res.end('not found');
    });
});

// `/rpc` 的 WS：与 vite 的 HMR 共用 upgrade 通道（不是 `/rpc` 的一律不碰，留给 vite）
httpServer.on('upgrade', (req, socket, head) => {
    // 迁移态没有 RPC 面（库没迁完，业务请求一律拒）；但 HMR 的 socket 不能碰，留给 vite
    if (app !== null) app.handleUpgrade(req, socket, head);
});

// 端口粘性（`<home>/app.port`）：改服务端代码 → exit 75 → 看护循环重起；那边**不删**这个文件，
// 于是重启后还是同一个 URL —— 浏览器那边只是 HMR ws 断了重连，不用改书签。
// 被占用时回落到内核分配并重写记录（见 ./listen）；它只是「上次用的端口」，不证明谁在跑。
let port: number;
try {
    ({ port } = await listenWithStickyPort(config, httpServer));
} catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
        boot.error(`端口 ${config.port} 已被占用（显式指定的端口不会自动漂移）`);
        boot.error('换端口：--port <n> / --port 0；或先 ./sha.sh stop');
        process.exit(1);
    }
    boot.error('启动失败', {}, error);
    process.exit(1);
}
boot.info(`${describeConfig(config, port)} → http://127.0.0.1:${port}`);
boot.info('UI 走 vite（HMR 同端口）；改 server/ 或 entity-runtime 会自动重启，改 UI 不用');
await announce(config, port);

// 受管外部服务（##63，用户 2026-12-12「dev 开，服务就开」）：与生产入口同一道闸门。
// dev 重启循环（改服务端代码 → exit 75 → 重起）会再走一遍 —— 服务已在听就是**认领**，
// 不会起第二个（见 services.ts::startService）。
autoStartOnBoot(config, (status) => {
    const line = `外部服务 ${formatServiceStatus(status)}`;
    if (status.state === 'running') boot.info(line);
    else boot.warn(line);
    refreshMonitor();
});
// 自愈（u65）：与生产入口同一条（dev 重启循环会重开一个巡检 —— 服务已在跑，认领不会重复起）
const supervisor = superviseOnBoot(config, (line) => {
    boot.warn(line);
    refreshMonitor();
});

// 续跑同样排在监听之后（生产入口 `index.ts` 同一规矩）：先能连，再干活。
// 迁移态没有 app：迁完在 onDone 里 resume。
// **默认 off（2026-12-16 用户裁：禁止自动启动会话）**：启动后由恢复清单（界面标题栏）
// 列出「上次重启断掉的」让人勾选；显式 --resume auto 才自动（见 config.ts::resolveResume）。
const started = app;
const notice = resumeNotice(config);
if (notice !== null) boot.info(notice);
startRetentionLoop();
resumeIfEnabled(config, started === null ? undefined : () => started.resume());

// ── 服务端代码变更 → 请看护循环重启 ──────────────────────────────
// vite 的 HMR 只管浏览器侧模块图；`server/**` 与 `pkgs.ts/**`（工作区包源码）在服务端的
// 实例是普通 node 对象（sqlite 连接、房间聚合），热替换语义不安全 —— 重启进程才是对的。
const watchRoots = [join(config.appRoot, 'server')];
if (config.repoRoot !== null) watchRoots.push(join(config.repoRoot, 'pkgs.ts', 'agent', 'entity-runtime', 'src'));

let timer: NodeJS.Timeout | undefined;
const scheduleRestart = (file: string | null): void => {
    if (file !== null && /\.(d\.ts|tsbuildinfo)$/.test(file)) return;
    if (timer !== undefined) return; // 一次保存会连发多个事件：只认第一次，等它统一重启
    boot.info(`服务端代码变了${file === null ? '' : `（${file}）`} → 重启`);
    timer = setTimeout(() => {
        supervisor?.stop();
        stopRetentionSweep?.();
        app?.close();
        migrator?.close();
        void retract();
        void vite.close().finally(() => httpServer.close(() => process.exit(RESTART_CODE)));
        // 长连接（SSE）可能挂住 close 回调：兜底硬退
        setTimeout(() => process.exit(RESTART_CODE), 1500).unref();
    }, 200);
};

for (const root of watchRoots) {
    try {
        watch(root, { recursive: true }, (_event, filename) =>
            scheduleRestart(filename === null ? null : join(root, filename)),
        );
    } catch {
        // 目录不存在（发布形态 / 只装了 UI）：监听不到就不重启，不致命
    }
}

const shutdown = (): void => {
    // 刻意**不删** app.port：重启（看护循环 / Ctrl-C 再起）都还回同一个 URL。
    supervisor?.stop();
    stopRetentionSweep?.();
    void tracing.shutdown();
    app?.close();
    migrator?.close();
    void retract();
    void vite.close().finally(() => httpServer.close(() => process.exit(0)));
    setTimeout(() => process.exit(0), 1500).unref();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
