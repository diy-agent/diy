// retention.ts —— 调试产物（CPU profile / 模型原始请求）的**保留期**。
//
// ## 为什么要有它
//
// 2026-12-11 的体积账（实测 `~/.diy2` 8.5G）：
//   · `log/profile` 535MB / 1424 份 —— 每份都叫 `cpu-<本地时间>.cpuprofile`，无上限；
//   · `log/request` 176MB —— 按天一个 `YYYY-MM-DD.jsonl.zst`（+ `.idx.jsonl`），同样无上限。
//
// 这两类都是**事后排查才看**的东西，判据很直接：**超过保留期的就没有查的价值了**。
// 它们和 `backup/` / `migration/` 不一样 —— 后者是数据安全网，删不删要人拍板
// （`health.ts` 里那句「超了是 warn，不是自动删」说的是预算，不是保留期）。
//
// ## 为什么不按体积删
//
// 按体积删会「删最新的还是最老的」两难：按容量截断必然先删最老的，但容量一超就把还在
// 排查窗口里的也删了；而按**时间**删语义干净（「一周前的东西不再保留」），也不受突发量影响。
//
// ## 边界
//
//   · 只动这两个目录，别的一律不碰（看到不认识的文件名就跳过，不猜）；
//   · 解析不出日期的文件**不删**（宁可留着，也别按错误的判据动手）；
//   · 任何异常都吞掉 —— 它是启动路径上的旁路，不该因为一个读不动的文件让服务起不来。

import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

/** 缺省保留 7 天（与投递正文同一个量级：排查窗口通常就是「这几天」） */
export const DEBUG_LOG_KEEP_DAYS = 7;

export interface RetentionOptions {
    /** 数据根（`~/.diy2`） */
    readonly home: string;
    /** 保留多久（毫秒）；缺省 `DEBUG_LOG_KEEP_DAYS` 天 */
    readonly keepMs?: number;
    /** 时钟（测试注入） */
    readonly now?: () => number;
}

export interface RetentionResult {
    /** 删掉的文件数 */
    readonly removed: number;
    /** 删掉的字节数（估算，按 stat 的大小） */
    readonly bytes: number;
}

/** `cpu-2026-11-29T00-14-30.043+0800.cpuprofile` → 2026-11-29 那份的时刻 */
function profileTimeOf(name: string): number | undefined {
    const match = /^cpu-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})/.exec(name);
    if (match === null) return undefined;
    const [, y, mo, d, h, mi, s] = match;
    // 文件名里带的就是本地时间（落盘时用的是本地钟），按本地时区解析回 epoch
    const at = new Date(
        Number(y),
        Number(mo) - 1,
        Number(d),
        Number(h),
        Number(mi),
        Number(s),
    ).getTime();
    return Number.isFinite(at) ? at : undefined;
}

/** `2026-12-11.jsonl.zst` / `2026-12-11.idx.jsonl` → 那一天 00:00（本地） */
function dayTimeOf(name: string): number | undefined {
    const match = /^(\d{4})-(\d{2})-(\d{2})\./.exec(name);
    if (match === null) return undefined;
    const at = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getTime();
    return Number.isFinite(at) ? at : undefined;
}

/**
 * 一个目录按「文件名里的日期」做保留期；不认识的文件一律跳过。
 *
 * **异步**：这条护栏（`check-sync-io`）对 `apps/diy2/server` 是硬要求 —— 同步 IO 会把整个
 * 事件循环（渲染 / RPC / 流式输出）一起按停，而这里要 stat 上千个文件（实测 profile 1424 份）。
 */
async function pruneDir(
    dir: string,
    timeOf: (name: string) => number | undefined,
    before: number,
): Promise<RetentionResult> {
    let names: string[];
    try {
        names = await readdir(dir);
    } catch {
        return { removed: 0, bytes: 0 };
    }
    let removed = 0;
    let bytes = 0;
    for (const name of names) {
        const at = timeOf(name);
        if (at === undefined || at >= before) continue;
        const file = join(dir, name);
        let size = 0;
        try {
            const info = await stat(file);
            if (!info.isFile()) continue;
            size = info.size;
        } catch {
            continue;
        }
        try {
            await rm(file, { force: true });
            removed += 1;
            bytes += size;
        } catch {
            /* 删不掉就留着：下一轮启动再试 */
        }
    }
    return { removed, bytes };
}

/**
 * 清掉两处调试产物里超过保留期的文件。
 *
 * 返回删了多少（没删就是 0/0），调用方按需记一行日志 —— 不写日志也不算错
 * （安静启动是老规矩：没有任何东西该被删时，别在启动输出里加噪声）。
 */
export async function pruneDebugLogs(options: RetentionOptions): Promise<RetentionResult> {
    const keepMs = options.keepMs ?? DEBUG_LOG_KEEP_DAYS * 24 * 60 * 60 * 1000;
    const now = options.now ?? Date.now;
    const before = now() - keepMs;
    const profile = await pruneDir(join(options.home, 'log', 'profile'), profileTimeOf, before);
    const request = await pruneDir(join(options.home, 'log', 'request'), dayTimeOf, before);
    return { removed: profile.removed + request.removed, bytes: profile.bytes + request.bytes };
}
