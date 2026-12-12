// span-ring.ts —— **内存里留最近 N 条 span**，不依赖文件 / 数据库 / 外部后端。
//
// 为什么需要它（u10）：
//   · 文件出口是**批处理 + 轮转**：刚发生的 span 要等 5s 那一批才落盘，而 log 文件本身
//     是按天滚动 + 只留 5 份的 —— 「刚才发生了什么」在盘上反而不好拿；
//   · 外部后端（Jaeger / Langfuse）可能没配、可能连不上、也可能只采样了一部分；
//   · 界面上「这一轮刚刚跑了什么」应当**立刻**能读，不该等落盘、不该解析 jsonl。
//
// 三条硬约束（内存里的东西最容易违反其中一条）：
//   1. **有界**：容量 + 单条属性预算双限。观测是旁路，不许把进程的内存吃掉。
//   2. **不阻塞**：`onEnd` 在 span 结束的同步路径上（那一秒可能几十次），只做 push。
//   3. **与落盘同一个形状**（`spanEntryOf`）：两处说的是同一件事，读的人不该分两套解析。
//
// ⚠️ 脱敏边界：这里的数据**不出本机**（只在本进程内存里，给本机界面/CLI 读），
// 所以保留完整路径（排障要靠它）。**谁要把它发出去，必须自己再过一遍 `./redact`**。
// 这条写在这里是因为「内存里没人看得见」是这类泄漏最常见的理由。

import { spanEntryOf, type ExportedSpan, type FileSpanEntry } from '@diy-agent/log';
import type { ReadableSpan, SpanProcessor } from '@opentelemetry/sdk-trace';

/** 缺省容量：500 条。够看「最近几轮」，又远小于任何进程的内存预算。 */
const DEFAULT_CAPACITY = 500;
/** 单条属性预算：4 KB —— 与落盘的 16 KB 有意不同（内存要紧，正文走 inspect / 外部后端） */
const DEFAULT_MAX_ATTRS_BYTES = 4 * 1024;

export interface RecentSpanEntry extends FileSpanEntry {
    /** 单调递增的序号：同一毫秒内的两条也能排定先后（`at` 只到毫秒） */
    readonly seq: number;
}

/** 剔掉指定键（不改原对象：文件出口还要用原 span） */
function withoutKeys(
    attributes: Readonly<Record<string, unknown>> | undefined,
    keys: readonly string[],
): Readonly<Record<string, unknown>> | undefined {
    if (attributes === undefined) return undefined;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(attributes)) {
        if (keys.includes(key)) continue;
        out[key] = value;
    }
    return out;
}

/**
 * 把超大的**单个属性**压小，而不是让整块属性变成 `{ truncated: true }`。
 *
 * 为什么必须这样做（实测踩到，2026-12-09）：`sanitizeData` 的行为是「整块超预算就全丢」——
 * 对文件出口可以接受（保结构、正文在别处还有），但对**内存出口**是致命的：
 * `diy2.llm.request` 带 `gen_ai.input.messages`（6 KB+）时，model / token / usage /
 * 状态**全部**消失，只剩 `{truncated: true, bytes: 6612}` —— 而内存这条路径存在的意义
 * 恰恰是「一眼能看出刚才发生了什么」。
 *
 * 做法：大的排前面先压，小的（模型名、token 数、耗时这些最关键的小键）原样留着；
 * 压过的记进 `diy2.attrs.truncated`，读的人知道**哪几个键**被压了，而不是只知道「有东西没了」。
 */
