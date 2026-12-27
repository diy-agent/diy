// src/cli/web.ts —— `diy web`（别名 `start`）：**进程生命周期**那条命令。
//
// 为什么它在 CLI 里而不是 bin 里：bin/diy 现在只做「把 argv 交给 CLI 产物」一件事
// （找产物路径 + 清环境），所有语义都在 TS 侧 —— 于是这条命令能被 `./sha.sh check` 与单测覆盖，
// 也不必为了「先解析两个参数」在 bin 里再写一份解析器（那正是这次重构要消掉的东西）。
//
// 语义（与仓库其它 app 一致）：**探活 → 验身份 → 复用或拉起**。
//   · 身份判据只有一条：`GET /api/info` 自报的 `home`（端口只是缓存，见 server/probe.ts）；
//   · 端口上的实例还可能是**别的数据根**的（别的 worktree / 别的实例）→ 报错，不串台；
//   · 拉起 = 起 `build/prod/server/index.mjs`（**独立进程**，argv 是它唯一的输入面）。
//
// 前台 vs 后台：前台 `stdio: 'inherit'`（日志直接进终端，Ctrl-C 一起退）；
// 后台 fd1/fd2 接到 `<home>/log/stdout.log`（append + 超限滚动，见 ./detach-log ——
// 不再 `stdio: 'ignore'` 丢输出，省得调用方自己 nohup >> /tmp 散落），
// detached + unref 后靠探活等它就绪（端口未知时只能这样等，`app.port` 不证明存活）。
//
// 依赖方向：本文件**不** import instance.ts（否则 instance → web → instance 成环，
// 顶层求值时 webProcedure 还在 TDZ 里）；共用的 probeMine / stopOne 各自在自己的模块。

import { spawn, type StdioOptions } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { z } from 'zod';
import { RpcSchema } from '@diy-agent/rpc';

import {
    autoMigrateHome,
    isProdHome,
    resolveConfig,
    serverEntryOf,
    webDirOf,
    type AutoHomeMigrateResult,
    type ConfigOverrides,
    type DiyConfig,
} from '@diy-agent/diy-runtime';
import { probe, probeMine } from '@diy-agent/diy-runtime';
import { closeDetachLog, detachLogPath, openDetachLog } from './detach-log';
import { openBrowser } from './open-browser';
import { configShape, toArgv, toOverrides } from '@diy-agent/diy-runtime';
import {
    RESTART_AFTER_FLAG,
    RESTART_HOME_FLAG,
    RESTART_KILL_FLAG,
    RESTART_PORT_FLAG,
} from '@diy-agent/diy-maintenance';
import { stopOne } from './stop';
import { assertAgentProdLifecycleAllowed } from './prod-guard';

/** 后台等就绪 / 前台等自报，都最多等这么久 */
const READY_TIMEOUT_MS = 15_000;
const READY_POLL_MS = 120;

const delay = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

function urlOf(port: number): string {
    return `http://127.0.0.1:${port}`;
}

/** web 的入参形状（单独一段：`WebInput` 要能精确推导，`inputSchema` 的类型是宽的 `z.ZodType`） */
const webInputShape = {
    ...configShape,
    detach: z.boolean().optional().cliOption({ desc: '起在后台（脚本 / 启动器用）' }),
    restart: z.boolean().optional().cliOption({ desc: '先停掉同数据根的实例再起' }),
    after: z
        .number()
        .int()
        .min(0)
        .max(3600)
        .optional()
        .cliOption({
            placeholder: 's',
            desc:
                '延迟 N 秒后重启（已有实例时**先返回**；到点由独立进程停旧实例并顶上）。' +
                '给 agent / 脚本用：这一轮先收尾，不杀调用者。' +
                '其余参数取自本次命令行（与 --restart 同口径），新实例沿用旧实例的端口',
        }),
    open: z.boolean().optional().cliOption({ desc: '就绪后打开浏览器' }),
};

export type WebInput = z.infer<z.ZodObject<typeof webInputShape>>;

export const webProcedure = RpcSchema.unary({
    alias: ['start'],
    desc: `起服务（已有本数据根实例 → 复用；前台，Ctrl-C 停）`,
    input: webInputShape,
    output: z.object({
        port: z.number(),
        pid: z.number(),
        home: z.string(),
        reused: z.boolean(),
        /** `--after` 时 = 约定好多少秒后换实例（`pid` 还是**旧**那个，不是新实例） */
        afterSeconds: z.number().optional(),
    }),
});

