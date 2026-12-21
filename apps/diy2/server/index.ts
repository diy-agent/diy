// server/index.ts —— **生产入口**（也是 `diy2 web` 拉起的那个产物）。
//
// 只做编排，不含领域逻辑、不含路由：
//   读参数（src/cli/options 的声明 + config 的裁决） → 装配（./app） → 监听 127.0.0.1
//   → 落 app.port（下次沿用的端口）+ 注册表 → 优雅退出。
//
// 「import 即 listen」在这里是**有意**的：这个文件就是可执行入口（node build/prod/server/index.mjs
// / `diy2 web` 的子进程），而装配逻辑已经从模块顶层搬进 createDiy2App —— 想复用 handler 的
// 调用方（dev）用 ./app，不需要也不应该 import 本文件。
//
// 参数面：**argv 是唯一输入**（不读 `DIY2_*` 环境变量，见 ./config 的文件头）。
//   缺省 mode = production；staging 由 sha.sh 显式 `--mode development --launch staging`。

import { createServer } from 'node:http';

import { createDiy2App } from './app';
import { resumeIfEnabled, resumeNotice } from './resume';
import { MAINTENANCE_WORKER_FLAG, runMaintenanceWorker } from './maintenance-worker';
import { createMigrateModeApp, probeMigration } from './migrate-mode';
import { MIGRATE_WORKER_FLAG, runMigrationWorker } from './migrate-worker';
import { DB_QUERY_WORKER_FLAG, runDbQueryWorker } from './db-query-worker';
import { describeConfig, modelConfigHint, resolveConfig } from './config';
import { installAppLog } from './log';
import { installTracing, replayTraceSpools, traceCapText } from './trace';
import { declareRuntimeEnv } from './runtime-env';
import { markAgentHosted } from './agent-hosted';
import { contentCapturePlanOf } from '@diy-agent/agent';
import { announce, retract, snapshotChain } from './registry';
import { probe } from './probe';
import { listenWithStickyPort } from './listen';
import { autoStartOnBoot, formatServiceStatus, stopWithAppServices, superviseOnBoot } from './services';
import { liveMonitorConfig } from './monitor-config';
import { parseEntryOptions, serverOptions, toOverrides } from '../src/cli/options';
import { STORM_BAD_COUNT, STORM_WARN_COUNT, STORM_WINDOW_MS, readBoots, recordBoot, stormOf } from './boot-history';
import { describeLauncher, runDelayedRestart, takeRestartAfter, type RestartAfterPlan } from './restart-after';

// ── 迁移子进程（2026-11-27）────────────────────────────────────
// 生产产物只有 index.mjs 一个文件，没有单独的 migrate-worker 可 spawn ——
// 所以复用本入口：`node index.mjs --migrate-worker <db>`，在这里就去干活并退出。
// 必须在读参数 / 装配之前分流，否则会顺手起一个正常的 web 进程。
if (process.argv.includes(MIGRATE_WORKER_FLAG)) {
    runMigrationWorker(process.argv[process.argv.indexOf(MIGRATE_WORKER_FLAG) + 1]);
    process.exit(process.exitCode ?? 0);
}

// ── 维护任务子进程（#136）────────────────────────────────────
// 与迁移同一套：生产产物只有一个 index.mjs，所以复用本入口本身。
// 执行内容清理在子进程里跑（不挡主进程事件循环）；参数见 ./maintenance-worker 文件头。
if (process.argv.includes(MAINTENANCE_WORKER_FLAG)) {
    const at = process.argv.indexOf(MAINTENANCE_WORKER_FLAG);
    const code = await runMaintenanceWorker(process.argv.slice(at + 1));
    // 把 stdout 刷完再退（父进程靠 `@@` 行拿结果，写没完就 exit 会被截断）
    await new Promise<void>((resolve) => process.stdout.write('', () => resolve()));
    process.exit(code);
}

// ── 只读查库子进程（2026-12-21 事故）────────────────────────────
// api.db.query 跑在常驻子进程（自己开只读连接，跨查询复用）；父进程带单条超时，到点 SIGKILL。
// 同迁移 / 维护：生产产物只有 index.mjs，复用本入口；参数见 ./db-query-worker 文件头。
if (process.argv.includes(DB_QUERY_WORKER_FLAG)) {
    const at = process.argv.indexOf(DB_QUERY_WORKER_FLAG);
    const code = await runDbQueryWorker(process.argv.slice(at + 1));
    await new Promise<void>((resolve) => process.stdout.write('', () => resolve()));
    process.exit(code);
}

