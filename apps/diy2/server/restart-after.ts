// server/restart-after.ts —— **延迟重启**（`diy2 web --after 20` 的执行端）。
//
// 为什么要在进程内做（2026-12-12 事故）：agent 想在「这一轮结束后」换掉自己所在的实例，
// 但 `diy2 web --restart` 是**同步**的 —— 它会先杀掉调用者，调用者就再也回不来了。
// 于是有人去外面找了 `launchctl submit`：它默认是 **keepalive**（退出即重跑），
// 「延迟重启一次」直接变成每 21 秒一轮的重启风暴，5 小时 171 次。
//
// 正确形状：CLI 把「睡眠 N 秒 → 停旧实例 → 自己顶上去」交给**一个新进程**，
// 而这个新进程不是别的东西，就是本该起来的服务端本身 —— 它只是晚到几步：
//   node <serverEntry> --restart-after 20 --restart-kill <旧 pid> <正常的 server 参数…>
// 参数在这里被摘掉（服务端不认识它们），然后：睡 → SIGTERM 旧 pid → 等它真死 → 继续正常启动。
// 不依赖 launchd / systemd / shell 后台作业，也不靠 keepalive 语义。
//
// 判据（tests/restart-after.test.ts）：
//   · `takeRestartAfter` 摘参数但保留其余 argv 原样（端口 / 数据根不许被改）
//   · 旧进程不配合时先 SIGTERM、到点再 SIGKILL（不许无限等、也不许直接 SIGKILL）
//   · 没有旧 pid 时就是「睡一下再起」，不报错

/** 服务端入口的 helper 开关：`--restart-after <秒>`（指数给 CLI 用，不是给人敲的） */
export const RESTART_AFTER_FLAG = '--restart-after';
/** 要停掉的旧实例 pid：`--restart-kill <pid>` */
export const RESTART_KILL_FLAG = '--restart-kill';

export interface RestartAfterPlan {
    /** 延迟多少秒后动手 */
    readonly seconds: number;
    /** 要停掉的旧实例（CLI 探活拿到的那个）；给 0 / 缺省 = 没人可停 */
    readonly victimPid: number | null;
}

export interface TakenArgv {
    /** 摘掉 helper 参数之后的 argv（剩下的原样交给服务端解析） */
    readonly argv: string[];
    readonly plan: RestartAfterPlan;
}

/**
 * 从 argv 里摘出 helper 参数。
 *
 * - 没有 `--restart-after` → `null`（普通启动路径，零成本）
 * - 有但值不合法 → 抛错（入口会打 usage 退出；不许静默当成普通启动 ——
 *   那样调用方以为「20 秒后换新」，其实新实例早起了，端口会撞）
 */
export function takeRestartAfter(argv: readonly string[]): TakenArgv | null {
    const index = argv.indexOf(RESTART_AFTER_FLAG);
    if (index < 0) return null;
    const raw = argv[index + 1];
    const seconds = raw === undefined ? Number.NaN : Number.parseInt(raw, 10);
    if (!Number.isFinite(seconds) || seconds < 0 || seconds > 3600) {
        throw new Error(`${RESTART_AFTER_FLAG} 需要 0~3600 的秒数，拿到 ${String(raw)}`);
    }
    const killAt = argv.indexOf(RESTART_KILL_FLAG);
    let victimPid: number | null = null;
    if (killAt >= 0) {
        const rawPid = argv[killAt + 1];
        const parsed = rawPid === undefined ? Number.NaN : Number.parseInt(rawPid, 10);
        if (!Number.isFinite(parsed) || parsed <= 0) {
            throw new Error(`${RESTART_KILL_FLAG} 需要正的 pid，拿到 ${String(rawPid)}`);
        }
        victimPid = parsed;
    }
    const rest = [...argv];
    // 先摘后面的，再摘前面的，避免索引位移（两个参数挨着时尤其要小心）
    if (killAt >= 0) rest.splice(killAt, 2);
    const afterAt = rest.indexOf(RESTART_AFTER_FLAG);
    rest.splice(afterAt, 2);
    return { argv: rest, plan: { seconds, victimPid } };
}

export type VictimOutcome = 'none' | 'gone' | 'killed' | 'timeout';

export interface WaitVictimOptions {
    /** 等这么久还没死就判 timeout（缺省 12s：服务端自带的硬退兜底是 1.5s） */
    readonly timeoutMs?: number;
    /** 到这一刻还没死就补一记 SIGKILL（缺省 8s） */
    readonly hardKillAfterMs?: number;
    readonly pollMs?: number;
    readonly isAlive?: (pid: number) => boolean;
    readonly signal?: (pid: number, kind: 'SIGTERM' | 'SIGKILL') => void;
    readonly sleep?: (ms: number) => Promise<void>;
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
 * 睡醒第一件事是**确认目标还在**：调用方可能在这 N 秒里 `diy2 stop` 了 ——
 * 那就按「重启」语义收手（返回 'none'，入口不启动新实例），而不是把一个刚被停掉的实例
 * 又拉起来（那种「我明明停了它」的场面比不重启更难查）。
 */
export async function runDelayedRestart(
    plan: RestartAfterPlan,
    opts: WaitVictimOptions = {},
): Promise<VictimOutcome> {
    const sleep = opts.sleep ?? defaultSleep;
    if (plan.seconds > 0) await sleep(plan.seconds * 1000);
    if (plan.victimPid !== null && !(opts.isAlive ?? defaultAlive)(plan.victimPid)) return 'none';
    return waitVictimGone(plan.victimPid, opts);
}