/** 后台实例就绪：端口未知（0 = 内核分配）只能靠探活等它自己写 app.port */
async function waitForInstance(
    config: DiyConfig,
    timeoutMs = READY_TIMEOUT_MS,
): Promise<{ pid: number; port: number; home: string } | null> {
    const startedAt = Date.now();
    for (;;) {
        const mine = await probeMine(config);
        if (mine !== null) return mine;
        if (Date.now() - startedAt > timeoutMs) return null;
        await delay(READY_POLL_MS);
    }
}

/** 在多个候选端口里找本数据根的实例（restart 要能找到漂移后的端口） */
async function findMine(config: DiyConfig): Promise<{ pid: number; port: number; home: string } | null> {
    const candidates = [...new Set([config.recordedPort, config.port])].filter(
        (p): p is number => p !== null && p !== 0,
    );
    for (const port of candidates) {
        const result = await probe(port, config.home, 1500);
        if (result.kind === 'mine' && result.info !== undefined && result.info.port !== null) {
            return { pid: result.info.pid, port: result.info.port, home: result.info.home };
        }
    }
    // 回落：app.port 可能是 0 或已漂移，兜底再按 probeMine 扫一次
    return probeMine(config);
}

/** 等端口真正释放（pid 已死但 server.close 仍可能占着端口） */
async function waitForPortFree(port: number, timeoutMs: number): Promise<void> {
    const startedAt = Date.now();
    for (;;) {
        try {
            const response = await fetch(`http://127.0.0.1:${port}/api/info`, {
                signal: AbortSignal.timeout(500),
            });
            // 还能连上 → 还没释放
            void response.body?.cancel?.();
        } catch {
            return;
        }
        if (Date.now() - startedAt > timeoutMs) return;
        await delay(100);
    }
}

/**
 * `--after` 派给新实例的 argv（纯函数，单测钉得住）。
 *
 * 端口规则：**显式非 0 的 `--port` 优先，否则钉在旧实例的实际端口上**。
 * 透传原始 `--port 0` 是错的 —— 「重启」要回到原来那个地址，而不是再随机挑一个
 * （调用方的书签 / 打开的 SSE 页面会立刻失效）。数据根同理：传**已裁决**的 home，
 * 不依赖新进程再按缺省推一遍。
 */
export function delayedRestartArgv(opts: {
    entry: string;
    seconds: number;
    target: { pid: number; port: number };
    home: string;
    overrides: ConfigOverrides;
}): string[] {
    const { entry, seconds, target, home, overrides } = opts;
    const port = overrides.port !== undefined && overrides.port !== 0 ? overrides.port : target.port;
    return [
        entry,
        RESTART_AFTER_FLAG,
        String(seconds),
        RESTART_KILL_FLAG,
        String(target.pid),
        RESTART_HOME_FLAG,
        home,
        RESTART_PORT_FLAG,
        String(port),
        ...toArgv({ ...overrides, home, port }),
    ];
}

/**
 * 数据根改名迁移的「启动前收拾」（`diy web` 用；判据与搬数据本身在 home-migrate.ts）：
 *
 *   · `none` / `migrated`（含旧 `~/.diy` 改名 `~/.diy1.backup` 的清理）→ 继续起；
 *   · `blocked · legacy-live`（旧家 `~/.diy2` 还有活实例）→
 *       `--restart` 的语义本就是「停旧实例再起」：把那些旧实例一并停掉、迁过来、继续起；
 *       否则**报错**（不能硬拿 `~/.diy` 起：旧实例还占着端口，新实例会先建一份空库、
 *       到 listen 才撞端口，还把迁移判成 conflict —— 2026-12-24 实测）；
 *   · `blocked · conflict`（两家都有 diy.db）→ 报错，不猜。
 */
