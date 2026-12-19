// trace-disk.ts —— 从**落盘的 trace 文件**里取「某个房间最近的那些 span」（u51）。
//
// 为什么需要它（2026-12-11 真机）：
//   执行视图一直只读内存环（`span-ring.ts`，容量 500 条会话 span）。真机上出现的是
//   「生产实例 5192 打开这个房间的执行视图 → 这个房间内存里没有执行记录」，而同一时刻
//   盘上 `~/.diy2/log/trace/2026-12-1*.jsonl` 里这个房间有 345 条 span / 6 轮。
//   两条完全正常的原因会让内存环里没有它：
//     ① 实例重启过（内存随进程没了）；② 这些轮次被别的房间挤出了 500 条的窗口。
//   这两件事都**不该等于「看不到」** —— span 已经落盘了，读盘就有。
//
// 边界（别把这里写成「再实现一遍 trace 存储」）：
//   · 只读最近的几个文件（缺省 2 个：今天 + 昨天，一轮可能跨零点），不扫全目录；
//   · 只按房间筛 + 按 `at` 排序 + 取尾部 limit 条，不做任何聚合（账本是 UI 的事）；
//   · 形状与内存环**同一套**（`RecentSpanEntry`）：`seq` 由这里补，取负数
//     （`-n … -1`），于是「盘上的老账」永远排在「内存里的新 span」前面 ——
//     界面按 `seq` 合并去重时不会因为序号撞车把新 span 顶掉。

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import type { RecentSpanEntry } from './span-ring';

/** 缺省取多少条（与内存环容量同量级） */
const DEFAULT_LIMIT = 500;
/** 缺省读几个日文件（今天 + 昨天） */
const DEFAULT_FILES = 2;
/** 单次读盘上限（超过就只读最新的那几个文件，别把一次点击变成几百 MB 的读取） */
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;

export interface DiskSpansOptions {
    /** 数据根（`<home>/log/trace/` 在里面） */
    readonly home: string;
    /** 房间 / 会话 id（`gen_ai.conversation.id` 或 `diy2.room.id`） */
    readonly chatId: string;
    readonly limit?: number | undefined;
    readonly files?: number | undefined;
    readonly maxBytes?: number | undefined;
}

export interface DiskSpansResult {
    readonly spans: RecentSpanEntry[];
    /** 一次读了多少（给界面 / 排障说清成本，不用猜） */
    readonly stats: { readonly files: number; readonly bytes: number; readonly scanned: number };
}

interface TraceFilePart {
    /** 文件名里的日期段（`2026-12-18`） */
    date: string;
    /** 轮转号：0 = 当前文件（`.jsonl`），1 = `.jsonl.1`（比当前老），越大越老 */
    rotation: number;
}

/** `2026-12-18.jsonl` / `2026-12-18.jsonl.1` → 日期 + 轮转号；别的文件（如 spool）不算 */
function traceFilePartOf(name: string): TraceFilePart | undefined {
    const match = /^(.+)\.jsonl(?:\.(\d+))?$/.exec(name);
    if (match === null) return undefined;
    return { date: match[1] ?? name, rotation: match[2] === undefined ? 0 : Number(match[2]) };
}

/** 一行 trace jsonl 里本模块用得上的字段（别的字段原样透传） */
interface TraceLine {
    readonly at?: unknown;
    readonly trace_id?: unknown;
    readonly span_id?: unknown;
    readonly parent_id?: unknown;
    readonly name?: unknown;
    readonly duration_ms?: unknown;
    readonly status?: unknown;
    readonly attrs?: unknown;
}

function str(value: unknown): string | undefined {
    return typeof value === 'string' ? value : undefined;
}

/**
 * 读盘取「这个房间最近的 span」。
 *
 * 全同步：人在界面上打开执行视图时读一次，量是最近两个日文件（真机 3.6 MB / 两万行内）。
 * **不在请求热路径上、不在流式循环里**，与 `inspect.ts` 的 `readSpans` 同一处口径。
 */