// ── 延迟重启的执行端（2026-12-12）──────────────────────────────
// `diy2 web --after 20` 派出来的就是本进程：先睡 20 秒，再停掉旧实例，然后**照常启动**
// 当新实例。必须在读参数 / 装配之前分流 —— 两个 helper 参数要从 argv 里摘掉，
// 否则服务端的选项解析器不认识它们（见 ./restart-after 的文件头，为什么不用 launchd）。
let entryArgv = process.argv.slice(2);
/** 本进程是不是 `--after` 派出来的（启动行与启动史要如实说「谁拉起的」，别让它看起来像 launchd 守护） */
let restartPlan: RestartAfterPlan | null = null;
try {
    const taken = takeRestartAfter(entryArgv);
    if (taken !== null) {
        entryArgv = taken.argv;
        restartPlan = taken.plan;
        const { plan } = taken;
        const who = plan.victimPid === null ? '（没有在跑的实例）' : `（旧 pid=${String(plan.victimPid)}）`;
        // 此时 appLog 还没装（它要读配置），只走 stdout —— 调用方已把 fd 接到 <home>/log/stdout.log
        console.log(`[diy2:boot] 延迟重启：${String(plan.seconds)}s 后接管${who}`);
        const outcome = await runDelayedRestart(plan);
        if (outcome === 'none') {
            // 睡醒发现目标已经不在了（多半是这期间有人 `diy2 stop`）：按「重启」语义收手，
            // 别把一个刚被停掉的实例又拉起来。
            console.log('[diy2:boot] 旧实例已不在（被停掉了？）—— 不自动起新实例，退出');
            process.exit(0);
        }
        if (outcome === 'mismatch') {
            // 端口上自报的 pid/home 跟派单时对不上：pid 可能已被系统复用。
            // 宁可这次不重启，也不误杀别人的进程。
            console.log(
                '[diy2:boot] 无法确认旧实例身份（端口自报的 pid/home 对不上）—— 放弃自动重启；确认后手动 diy2 web --restart',
            );
            process.exit(0);
        }
        if (outcome === 'timeout') {
            // 还没停掉就继续启动：只会以 EADDRINUSE / alreadyRunning 收场，把真因盖掉。
            console.log('[diy2:boot] 旧实例没在超时内退出 —— 放弃启动，避免两个实例抢同一端口');
            process.exit(1);
        }
        console.log(`[diy2:boot] 旧实例已停（${outcome}），继续启动`);
    }
} catch (error) {
    console.error(`[diy2] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(64); // EX_USAGE
}

const USAGE = `用法：node build/prod/server/index.mjs [options]

options:
  --mode <production|development|test>  运行环境（缺省 production）
  --launch <名字>                        入口名（缺省由环境推：prod / lab / test）
  -p, --port <n>                         端口；0 = 内核分配（缺省：生产 5192）
      --home <dir>                       数据根（缺省：生产 ~/.diy2；非生产**必须显式给**）
      --name <名字>                       实例名
      --tools <shell|files>              工具面
      --web-dir <dir>                    UI 产物目录（缺省 <buildRoot>/web）
      --allow-prod-home                  显式放行生产数据根
  -h, --help                             本帮助`;

const options = parseEntryOptions(serverOptions, entryArgv, USAGE);
if (options.exit !== null) process.exit(options.exit);

const config = await resolveConfig({
    moduleDir: import.meta.dirname,
    mode: options.input.mode,
    overrides: toOverrides(options.input),
});
// 前端监控 DSN（u64）：受管服务是**异步**拉起的，所以这里用取值器 + 起来后刷新一次。
// 服务没跑时不发 DSN（不假装能上报）；显式 `DIY_SENTRY_DSN` 永远优先。
const monitor = liveMonitorConfig(process.env, config);
const refreshMonitor = monitor.refresh;

// 日志装配要在一切要说的话之前：此后本进程不再直接碰 console（一处写日志、两处落地）。
// 级别只看 `DIY_LOG_LEVEL`（不是配置项，不进 argv —— 它是「这次怎么看日志」不是「应用怎么跑」）。
// 下游包的身份信号**必须在一切读 env 的装配之前**写完（DIY_HOME / DIY_MODEL_CONFIG / DIY_ENV）
// —— 顺序不是洁癖：`installTracing` 之后的启动行要报告「正文捕获开没开」，那条裁决读的正是
// `process.env.DIY_ENV`；晚一步就会读到外层 shell 继承来的值（见 ./runtime-env）。
declareRuntimeEnv({ home: config.home, modelConfigPath: config.modelConfigPath, env: config.env });
// 本进程及其全部子进程（bot 的 bash / 后台 job）=「从实例里长出来的」—— CLI 据此拒绝
// agent 对生产实例的 web / stop（#119；见 ./agent-hosted）。
markAgentHosted();

const appLog = installAppLog({
    home: config.home,
    level: process.env['DIY_LOG_LEVEL'],
    // 与下面 installTracing 同一份 env/launch：后端靠这两个属性分开 prod / lab / 各 worktree
    env: config.env,
    launch: config.launch,
});
const boot = appLog.open('boot');

// ── 自述：谁把我拉起来的（2026-12-12）────────────────────────
// 父子链本来就在注册表里，但那次事故没人想到去读；把它打在**启动第一行**上，
// 第一个看见的人就能分清「人手敲的」与「launchd / 脚本循环拉起的」。
// 启动史（`<home>/log/boot.jsonl`）同时落一行：窗口内的启动次数就是「风暴」判据 ——
// 比日志可靠，关闭时的批量日志经常来不及 flush（那次 171 次启动只留下 11 条关闭行）。
const chain = await snapshotChain();
const parentCommand = chain.hops[0]?.command;
// `--after` 派出的进程在睡醒时父 CLI 早已退出（父链会显示成 launchd）—— 启动史里记真实原因，
// 否则过几天没人能从 boot.jsonl 看出「这次是谁拉起来的」。
const launchVia = restartPlan === null ? parentCommand : `diy2 web --after ${String(restartPlan.seconds)}s（延迟重启）`;
const recorded = await recordBoot(config.home, {
    at: Date.now(),
    pid: process.pid,
    ...(launchVia === undefined ? {} : { parent: launchVia }),
});
boot.info(`由 ${describeLauncher(chain, restartPlan)} 拉起`);
if (!recorded) {
    // 抗静默事故的机制自己静默失效是最坏的一种：写不进去要说一句（只有一个 warn，不挡启动）
    boot.warn('启动史写不进去（<home>/log/boot.jsonl）—— 启动风暴检测会失效', { home: config.home });
}
const storm = stormOf(await readBoots(config.home), Date.now(), STORM_WINDOW_MS);
if (storm.count >= STORM_WARN_COUNT) {
    const minutes = Math.round(storm.windowMs / 60_000);
    const uptime = storm.avgUptimeMs === undefined ? '' : `，平均存活 ${(storm.avgUptimeMs / 1000).toFixed(1)}s`;
    const line = `启动风暴：最近 ${String(minutes)} 分钟已启动 ${String(storm.count)} 次${uptime}`;
    const hint =
        '有外部 keepalive 在循环拉起（launchd job / 定时任务 / while 循环）——' +
        '`diy2 ops health` 会列出可疑 label；先拆它，别继续重启';
    if (storm.count >= STORM_BAD_COUNT) boot.error(`${line}｜${hint}`);
    else boot.warn(`${line}｜${hint}`);
}
// 调用链装配紧跟在日志之后：日志的 trace_id / span_id 靠它才有人填（`<home>/log/app/*.log`）。
// 没给 `OTEL_EXPORTER_OTLP_ENDPOINT` 时它什么都不装（全局仍是 noop，行为与改造前一模一样）。
const tracing = installTracing({
    home: config.home,
    launch: config.launch,
    env: config.env,
    // 采不抽稀由 config 一处给（依据：观测）—— 不在 trace 里比 env 字符串
    sampleAll: config.traceSampleAll,
    // 外送出口挂起 / 恢复（##110）：只在状态迁移时喊一句，不刷屏
    log: (level, message, detail) => (level === 'warn' ? boot.warn(message, detail) : boot.info(message, detail)),
});
// 自包含：缺省就落本地文件（不需要任何环境变量 / 外部 collector）；给了 endpoint 再加一条 OTLP。
if (tracing.enabled) {
    // 正文捕获的状态**必须在这里说一句**（u12）：它是「dev 缺省开、生产缺省关」的三级裁决结果，
    // 而人问的第一个问题永远是「我这次看到的 span 里到底有没有正文」。不说就等于让人去猜环境变量。
    const content = contentCapturePlanOf();
    boot.info('调用链已开', {
        dir: tracing.dir ?? null,
        otlp: tracing.otlp ?? null,
        auth: tracing.authSource,
        // 正文捕获：开着才有 `gen_ai.input/output.messages`
        // 捕获永远开（u47）：本地这份**恒带正文**，只有外送受开关控
        content: `on (≤${String(content.maxChars)} 字/条；本地恒带)`,
        contentExported: content.enabled ? 'on' : 'off（外送只发元数据）',
        // 体积上限（u48）：正文默认开以后一轮 ~600KB，得让人知道盘上最多占多少
        cap: traceCapText(),
    });
    // 管道自检（u81）：装配时发的 `diy2.probe` 到底进没进内存环。
    // 为什么值得单独一句：这类故障**静默**（人只会觉得「那几轮没数据」），靠事后翻盘很难
    // 区分「没采样 / 没写进去 / 写了但没归属」。启动时一次断言比事后三次排查便宜。
    if (!tracing.probeOk) {
        boot.error('调用链自检失败：探针 span 没进内存环 —— 埋点这一层没接上，执行视图会看不到任何东西');
    }
}
// 离线补发（u4）：上次没发出去、留在 spool 里的批次，endpoint 恢复后**启动即补**。
// 放在这里而不是定时器：diy2 是单机应用，「重连」实际上就是「重启/换网后重开」，
// 启动这一刻最接近「网络刚恢复」。失败不阻塞启动（它就是旁路）。
// 2026-12-15（##110）：按出口子目录逐个补（修了多出口后扫错目录的问题）+ 走熔断。
if (tracing.spoolDir !== undefined) {
    void replayTraceSpools({
        home: config.home,
        log: (message, detail) => boot.info(message, { ...detail, spool: tracing.spoolDir }),
    }).then((result) => {
        // 一句话说清「补了多少、还剩多少」—— 剩下的会在下次启动或 `diy2 traces replay` 时再试
        if (result.sent > 0 || result.kept > 0) {
            boot.info('离线 span 补发', { sent: result.sent, kept: result.kept, bytes: result.bytes });
        }
    });
}
// 应用日志同样只多不少：给了 endpoint 就把日志也推出去（本地 jsonl 照写，见 ./otlp）。
if (appLog.otlp !== undefined) boot.info('应用日志外送已开', { otlp: appLog.otlp, auth: appLog.authSource });
// 认证头是「不会抛错的那类失败」：401 会一直刷在 exporter 里，必须在启动行就喊一声。
if (appLog.authSource === 'invalid') {
    boot.warn('OTLP 认证头没解析出任何键值：OTEL_EXPORTER_OTLP_HEADERS 应是 k=v,k2=v2', {
        source: '<home>/logfire.json',
    });
}

for (const note of config.notes) boot.warn(note);
// entity-runtime 读 model.yaml 的路径（懒读：只在真发请求时用，所以此处设置即生效）。
// 这是**出**：给它一个信号，不是我们自己读环境。
// `DIY_HOME` 也一并交给它 —— 否则它拿不到数据根，只能回落 `~/.diy`（= 测试实例用了生产配置）。
const hint = modelConfigHint(config);
if (hint !== null) boot.warn(hint);

/** 实际监听端口（服务器稍后才建，回调懒得读，所以用 let） */
let server: ReturnType<typeof createServer> | undefined;
const portOf = (): number | null => {
    const address = server?.address();
    return typeof address === 'object' && address !== null ? address.port : null;
};

/** `/api/info` 的回包：迁移态与真 app 共用（外层靠它判「这个端口是不是我的实例」） */
const infoOf = (): Record<string, unknown> => ({
    app: 'diy2',
    pid: process.pid,
    port: portOf() ?? (config.port === 0 ? null : config.port),
    home: config.home,
    env: config.env,
    variant: config.launch,
    launch: config.launch,
    name: config.name,
    tools: config.tools,
});

// ── 启动闸门（2026-11-27）─────────────────────────────────────
// `createDiy2App()` 一上手就 openStore，而迁移是**同步**跑的 —— 照常装配的话，
// 迁移页刚渲染、迁移已经跑完了，这个页面就成了事后回顾。
// 所以先只读探一下（不打开 store、不改库）：有待迁移就先把 app 装配成「迁移态」，
// 只服务迁移页；迁完再换成真 app —— **同一个端口、同一个 server**，不换壳子。
const migration = probeMigration(config.dbPath);
if (migration.pending) {
    boot.info('库还有未完成的迁移，先停在迁移页', {
        applied: migration.applied,
        total: migration.total,
        missing: migration.missing,
    });
}
// 库里记了账、代码里已经没有的 id（跑过别的分支）—— 不是待迁移，但要让人知道，
// 否则「版本 17/16」这种数以后没人对得上
if (migration.unknown.length > 0) {
    boot.warn('库里有当前代码不认识的迁移记账（跑过别的分支？）', { unknown: migration.unknown });
}
// 迁移跑过之后文件又被改了：已记账的迁移不会重放 `up()` —— 明确说出来，否则人以为改动生效了。
// 注意只读部分（`plan` 的 rows/detail、`done()`）是**按新代码算的**：性能重写这类只改只读检查的
// 改动会照常生效，不该被读成「白改了」。
if (migration.drift.length > 0) {
    boot.warn('迁移文件在跑过之后被改过（up() 不会重放；计划/体检这类只读检查按新代码算）', {
        drift: migration.drift,
    });
}

let app = migration.pending ? null : await createDiy2App({ config, port: portOf, tracing });
/**
 * 维护任务（#136）：不再在启动同一 tick 同步扫 —— 调度器**只排期**，首次运行还延后
 * （执行内容清理 2 分钟）—— 放在入口而不是 createDiy2App 里，测试直接装配 app 时
 * 调度器不 start，不会莫名删它们造的旧数据。
 */
const startMaintenance = (): void => {
    void app?.maintenance.start();
};
const migrator = migration.pending
    ? await createMigrateModeApp({
          config,
          port: portOf,
          info: infoOf,
          // 上面已经只读探过一次（版本 + 缺哪几条 + drift）—— 迁移态直接用它，别重复读库
          probe: migration,
          onDone: async () => {
              app = await createDiy2App({ config, port: portOf, tracing, monitor: monitor.get });
              const restarted = app;
              startMaintenance();
              resumeIfEnabled(config, () => restarted.resume());
          },
      })
    : null;

// 只绑本机：这个进程带着 read/write/edit/bash 工具，监听 0.0.0.0 等于把任意命令执行面
// 暴露给整个局域网（而且没有鉴权）。要远程用请走 SSH 隧道。
server = createServer((req, res) => {
    void (app ?? migrator)!.handle(req, res);
});
// `/rpc` 的 WS 与 HTTP 共用同一个 server；不是它的 path 返回 false，留给别人
// （迁移态没有 RPC 面：库没迁完，任何业务请求都该被拒）
server.on('upgrade', (req, socket, head) => {
    app?.handleUpgrade(req, socket, head);
});

/** 同一数据根已有实例在跑 → 不再起第二个（同一份 sqlite 双写） */
async function alreadyRunning(): Promise<number | null> {
    // 候选地址 = `app.port` 记录（上次用的那个）+ 本次裁决的端口。
    // 记录**不是**存活证据，只决定「先往哪儿看」；身份由 /api/info 自报的 home 判。
    // 生产尤其靠它：监听端口固定 5192，不从记录里取，但实例可能正跑在 `--port 5300` 上——
    // 只看 5192 就会当没人，第二个进程起来双写同一份 sqlite。
    const candidates = [...new Set([config.recordedPort, config.port])].filter(
        (port): port is number => port !== null && port !== 0,
    );
    for (const port of candidates) {
        const result = await probe(port, config.home, 1500);
        if (result.kind === 'mine') return port;
        if (result.kind === 'other') {
            boot.error(`端口 ${port} 被**另一个数据根**的实例占着`, { port, otherHome: result.info?.home ?? null });
            boot.error('换端口：--port 0（或 --port <n>），或先 diy2 stop');
            process.exit(1);
        }
    }
    return null;
}

const fatal = (error: Error): never => {
    boot.error('启动失败', { err: error.message }, error);
    process.exit(1);
};

const reused = await alreadyRunning();
if (reused !== null) {
    boot.info(`这个数据根已有实例在监听 http://127.0.0.1:${reused}`, { home: config.home });
    boot.info('要重启：先 `diy2 stop`（或 `diy2 web --restart`），不要直接起第二个进程');
    await appLog.shutdown();
    await tracing.shutdown();
    process.exit(0);
}

// 启动期错误由这里接（而不是 `server.on('error')`）：监听要能**重试**（开发侧端口被占时
// 回落到内核分配，见 ./listen），而常驻 error 监听器会在第一次 EADDRINUSE 时就把进程抬走。
function badStartup(error: NodeJS.ErrnoException): never {
    if (error.code === 'EADDRINUSE') {
        boot.error(`端口 ${config.port} 已被占用`, { home: config.home });
        boot.error('换端口：--port 0（内核分配）/ --port <n>；或先 diy2 stop');
        process.exit(1);
    }
    return fatal(error);
}

const { port } = await listenWithStickyPort(config, server).catch(badStartup);

// 监听成功之后的运行期错误：没有恢复手段，直提失败
server.on('error', (error: NodeJS.ErrnoException) => fatal(error));

boot.info(`${describeConfig(config, port)} → http://127.0.0.1:${port}`);
if (config.webDir !== undefined) boot.info('UI 产物', { dir: config.webDir });
else boot.warn('未找到 UI 产物（只提供 /api）—— 开发请用 `./sha.sh dev`');

// 实例自报（dev 启动器 / workbench / remote 靠它看见本实例）
await announce(config, port, chain.hops);

autoStartOnBoot(config, (status) => {
    const line = `外部服务 ${formatServiceStatus(status)}`;
    if (status.state === 'running') boot.info(line);
    else boot.warn(line);
    refreshMonitor();
});
// 自愈（u65）：进程崩了（不是人停的）就按退避重起，连续崩到上限就停手并留一条说清原因的 failed
const supervisor = superviseOnBoot(config, (line) => {
    boot.warn(line);
    refreshMonitor();
});

// 续跑排在**监听之后**（##554）：它一调就会发 LLM 请求。放在这里的意思是「门先打开，
// 重活再慢慢做」—— 用户在 UI 里看到的是实例已经可用，而不是一屏启动期错误日志。
// 后台跑、不 await：它是串行背景活（可能跑很久），启动不等它
// （迁移态没有 app：等迁完在 onDone 里 resume）
// **默认 off（2026-12-16 用户裁：禁止自动启动会话）**：启动后由恢复清单（界面标题栏）
// 列出「上次重启断掉的」让人勾选；显式 --resume auto 才自动（见 config.ts::resolveResume）。
const started = app;
// 预热 api.db.query 的常驻查询子进程（懒起也行，但首条查询会吃 ~0.4s 的 tsx 加载）
started?.warm();
const notice = resumeNotice(config);
if (notice !== null) boot.info(notice);
startMaintenance();
resumeIfEnabled(config, started === null ? undefined : () => started.resume());

let shuttingDown = false;
const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    boot.info(`${signal} → 关闭`);
    // 巡检先停：不然关到一半它又把刚停的服务拉起来
    supervisor?.stop();
    const finish = (): void => process.exit(0);
    // 受管服务里标了 stopWithApp 的先停（缺省不停：它们是守护进程，比实例活得久）
    void stopWithAppServices(config.deviceHome);
    // 关闭日志**必须真的落盘**：以前这里是 `void appLog.shutdown()` 之后立刻 exit ——
    // 批量日志的缓冲还没刷完进程就没了。2026-12-12 那次事故：171 次启动只留下 11 条
    // 「SIGTERM → 关闭」，事后完全无法从日志还原「每隔多久被杀一次」。
    // 先让各子系统收尾（`close()` 期间还可能写最后几行日志），**再** flush ——
    // 反过来（先关日志、后 close）会把收尾期的日志写进已关闭的处理器，等于又丢一遍。
    // 刻意**不删** app.port：它记的是「下次用哪个端口」，删了下次就换成内核随机端口。
    app?.close();
    migrator?.close();
    void retract();
    // 还没结束的 turn span 由 `tracing.shutdown()` 先收掉再 flush（见那里的注释：写在 trace 里，
    // 三个入口就不会漏）。
    const flush = Promise.allSettled([appLog.shutdown(), tracing.shutdown()]);
    const closed = new Promise<void>((done) => {
        server.close(() => {
            done();
        });
    });
    void Promise.allSettled([flush, closed]).then(finish);
    // 长连接（SSE）可能挂住 close，flush 也可能等导出超时：兜底硬退
    setTimeout(finish, 1500).unref();
};

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
