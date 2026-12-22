// server/restart-after.ts —— **延迟重启**（`diy2 web --after 20` 的执行端）。
//
// 为什么要在进程内做（2026-12-12 事故）：agent 想在「这一轮结束后」换掉自己所在的实例，
// 但 `diy2 web --restart` 是**同步**的 —— 它会先杀掉调用者，调用者就再也回不来了。
// 于是有人去外面找了 `launchctl submit`：它默认是 **keepalive**（退出即重跑），
// 「延迟重启一次」直接变成每 21 秒一轮的重启风暴，5 小时 171 次。
//
// 正确形状：CLI 把「睡眠 N 秒 → 停旧实例 → 自己顶上去」交给**一个新进程**，
// 而这个新进程不是别的东西，就是本该起来的服务端本身 —— 它只是晚到几步：
//   node <serverEntry> --restart-after 20 --restart-kill <旧 pid> \
//        --restart-home <数据根> --restart-port <端口> <正常的 server 参数…>
// 参数在这里被摘掉（服务端不认识它们），然后：睡 → **复核旧实例身份** → SIGTERM → 等它真死
// → 继续正常启动。不依赖 launchd / systemd / shell 后台作业，也不靠 keepalive 语义。
//
// 判据（tests/restart-after.test.ts）：
//   · `takeRestartAfter` 摘参数但保留其余 argv 原样（端口 / 数据根不许被改）
//   · 睡醒先复核身份：pid 可能在这 N 秒里被系统复用，盲杀就是**误杀无关进程**
//   · 旧进程不配合时先 SIGTERM、到点再 SIGKILL（不许无限等、也不许直接 SIGKILL）
//   · 目标已经被停掉 → 收手（不把刚停的实例又拉起来）

import type { ParentChain } from '@diy-agent/diy2-runtime';

/** 服务端入口的 helper 开关：`--restart-after <秒>`（指数给 CLI 用，不是给人敲的） */
export const RESTART_AFTER_FLAG = '--restart-after';
/** 要停掉的旧实例 pid：`--restart-kill <pid>` */
export const RESTART_KILL_FLAG = '--restart-kill';
/** 旧实例的数据根：`--restart-home <dir>`（到点前用来复核身份，缺了就不复核） */
export const RESTART_HOME_FLAG = '--restart-home';
/** 旧实例的端口：`--restart-port <n>`（同上） */
export const RESTART_PORT_FLAG = '--restart-port';

export interface RestartAfterPlan {
    /** 延迟多少秒后动手 */
    readonly seconds: number;
    /** 要停掉的旧实例（CLI 探活拿到的那个）；给 0 / 缺省 = 没人可停 */
    readonly victimPid: number | null;
    /** 旧实例的数据根（复核身份用） */
    readonly home: string | null;
    /** 旧实例的端口（复核身份用） */
    readonly port: number | null;
}

export interface TakenArgv {
    /** 摘掉 helper 参数之后的 argv（剩下的原样交给服务端解析） */
    readonly argv: string[];
    readonly plan: RestartAfterPlan;
}

function intArg(argv: readonly string[], flag: string): string | undefined {
    const index = argv.indexOf(flag);
    if (index < 0) return undefined;
    return argv[index + 1];
}

/**
 * 从 argv 里摘出 helper 参数。
 *
 * - 没有 `--restart-after` → `null`（普通启动路径，零成本）
 * - 有但值不合法 → 抛错（入口会打 usage 退出；不许静默当成普通启动 ——
 *   那样调用方以为「20 秒后换新」，其实新实例早起了，端口会撞）
 */