export async function settleHomeMigration(
    opts: { home: string; restart?: boolean },
    deps?: { autoMigrate?: typeof autoMigrateHome; stop?: (pid: number) => Promise<boolean> },
): Promise<{ kind: 'none' | 'migrated'; notes: string[] }> {
    const autoMigrate = deps?.autoMigrate ?? autoMigrateHome;
    const stop = deps?.stop ?? stopOne;

    let result: AutoHomeMigrateResult = await autoMigrate({ home: opts.home });
    if (result.kind === 'blocked' && result.blocked?.reason === 'legacy-live' && opts.restart === true) {
        for (const pid of result.blocked.pids ?? []) await stop(pid);
        result = await autoMigrate({ home: opts.home });
    }
    if (result.kind === 'blocked') {
        const notes = result.notes.join('\n  ');
        throw new Error(
            result.blocked?.reason === 'legacy-live'
                ? `${notes}\n  要迁 + 起：加 --restart（停旧实例 → 迁移 → 起新的）`
                : notes,
            { cause: { code: 'home-migrate/blocked' } },
        );
    }
    return result.kind === 'none' ? { kind: 'none', notes: result.notes } : { kind: 'migrated', notes: result.notes };
}

/**
 * web 命令的 handler。
 *
 * @param moduleDir 用来向上找 appRoot（CLI 产物里传 `import.meta.dirname`，即 build/prod/cli）
 */
