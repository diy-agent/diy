// server/boot-history.ts —— **启动史**：谁在把本实例一次次拉起来。
//
// 为什么要有（2026-12-12 事故）：launchd 上一个被 `launchctl submit` 提交的 job
// 默认是 keepalive —— 于是「延迟重启一次」变成了每 21 秒一轮的
// `diy2 web --detach --restart`，5 小时启动了 171 次。而 app 日志里只留下 11 条
// 「SIGTERM → 关闭」（关闭时日志批量 flush 没跑完就 exit 了）—— **靠日志根本发现不了**。
//
// 启动史是另一条线：每次启动**先追加一行**，只增不改、条数封顶；读端算
// 「最近 N 分钟启动了几次」⇒ 风暴变成一个可测的数，health / metrics / ops 三处共用。
//
// 位置：`<home>/log/boot.jsonl`。放 `log/` 而不是库 / `sessions/`：它是观测旁路，
// 自己丢了也不能拖慢启动（见知识库 `app/observability` 的 boundary 一节）。
// 写失败**只吞掉**：启动史不该让一个能干活的服务起不来。

import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** 保留多少条。一天几次重启 = 几条；200 条足够看一个月，也不会让文件长大 */
export const BOOT_HISTORY_LIMIT = 200;

/** 判定「启动风暴」的窗口 */
export const STORM_WINDOW_MS = 10 * 60_000;
/** 窗口内启动到这个数 → warn（人手动 `--restart` 两三下就会到这里，所以不判 bad） */
export const STORM_WARN_COUNT = 3;
/** 到这个数 → bad：只有「外部 keepalive 在循环拉起」才会这么快 */
export const STORM_BAD_COUNT = 6;

/** 启动史的一条 */
export interface BootEntry {
    /** 启动时刻（epoch ms） */
    readonly at: number;
    readonly pid: number;
    /** 直接父进程的命令（拉起本实例的那条；`ps` 拿不到就没有） */
    readonly parent?: string;
}

/** 窗口内的启动统计（纯数据，health / metrics / ops 共用同一份） */
export interface StormStats {
    /** 窗口内的启动次数（含本次） */
    readonly count: number;
    readonly windowMs: number;
    /** 平均存活时长 = 相邻两次启动的间隔（只有一次启动时没有） */
    readonly avgUptimeMs?: number;
    /** 最近一次启动时刻 */
    readonly lastAt?: number;
}

/** 启动史文件：`<home>/log/boot.jsonl` */
export function bootHistoryPath(home: string): string {
    return join(home, 'log', 'boot.jsonl');
}

/**
 * 宽松解析（坏行跳过）。这是「别人的进程写的文件」，没有信任基础：
 * 一行坏 JSON 不该让整个启动史读不出来。
 */
export function parseBoots(text: string): BootEntry[] {
    const out: BootEntry[] = [];
    for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (trimmed === '') continue;
        let raw: Record<string, unknown>;
        try {
            raw = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
            continue;
        }
        if (typeof raw !== 'object' || raw === null) continue;
        const at = raw['at'];
        if (typeof at !== 'number' || !Number.isFinite(at)) continue;
        const pid = typeof raw['pid'] === 'number' && Number.isFinite(raw['pid']) ? raw['pid'] : 0;
        const parent = typeof raw['parent'] === 'string' && raw['parent'] !== '' ? raw['parent'] : undefined;
        out.push({ at, pid, ...(parent === undefined ? {} : { parent }) });
    }
    return out;
}

/**
 * 读的缓存窗口。
 *
 * `/api/health` 与 `/metrics` 都是「随时被问」的端点（Prometheus 15s 一抓），
 * 每次整份读 + 解析 200 行会把观测变成热路径 —— 与 `health.ts` 里 footprint 的
 * 15 秒缓存是同一条纪律。写侧（`recordBoot`）会顺手刷新缓存，自己进程看到的永远是最新。
 */
const READ_CACHE_MS = 5_000;

const readCache = new Map<string, { at: number; boots: BootEntry[] }>();