export function recentSpansFromDisk(options: DiskSpansOptions): DiskSpansResult {
    const limit = Math.max(1, options.limit ?? DEFAULT_LIMIT);
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    const dir = join(options.home, 'log', 'trace');
    const chatId = options.chatId;

    let names: string[];
    try {
        // 轮转出来的 `.jsonl.1` / `.jsonl.2` 也要算：10MB 就轮转，当天早些时候的轮次常常已经在 .1
        // 里；当天最新的是无后缀的 `.jsonl`，同一天的轮转号越大越老（.1 → .2 依次递减）。
        // sync-io-ok: 列几十个文件名（一次性），不在热路径
        names = readdirSync(dir)
            .map((name) => ({ name, part: traceFilePartOf(name) }))
            .filter((item): item is { name: string; part: TraceFilePart } => item.part !== undefined)
            .sort((a, b) =>
                a.part.date === b.part.date
                    ? a.part.rotation - b.part.rotation
                    : b.part.date.localeCompare(a.part.date),
            )
            .slice(0, options.files ?? DEFAULT_FILES)
            .map((item) => item.name);
    } catch {
        return { spans: [], stats: { files: 0, bytes: 0, scanned: 0 } };
    }

    const picked: { path: string; bytes: number }[] = [];
    let bytes = 0;
    for (const name of names) {
        const path = join(dir, name);
        let size = 0;
        try {
            // sync-io-ok: 同上（stat 一次文件名即可知道要不要读）
            size = statSync(path).size;
        } catch {
            continue;
        }
        if (bytes + size > maxBytes && picked.length > 0) break;
        picked.push({ path, bytes: size });
        bytes += size;
    }

    const matched: RecentSpanEntry[] = [];
    let scanned = 0;
    for (const file of picked) {
        let text: string;
        try {
            // sync-io-ok: 读最近两个日文件（真机 3.6 MB），人点开才读一次
            text = readFileSync(file.path, 'utf8');
        } catch {
            continue;
        }
        for (const line of text.split('\n')) {
            if (line === '') continue;
            let parsed: TraceLine;
            try {
                parsed = JSON.parse(line) as TraceLine;
            } catch {
                continue; // 半行（正在写）：跳过
            }
            scanned += 1;
            const attrs = (parsed.attrs ?? undefined) as Record<string, unknown> | undefined;
            if (attrs === undefined) continue;
            const chatOf = str(attrs['gen_ai.conversation.id']) ?? str(attrs['diy2.room.id']);
            if (chatOf !== chatId) continue;
            const at = str(parsed.at);
            const traceId = str(parsed.trace_id);
            const spanId = str(parsed.span_id);
            const name = str(parsed.name);
            if (at === undefined || traceId === undefined || spanId === undefined || name === undefined) continue;
            matched.push({
                at,
                trace_id: traceId,
                span_id: spanId,
                ...(str(parsed.parent_id) === undefined ? {} : { parent_id: str(parsed.parent_id) }),
                name,
                duration_ms: typeof parsed.duration_ms === 'number' ? parsed.duration_ms : 0,
                status: str(parsed.status) ?? 'unset',
                attrs,
                // 负数序号：盘上的比内存里的都老（合并去重靠 seq，见文件头）
                seq: 0,
            });
        }
    }

    // 文件里按「结束时刻」写的，跨文件跨进程都不保证顺序 —— 按 `at` 排一次再截尾。
    // 用 `Date.parse` 而不是字符串比较：`at` 带时区偏移（`+0800` / `+0000`），
    // 字符串序只在同一偏移下才等于时间序（跨夏令时/跨机器写出来的文件就会排错）。
    matched.sort((a, b) => {
        const ta = Date.parse(a.at);
        const tb = Date.parse(b.at);
        if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
        return a.at < b.at ? -1 : a.at > b.at ? 1 : a.seq - b.seq;
    });
    const tail = matched.length > limit ? matched.slice(matched.length - limit) : matched;
    const spans = tail.map((span, index) => ({ ...span, seq: index - tail.length }));
    return { spans, stats: { files: picked.length, bytes, scanned } };
}