function shrinkAttributesOf(
    span: ExportedSpan,
    maxBytes: number,
    override?: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> | undefined {
    const attributes = override ?? span.attributes;
    if (attributes === undefined) return undefined;
    const sizeOf = (value: unknown): number => {
        try {
            return Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');
        } catch {
            return 0;
        }
    };
    const keys = Object.keys(attributes);
    if (keys.length === 0) return undefined;
    let total = sizeOf(attributes);
    // 没超预算就交回 `undefined`（= 用 span 自带的属性，不复制）
    if (total <= maxBytes) return undefined;

    // 大的先压：每压一个减到「只剩一句摘要」，腾出的空间留给小键
    const shrunk: Record<string, unknown> = { ...attributes };
    const touched: string[] = [];
    const bySize = keys
        .map((key) => ({ key, bytes: sizeOf(attributes[key]) }))
        .sort((a, b) => b.bytes - a.bytes);
    for (const { key, bytes } of bySize) {
        if (total <= maxBytes) break;
        // 小属性不动：它们是「一眼看发生了什么」的主体（模型 / token / 状态 / 耗时）
        if (bytes <= SMALL_ATTR_BYTES) continue;
        shrunk[key] = `<省略 ${String(bytes)} 字节>`;
        touched.push(key);
        total = sizeOf(shrunk);
    }
    if (touched.length > 0) {
        shrunk['diy2.attrs.truncated'] = touched;
        total = sizeOf(shrunk);
    }
    // 压到这一步还超（说明小属性本身就很多）：交回原逻辑整块丢，至少 `bytes` 是准的
    if (total > maxBytes) return undefined;
    return shrunk;
}

/** 这个字节数以下的属性一律不动（模型名 / token 数 / 状态 / 耗时都在这一档） */
const SMALL_ATTR_BYTES = 256;

/**
 * 环形缓冲：满了覆盖最旧的。
 *
 * 用数组 + 写指针而不是 `shift()`：`Array.prototype.shift` 是 O(n)，
 * 500 条时每次都在搬 499 个元素 —— 而这跑在 span 结束的同步路径上。
 */
export class SpanRing {
    private readonly capacity: number;
    private readonly maxAttrsBytes: number;
    /**
     * 这条要不要进环（缺省全收）。
     *
     * 为什么需要它（2026-12-09 用户实测问到「为啥挤出缓冲？我还在对话中呢？」）：
     * 界面每 2 秒轮询一次，那些 RPC 自己也带 span（u9）—— 于是 `diy2.rpc` 以每秒几条的
     * 速度把这个 500 条的环灌满，**几分钟就把刚才那一轮挤出去**：唯一想看的（turn / llm / tool）
     * 被没人看的（rpc）挤掉。观测自己的读取动作污染了观测。
     *
     * 清掉它：`diy2.rpc` 这类**不带会话身份**的 span 不进环（它们仍然进文件/外部后端，
     * 「哪个 RPC 慢」在那边查）。不是把容量调大 —— 调大成 5000 只是把「几分钟」变成「几十分钟」。
     */
    private readonly keep: ((span: ExportedSpan) => boolean) | undefined;
    private readonly stripKeys: readonly string[] | undefined;
    /**
     * 收了一条就告诉它（u32：把这条推给该会话的事件流，界面订阅即可，不必轮询）。
     *
     * 为什么在这里而不是另装一个 processor：序列化（`spanEntryOf` + 属性预算）只在
     * `push` 里做一次 —— 两处各做一遍，就迟早一份带正文 38 KB、一份被压成占位符，
     * 「同一个 span 两个样子」是最难画的那种不一致。拿到的 entry 与 `/api/traces/recent`
     * 返回的**完全同形**。
     */
    private onEntry: ((entry: RecentSpanEntry) => void) | undefined;
    private readonly items: (RecentSpanEntry | undefined)[];
    private cursor = 0;
    private seq = 0;
    private dropped = 0;
    /** 被 `keep` 拒掉的条数（与 `dropped` 分开：那是不归它管，不是「丢了」） */
    private skipped = 0;

    constructor(
        options: {
            capacity?: number;
            maxAttrsBytes?: number;
            keep?: (span: ExportedSpan) => boolean;
            /** 进环前剔掉的键（正文类；见 `content-policy.ts` 的 `CONTENT_ATTRIBUTE_KEYS`） */
            stripKeys?: readonly string[];
        } = {},
    ) {
        this.capacity = Math.max(1, options.capacity ?? DEFAULT_CAPACITY);
        this.maxAttrsBytes = Math.max(256, options.maxAttrsBytes ?? DEFAULT_MAX_ATTRS_BYTES);
        this.keep = options.keep;
        this.stripKeys = options.stripKeys;
        this.items = Array.from<RecentSpanEntry | undefined>({ length: this.capacity });
    }

    /**
     * 订阅「新收了一条」（返回取消）。**绝不抛**：这里在 span 结束的同步路径上，
     * 订阅方（广播）出了问题不该连累观测本身。
     */
    setOnEntry(listener: ((entry: RecentSpanEntry) => void) | undefined): () => void {
        this.onEntry = listener;
        return () => {
            if (this.onEntry === listener) this.onEntry = undefined;
        };
    }

    /** 收一条（`ReadableSpan` 或已经序列化好的 entry） */
    push(span: ReadableSpan | ExportedSpan): void {
        if (this.keep !== undefined && !this.keep(span as ExportedSpan)) {
            this.skipped += 1;
            return;
        }
        // 只把**属性**替换掉，span 本身原样传（原型上的 spanContext / duration 不能展开丢）
        //
        // 正文（`gen_ai.input.messages` 这类）**进环前就剔掉**（u77）：环是「刚才这一轮跑了什么」
        // 的索引，不是正文仓 —— 正文在 `content/` 里按 sha 存着，读的人按 turnId/seq 去取。
        // 不剔的话它在环里只会被压成 `<省略 8192 字节>`：既看不到、又白占预算。
        const stripped =
            this.stripKeys === undefined ? undefined : withoutKeys(span.attributes, this.stripKeys);
        const entry: FileSpanEntry = spanEntryOf(
            span as ExportedSpan,
            this.maxAttrsBytes,
            shrinkAttributesOf(span as ExportedSpan, this.maxAttrsBytes, stripped) ?? stripped,
        );
        this.seq += 1;
        const item: RecentSpanEntry = { ...entry, seq: this.seq };
        this.items[this.cursor] = item;
        this.cursor = (this.cursor + 1) % this.capacity;
        this.dropped = Math.max(0, this.seq - this.capacity);
        if (this.onEntry !== undefined) {
            try {
                this.onEntry(item);
            } catch {
                /* 订阅方的事不归观测管 */
            }
        }
    }

    /**
     * 最近的 N 条（**新的在前**）。
     *
     * @param limit 缺省 = 全部；给了就只回前 `limit` 条
     * @param filter 只看匹配的（`trace_id` / `turn_id`，两个都给 = 与）
     */
    recent(limit?: number, filter: { traceId?: string; turnId?: string } = {}): RecentSpanEntry[] {
        const out: RecentSpanEntry[] = [];
        for (let i = 1; i <= this.capacity; i += 1) {
            const index = (this.cursor - i + this.capacity) % this.capacity;
            const item = this.items[index];
            if (item === undefined) break;
            if (filter.traceId !== undefined && item.trace_id !== filter.traceId) continue;
            if (filter.turnId !== undefined && item.attrs?.['diy2.turn.id'] !== filter.turnId) continue;
            out.push(item);
            if (limit !== undefined && out.length >= limit) break;
        }
        return out;
    }

    /** 现状（`/api/traces/recent` 的头部信息：容量与「已经丢了多少条」） */
    stats(): { capacity: number; size: number; received: number; dropped: number; filtered: number } {
        return {
            capacity: this.capacity,
            size: Math.min(this.seq, this.capacity),
            received: this.seq,
            dropped: this.dropped,
            // 被 keep 拒掉的（如不受待见的 rpc）：它们没进这个环，**不是丢了**
            filtered: this.skipped,
        };
    }

    clear(): void {
        this.items.fill(undefined);
        this.cursor = 0;
        this.dropped = 0;
        // `seq` 不重置：它是「一共收了多少」的凭证，重置会让 `dropped` 算错
    }
}

/**
 * 把 ring 装成一个 SpanProcessor（而不是 Exporter）。
 *
 * 为什么是 processor：processor 的 `onEnd` 是**同步**的，而我们只要 push 一下；
 * exporter 要走 `export(spans, done)` 的批处理回调，还要处理 `ExportResult` —— 那套是给
 * 「要发到进程外」用的，内存里留一份不该背这个复杂度。
 */
export function ringSpanProcessor(ring: SpanRing): SpanProcessor {
    return {
        onStart: () => undefined,
        // `sync-io` 之类的护栏不涉及：这里没有任何 IO
        onEnd: (span: ReadableSpan) => {
            // **绝不抛**：`onEnd` 抛出去会连累同一 provider 上其它 processor（文件出口可能
            // 因此少一条），而内存出口本身只是「顺带留一份」—— 丢了它不该影响别人。
            // 这个 try 不是「防御性冗余」：`shrinkAttributesOf` 里如果哪天动了 span 的形状，
            // 症状就是「某类 span 一条都进不来」而不是报错（2026-12-09 实测踩过）。
            try {
                ring.push(span);
            } catch {
                // 静默：内存出口失败不影响任何人；要看痕迹就去外部后端 / 文件出口
            }
        },
        shutdown: () => Promise.resolve(),
        forceFlush: () => Promise.resolve(),
    };
}