/** 读启动史（文件不存在 → 空表；读失败也只当空表，观测不许拖垮主路径） */
export async function readBoots(home: string): Promise<BootEntry[]> {
    const hit = readCache.get(home);
    if (hit !== undefined && Date.now() - hit.at < READ_CACHE_MS) return hit.boots;
    return refreshBoots(home);
}

/** 绕过缓存读（写侧与缓存刷新用） */
async function readBootsUncached(home: string): Promise<BootEntry[]> {
    let text: string;
    try {
        text = await readFile(bootHistoryPath(home), 'utf8');
    } catch {
        return [];
    }
    return parseBoots(text);
}

async function refreshBoots(home: string): Promise<BootEntry[]> {
    const boots = await readBootsUncached(home);
    readCache.set(home, { at: Date.now(), boots });
    return boots;
}

/** 原子重写（裁剪用）：health 随时可能在读，不能让它看到半截文件 */
async function rewriteBoots(home: string, boots: readonly BootEntry[]): Promise<void> {
    const file = bootHistoryPath(home);
    const text = boots.map((item) => JSON.stringify(item)).join('\n') + '\n';
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${String(process.pid)}.tmp`;
    await writeFile(tmp, text, 'utf8');
    await rename(tmp, file);
}

/**
 * 记一次启动：**追加一行**（`O_APPEND`，两进程同时启动也不丢），超上限再裁剪。
 *
 * 为什么不再「读全表 → 追加 → 整文件 rename」：那个写法在两个进程同时启动时必然丢条目
 * （实测 20 轮丢 3 轮）—— 而丢的正是「风暴」的判据。追加是单行原子写，
 * 裁剪是低频维护（超过 200 条才做一次），丢掉一次裁剪也只影响下一次。
 *
 * 返回是否写成功：抗静默事故的机制不许自己静默失效（入口会 warn 一句）。
 */
export async function recordBoot(home: string, entry: BootEntry): Promise<boolean> {
    const file = bootHistoryPath(home);
    try {
        await mkdir(dirname(file), { recursive: true });
        await appendFile(file, `${JSON.stringify(entry)}\n`, 'utf8');
        let boots = await readBootsUncached(home);
        if (boots.length > BOOT_HISTORY_LIMIT) {
            boots = boots.slice(-BOOT_HISTORY_LIMIT);
            await rewriteBoots(home, boots).catch(() => {
                /* 裁不掉就让它长着：读端照样只取窗口 */
            });
        }
        readCache.set(home, { at: Date.now(), boots });
        return true;
    } catch {
        return false;
    }
}

/**
 * 窗口统计（纯函数，可测）。
 *
 * `avgUptimeMs` 的口径是**相邻两次启动的间隔**：进程从启动到下一条启动之间的时间，
 * 也就是「上一任活了多久」。只有窗口内至少两次启动时才有意义。
 */
export function stormOf(boots: readonly BootEntry[], now: number, windowMs: number = STORM_WINDOW_MS): StormStats {
    const since = now - windowMs;
    const recent = boots.filter((entry) => entry.at >= since && entry.at <= now + 60_000).sort((a, b) => a.at - b.at);
    if (recent.length === 0) return { count: 0, windowMs };
    let avgUptimeMs: number | undefined;
    if (recent.length >= 2) {
        const gaps: number[] = [];
        for (let index = 1; index < recent.length; index++) {
            gaps.push(recent[index]!.at - recent[index - 1]!.at);
        }
        avgUptimeMs = gaps.reduce((sum, gap) => sum + gap, 0) / gaps.length;
    }
    return {
        count: recent.length,
        windowMs,
        ...(avgUptimeMs === undefined ? {} : { avgUptimeMs }),
        lastAt: recent[recent.length - 1]!.at,
    };
}

/** `recordBoot` 之后的快捷读法：读文件 + 算窗口统计 */
export async function restartStats(home: string, now: number = Date.now()): Promise<StormStats> {
    return stormOf(await readBoots(home), now);
}