export function takeRestartAfter(argv: readonly string[]): TakenArgv | null {
    if (!argv.includes(RESTART_AFTER_FLAG)) return null;
    const raw = intArg(argv, RESTART_AFTER_FLAG);
    const seconds = raw === undefined ? Number.NaN : Number.parseInt(raw, 10);
    if (!Number.isFinite(seconds) || seconds < 0 || seconds > 3600) {
        throw new Error(`${RESTART_AFTER_FLAG} 需要 0~3600 的秒数，拿到 ${String(raw)}`);
    }

    let victimPid: number | null = null;
    const rawPid = intArg(argv, RESTART_KILL_FLAG);
    if (rawPid !== undefined) {
        const parsed = Number.parseInt(rawPid, 10);
        if (!Number.isFinite(parsed) || parsed <= 0) {
            throw new Error(`${RESTART_KILL_FLAG} 需要正的 pid，拿到 ${String(rawPid)}`);
        }
        victimPid = parsed;
    }

    let port: number | null = null;
    const rawPort = intArg(argv, RESTART_PORT_FLAG);
    if (rawPort !== undefined) {
        const parsed = Number.parseInt(rawPort, 10);
        if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 65535) {
            throw new Error(`${RESTART_PORT_FLAG} 需要 1~65535 的端口，拿到 ${String(rawPort)}`);
        }
        port = parsed;
    }

    const home = intArg(argv, RESTART_HOME_FLAG) ?? null;

    // 摘参数：按**下标从大到小**删，避免前面的删除让后面的下标位移
    const cuts: number[] = [];
    for (const flag of [RESTART_AFTER_FLAG, RESTART_KILL_FLAG, RESTART_HOME_FLAG, RESTART_PORT_FLAG]) {
        const index = argv.indexOf(flag);
        if (index >= 0) cuts.push(index);
    }
    const rest = [...argv];
    for (const index of cuts.sort((a, b) => b - a)) rest.splice(index, 2);

    return { argv: rest, plan: { seconds, victimPid, home, port } };
}

export type VictimOutcome = 'none' | 'gone' | 'killed' | 'timeout' | 'mismatch';

export interface WaitVictimOptions {
    /** 等这么久还没死就判 timeout（缺省 12s：服务端自带的硬退兜底是 1.5s） */
    readonly timeoutMs?: number;
    /** 到这一刻还没死就补一记 SIGKILL（缺省 8s） */
    readonly hardKillAfterMs?: number;
    readonly pollMs?: number;
    readonly isAlive?: (pid: number) => boolean;
    readonly signal?: (pid: number, kind: 'SIGTERM' | 'SIGKILL') => void;
    readonly sleep?: (ms: number) => Promise<void>;
    /** 复核旧实例身份（缺省走 `/api/info`；测试可注入） */
    readonly verify?: (plan: RestartAfterPlan) => Promise<boolean>;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

function defaultAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
}

function defaultSignal(pid: number, kind: 'SIGTERM' | 'SIGKILL'): void {
    try {
        process.kill(pid, kind);
    } catch {
        /* 已经没了 */
    }
}

/**
 * 复核「这个 pid 现在还是刚才那个 diy2 吗」。
 *
 * 为什么必须复核：从调度到到点最多隔 1 小时，中间旧实例可能自己重启/被杀，pid 被内核
 * 回收给**无关进程** —— 那时盲杀就是拿用户的编辑器/LSP 开刀。判据只用 `/api/info`
 * 自报的 `pid` + `home`（与探活同一份口径，见 server/probe.ts）。
 *
 * 探不到（端口无响应 / 拒绝）也算**不能确认**：宁可这次不重启，也不误杀。
 */
export async function defaultVerifyVictim(plan: RestartAfterPlan): Promise<boolean> {
    if (plan.victimPid === null) return false;
    // 没有身份信息（手工 invoke / 老调用方）就不拦 —— 但 CLI 一定会传
    if (plan.home === null || plan.port === null) return true;
    try {
        const response = await fetch(`http://127.0.0.1:${String(plan.port)}/api/info`, {
            signal: AbortSignal.timeout(3_000),
        });
        if (!response.ok) return false;
        const info = (await response.json()) as { pid?: unknown; home?: unknown };
        return info.pid === plan.victimPid && info.home === plan.home;
    } catch {
        return false;
    }
}