export function webHandler(moduleDir: string) {
    return async ({
        input,
    }: {
        input: WebInput;
    }): Promise<{ port: number; pid: number; home: string; reused: boolean; afterSeconds?: number }> => {
        const overrides = toOverrides(input);
        const config = await resolveConfig({ moduleDir, mode: 'production', overrides });
        // 禁止 agent 自动重启 / 起停生产实例（#119）：agent 工具长出来的命令带着
        // `DIY_AGENT_HOSTED` 标记 → 目标为生产根就拒；人手动敲的（无标记）照常。
        assertAgentProdLifecycleAllowed({ action: 'web', touchesProd: isProdHome(config.home) });
        for (const note of config.notes) console.warn(`[diy] ${note}`);

        // 数据根改名迁移（旧 `~/.diy2` → `~/.diy`，2026-12-23）：缺省生产根起之前自动侦测 / 收拾
        // （ready 自动迁；旧家还有活实例时 --restart 先停再迁，否则报错不硬起 —— 见 settleHomeMigration）。
        const settled = await settleHomeMigration({ home: config.home, restart: input.restart === true });
        for (const note of settled.notes) console.warn(`[diy] ${note}`);

        const entry = serverEntryOf(config.appRoot);
        if (!existsSync(entry)) {
            throw new Error(
                `缺服务端产物 ${entry}\n  仓库里：cd ${config.appRoot} && ./sha.sh build\n` +
                    '  npm 安装的包：重新安装一次（发布产物里应该带 build/prod/）',
            );
        }
        if (config.webDir === undefined) {
            console.warn(`[diy] 没有 UI 产物（${webDirOf(config.appRoot)}）：这次只提供 /api`);
        }

        let mine = await findMine(config);
        // `--after` 的调用方（agent / 脚本）不能被挂住：没有实例时按普通启动走，但**强制后台**。
        // 否则会掉进下面的前台分支，调用方一直等到服务退出 —— 而它以为自己在「排队重启」。
        const shouldDetach = input.detach === true || input.after !== undefined;
        if (input.after !== undefined) {
            if (mine === null) {
                // 没有在跑的实例就没有「换」这回事：直接按普通启动走（延迟语义落空要说一句）
                console.warn('[diy] 没有在跑的实例，--after 无意义：直接后台起');
            } else {
                // **先返回**，把「睡 N 秒→停旧→自己顶上」交给一个独立进程（见 server/restart-after）。
                // 为什么不是这里 sleep：CLI 是调用方（agent 的 bash 工具）的子进程，
                // 它一挂就一起没了 —— 2026-12-12 的 launchctl keepalive 就是这么被发明出来的。
                //
                if (input.open === true) {
                    // 这里返回时还没有新实例，浏览器该等新实例起来再开 —— 不支持就直说，别静默丢
                    console.warn('[diy] --open 与 --after 一起用无效（到点后手动打开，或去掉 --after）');
                }
                const argv = delayedRestartArgv({
                    entry,
                    seconds: input.after,
                    target: mine,
                    home: config.home,
                    overrides,
                });
                const logFd = openDetachLog(config.home);
                const logReady = logFd !== null;
                const stdio: StdioOptions = logFd === null ? 'ignore' : ['ignore', logFd, logFd];
                try {
                    spawn(process.execPath, argv, { detached: true, stdio }).unref();
                } finally {
                    closeDetachLog(logFd);
                }
                // 说「已排队」而不是「将重启成功」：真正动手的是 N 秒后那个独立进程，
                // 它还可能因为「旧实例已被停掉 / 身份对不上」而主动收手。
                console.log(
                    `diy 已排队：${String(input.after)}s 后由独立进程接替 ${urlOf(mine.port)}` +
                        `（当前 pid=${String(mine.pid)}）` +
                        (logReady ? `；失败看 ${detachLogPath(config.home)}` : ''),
                );
                return {
                    port: mine.port,
                    pid: mine.pid,
                    home: config.home,
                    reused: false,
                    afterSeconds: input.after,
                };
            }
        }
        if (mine !== null && input.restart === true) {
            const freedPort = mine.port;
            await stopOne(mine.pid);
            // 端口记录还在（退出不删），但 pid 已死后仍需等端口释放，否则新进程 listen 直接 EADDRINUSE
            await waitForPortFree(freedPort, 3000);
            // 再探一次确认真的没了（避免记录仍指旧端口但进程已换）
            mine = await findMine(config);
            if (mine !== null) {
                // 还在，两种情形別混着处理：
                //   · **同一个端口** → 旧实例没杀掉。这时闷头起新实例必然撞端口，
                //     而且报错发生在 listen 阶段，把「停不掉」这个真因盖掉了
                //     （现场：用户看到「端口 5192 已被占用」，以为 --restart 没生效）。
                //     明确抛出来，让人去手动处理。
                //   · **换了端口**（旧实例在 stopping 期间又 listen 到了别的端口）→
                //     原端口已空，可以正常起新的。
                if (mine.port === freedPort) {
                    throw new Error(
                        `停不掉旧实例（pid=${mine.pid}，端口 ${mine.port} 仍被占用）。` +
                            `先手动处理：diy stop 或 kill ${mine.pid}，然后再 --restart`,
                    );
                }
                await waitForPortFree(mine.port, 3000);
                mine = null;
            } else {
                mine = null;
            }
        }
        if (mine !== null) {
            console.log(`diy 已在运行：${urlOf(mine.port)}（pid=${mine.pid} home=${mine.home}）`);
            if (input.open === true) openBrowser(urlOf(mine.port), { repoRoot: config.repoRoot });
            return { port: mine.port, pid: mine.pid, home: mine.home, reused: true };
        }

        const argv = [entry, ...toArgv(overrides)];

        if (shouldDetach) {
            // 输出统一落 `<home>/log/stdout.log`；打不开就退回 ignore（日志不许挡启动）
            const logFd = openDetachLog(config.home);
            const stdio: StdioOptions = logFd === null ? 'ignore' : ['ignore', logFd, logFd];
            let child: ReturnType<typeof spawn>;
            try {
                child = spawn(process.execPath, argv, { detached: true, stdio });
            } finally {
                closeDetachLog(logFd); // 子进程有自己的副本；父进程这份用完就关
            }
            child.unref();
            const info = await waitForInstance(config);
            if (info === null) {
                throw new Error(`后台实例没起来（看 ${detachLogPath(config.home)}，或去掉 --detach 前台跑一次看输出）`);
            }
            console.log(
                `diy 后台已起：${urlOf(info.port)}（pid=${info.pid} home=${info.home} 日志 ${detachLogPath(info.home)}）`,
            );
            if (input.open === true) openBrowser(urlOf(info.port), { repoRoot: config.repoRoot });
            return { port: info.port, pid: info.pid, home: info.home, reused: false };
        }

        // 前台：日志直接进本终端。端口可能由内核分配，所以「就绪」的判据是探活（不是解析输出）。
        const child = spawn(process.execPath, argv, { stdio: 'inherit' });
        const info = await waitForInstance(config);
        if (info !== null) {
            console.log(`[diy] ${urlOf(info.port)}`);
            if (input.open === true) openBrowser(urlOf(info.port), { repoRoot: config.repoRoot });
        }
        const [code] = (await once(child, 'exit')) as [number | null, unknown];
        if (code !== 0 && code !== null) throw new Error(`服务端退出码 ${code}`);
        // 端口可能来自注入了 app.port 的服务端（前台传的是原始 `--port`，可能是 0）
        return { port: info?.port ?? config.port, pid: child.pid ?? 0, home: config.home, reused: false };
    };
}
