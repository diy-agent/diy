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
import type { DatabaseSync } from 'node:sqlite';

import { safeName } from '@diy-agent/agent';
import { pruneExecutionContent, type ExecutionRetentionResult } from '@diy-agent/entity-runtime';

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


// ── 业务存储里的执行内容（#15，2026-12-17）────────────────────────────
//
// 与上面的调试产物分开：这里清的是**业务表里**的 reasoning / tool 行与它们的库外正文。
// 策略可配（<home>/retention.json；见 config.ts::retentionOverridesOf），缺省：
//   · 归档判据：task closed 或 无活动 30 天（closed-or-idle，用户 2026-12-17 定）
//   · tool 调用：会话完成后保留 30 天再清行 + runs/tool / toolout 文件
//   · sweepIntervalHours：定时扫的间隔（缺省 24h）
export interface ContentRetentionPolicy {
    /** 无活动多少天算归档（closed 的任务不看这条） */
    archiveIdleDays: number;
    /** 会话完成后 tool 调用保留多少天 */
    toolKeepDays: number;
    /** 定时清理间隔（小时） */
    sweepIntervalHours: number;
}

export const DEFAULT_CONTENT_RETENTION: ContentRetentionPolicy = {
    archiveIdleDays: 30,
    toolKeepDays: 30,
    sweepIntervalHours: 24,
};

export interface ExecutionSweepResult extends ExecutionRetentionResult {
    /** 删掉的 runs/tool/<日>/<chat> 目录数 */
    readonly toolDirsRemoved: number;
    /** 删掉的历史 <home>/toolout 文件数 */
    readonly legacyTooloutRemoved: number;
}

/**
 * 盘上 tool 输出：按「已过 tool 保留期的 chat」删 `runs/tool/<每个日期>/<chatId>/`。
 * 逐日遍历的理由与 `removeChatOutputs` 相同（目录按日分区，房间在第二层）。
 */
async function removeChatToolDirs(home: string, chatId: string): Promise<number> {
    const base = join(home, 'runs', 'tool');
    let days: string[];
    try {
        days = await readdir(base);
    } catch {
        return 0;
    }
    let removed = 0;
    const dirName = safeName(chatId);
    for (const day of days) {
        const dir = join(base, day, dirName);
        try {
            const info = await stat(dir);
            if (!info.isDirectory()) continue;
            await rm(dir, { recursive: true, force: true });
            removed += 1;
        } catch {
            /* 那个日目录没有这个房间 / 删不掉：跳过 */
        }
    }
    return removed;
}

/** 历史 `<home>/toolout/*.txt`（旧路径，没有房间归属）：按 mtime 超过保留期删 */
async function pruneLegacyToolout(home: string, before: number): Promise<number> {
    const dir = join(home, 'toolout');
    let names: string[];
    try {
        names = await readdir(dir);
    } catch {
        return 0;
    }
    let removed = 0;
    for (const name of names) {
        if (!name.endsWith('.txt')) continue;
        const file = join(dir, name);
        try {
            const info = await stat(file);
            if (!info.isFile() || info.mtimeMs >= before) continue;
            await rm(file, { force: true });
            removed += 1;
        } catch {
            /* 删不掉就留着下一轮 */
        }
    }
    return removed;
}

/**
 * 跑一遍执行内容清理：DB 先按策略删 reasoning / tool 行，再按返回的 chat 列表清盘上文件。
 * 幂等；任何异常由调用方记一行警告，不挡启动。
 */
export async function sweepExecutionRetention(options: {
    readonly home: string;
    readonly store: { readonly db: DatabaseSync };
    readonly policy: ContentRetentionPolicy;
    readonly now?: () => number;
}): Promise<ExecutionSweepResult> {
    const now = (options.now ?? Date.now)();
    const result = pruneExecutionContent(options.store.db, {
        now,
        archiveIdleMs: options.policy.archiveIdleDays * 24 * 60 * 60 * 1000,
        toolKeepMs: options.policy.toolKeepDays * 24 * 60 * 60 * 1000,
    });
    let toolDirsRemoved = 0;
    for (const chatId of result.toolPurgedChatIds) {
        toolDirsRemoved += await removeChatToolDirs(options.home, chatId);
    }
    const legacyTooloutRemoved = await pruneLegacyToolout(
        options.home,
        now - options.policy.toolKeepDays * 24 * 60 * 60 * 1000,
    );
    return { ...result, toolDirsRemoved, legacyTooloutRemoved };
}

/**
 * 启动即跑一次 + 定时扫（intervalHours；timer unref 不挡退出）。
 * 入口（prod / dev）在 listen 之后调用；关服时调返回的 stop。
 */
export function startRetentionSweep(options: {
    readonly sweep: () => Promise<ExecutionSweepResult | undefined>;
    readonly intervalHours: number;
    readonly onResult?: (result: ExecutionSweepResult) => void;
    readonly onError?: (error: unknown) => void;
}): () => void {
    const run = (): void => {
        void options
            .sweep()
            .then((result) => {
                if (result !== undefined) options.onResult?.(result);
            })
            .catch((error: unknown) => {
                options.onError?.(error);
            });
    };
    run();
    const ms = Math.max(1, Math.floor(options.intervalHours * 60 * 60 * 1000));
    const timer = setInterval(run, ms);
    timer.unref();
    return () => clearInterval(timer);
}