/**
 * 停掉旧实例：先礼后兵。
 *
 * 不直接 SIGKILL 的原因是数据安全：旧进程可能在收尾（写 wal / 落会话），
 * SIGTERM 让它走自己的 shutdown；只有超时才升级。
 */
export async function waitVictimGone(pid: number | null, opts: WaitVictimOptions = {}): Promise<VictimOutcome> {
    if (pid === null || pid <= 1) return 'none';
    const isAlive = opts.isAlive ?? defaultAlive;
    const signal = opts.signal ?? defaultSignal;
    const sleep = opts.sleep ?? defaultSleep;
    const timeoutMs = opts.timeoutMs ?? 12_000;
    const hardKillAfterMs = opts.hardKillAfterMs ?? 8_000;
    const pollMs = opts.pollMs ?? 100;
    if (!isAlive(pid)) return 'gone';
    signal(pid, 'SIGTERM');
    let hardKilled = false;
    const startedAt = Date.now();
    for (;;) {
        if (!isAlive(pid)) return hardKilled ? 'killed' : 'gone';
        const waited = Date.now() - startedAt;
        if (!hardKilled && waited >= hardKillAfterMs) {
            signal(pid, 'SIGKILL');
            hardKilled = true;
        }
        if (waited >= timeoutMs) return 'timeout';
        await sleep(pollMs);
    }
}

/**
 * 先睡 `seconds` 秒，再停旧实例（返回停的结果，给入口打一行日志）。
 *
 * 睡醒第一件事是**确认目标还在、且还是它**：
 *   · 已经被 `diy2 stop` 掉 → 返回 'none'，入口不启动（别把刚停的实例又拉起来）；
 *   · 端口上自报的 pid/home 对不上 → 'mismatch'，入口不启动（pid 可能被复用了）。
 */
export async function runDelayedRestart(
    plan: RestartAfterPlan,
    opts: WaitVictimOptions = {},
): Promise<VictimOutcome> {
    const sleep = opts.sleep ?? defaultSleep;
    if (plan.seconds > 0) await sleep(plan.seconds * 1000);
    if (plan.victimPid === null) return waitVictimGone(null, opts);
    const isAlive = opts.isAlive ?? defaultAlive;
    if (!isAlive(plan.victimPid)) return 'none';
    const verify = opts.verify ?? defaultVerifyVictim;
    if (!(await verify(plan))) return 'mismatch';
    return waitVictimGone(plan.victimPid, opts);
}

// ── 启动行展示（放这里而不是入口：入口有顶层副作用，测试 import 不了）──────

/** 父链 → 一行人话（`describeLauncher` 的纯展示部分） */
export function describeChain(chain: ParentChain): string {
    // 一条跳都拿不到 + 挂在 pid 1 下：拉起它的进程已经退了。说「launchd」会让人以为
    // 真有个 job 在守护它，所以把这条可能性说全。
    if (chain.hops.length === 0) {
        return chain.fromLaunchd ? 'launchd（父进程已退出：被守护，或拉起它的进程先退了）' : '未知（ps 读不到父进程）';
    }
    const hops = chain.hops.map((hop) => shortenCommand(hop.command, 96));
    return (chain.fromLaunchd ? [...hops, 'launchd'] : hops).join(' ← ');
}

/**
 * 「谁把我拉起来的」：`--after` 派出的进程父 CLI 早已退出（父链会显示成 launchd），
 * 所以把它写在最前面，再附父链 —— 否则下一次排障会误以为有守护进程。
 */
export function describeLauncher(chain: ParentChain, plan: RestartAfterPlan | null): string {
    const chainText = describeChain(chain);
    if (plan === null) return chainText;
    return `diy2 web --after ${String(plan.seconds)}s（延迟重启；父链：${chainText}）`;
}

/** 空白压成一个空格 + 超长截断（只用于展示） */
function shortenCommand(command: string, max: number): string {
    const oneLine = command.replace(/\s+/g, ' ').trim();
    return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max)}…`;
}
