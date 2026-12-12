// traces-content.ts —— 「这一轮到底发了什么」的**全文读端**（u13，接 ##75 正文仓）。
//
// 为什么要有它（2026-12-12 实测）：执行视图点开一轮，`/api/traces/inspect` 只能给出
// trace 里那段 system 的**前 4 KB**（span 属性预算），而真发出去的是 57 KB —— 93% 看不到；
// 上下文树更是直接算不出（它依赖已退役的会话日志）。
//
// 正文仓（`content-store.ts`，##75）已经按内容寻址存了**全文**（system / 每条消息 / tools
// 各一个 blob + 每请求一条 manifest），缺的只是读端 —— 本文件就是那一步：按 turnId 把
// manifest 与 blob 取回来，顺带把 system 切成 `preamble / help / vars` 三节、把每步与上一步
// 的差异按 sha 比出来。
//
// 纪律：
//   · **拿不到就明说**（`source: 'none'` + `note`），不静默给空 —— 「没存」与「存了但是空」
//     不是一回事（inspect 的 `contentSource` 同口径）。
//   · 分节在**读时切**：写侧只存整段 system，不为了看板改写入格式。
//   · 不出本机：只读 `<home>/content/`，不碰任何导出口。

import { createHash } from 'node:crypto';

import {
    dayOfEntry,
    diffSegments,
    listSteps,
    readBlob,
    readManifest,
    type SegmentRef,
} from './content-store';

export interface ContentChunk {
    readonly label: string;
    readonly bytes: number;
    /** 这一节的短指纹（12 位）：判「同一节两步之间变没变」 */
    readonly sha: string;
}

export interface ContentSegment {
    readonly role: string;
    readonly label?: string;
    readonly sha: string;
    readonly bytes: number;
    /** 只有 system 段带：preamble / help / vars 的切分 */
    readonly chunks?: readonly ContentChunk[];
}

export interface ContentChange {
    readonly role: string;
    readonly label?: string;
    readonly change: 'added' | 'changed' | 'removed';
}

export interface ContentStep {
    readonly seq: number;
    readonly at: string;
    readonly model?: string;
    /** system 整段的短指纹（与 `diy2.request.system_hash` 同口径：sha256 前 12 位） */
    readonly systemHash?: string;
    readonly segments: readonly ContentSegment[];
    /** 与上一步比：按 sha 对齐（前缀相同即「没变」，不逐字节 diff） */
    readonly diffFromPrev?: readonly ContentChange[];
    /** 只有传了 `seq` 才带：点开才读全文，避免一次回几十 KB */
    readonly system?: { readonly text: string; readonly bytes: number };
}

export interface ContentReport {
    readonly turnId: string;
    readonly source: 'content' | 'none';
    /** 拿不到时的原因（给人读的一句话；成功时缺席） */
    readonly note?: string;
    readonly steps: readonly ContentStep[];
}

const shortHash = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12);
const bytesOf = (text: string): number => Buffer.byteLength(text, 'utf8');

/**
 * 把 system 切成三节：`preamble`（手写前缀）/ `help:` / `vars:`。
 *
 * 为什么按这两个顶层键切而不是按 `#` 标题：信封的顶层键是**协议**（help 在第一行、vars 在
 * 最后一节），而 `#` 标题是内容自己的格式（AGENTS.md 里到处是）—— 按后者切会把一节 AGENTS
 * 拆成十几个碎块，看板反而更乱。
 *
 * 切不出来（没有 `help:` / `vars:`）就整段一节，**不硬造**三节空壳。
 */
export function splitSystem(system: string): { label: string; text: string }[] {
    const helpAt = system.search(/(^|\n)help:\n/);
    const varsAt = system.search(/(^|\n)vars:\n/);
    if (helpAt < 0 || varsAt < 0 || varsAt < helpAt) return [{ label: 'system', text: system }];
    // 切片**不重不漏**：三段按原字节首尾相接（合起来 = 原串），这样「分段字节之和」
    // 才真的能对账；段首那个换行留给显示层去 trim，不在这里悄悄吃掉。
    const parts: { label: string; text: string }[] = [];
    const preamble = system.slice(0, helpAt);
    if (preamble.trim() !== '') parts.push({ label: 'preamble', text: preamble });
    parts.push({ label: 'help', text: system.slice(helpAt, varsAt) });
    parts.push({ label: 'vars', text: system.slice(varsAt) });
    return parts;
}

/**
 * 取出「system 的正文」。
 *
 * 两种存法都要兼容：
 *   · `role: system`（顶层 system 字段）—— blob 里就是纯文本；
 *   · `message:system`（OpenAI 形状，system 在 messages[0]）—— blob 里是**整条 message 的 JSON**，
 *     要解一层取 `content`（2026-12-12 实测：不解的话分节全落空，只剩一节 `system`）。
 */
export function systemTextOf(blob: string): string {
    try {
        const parsed = JSON.parse(blob) as { role?: unknown; content?: unknown };
        if (typeof parsed === 'object' && parsed !== null && typeof parsed.content === 'string' && parsed.role === 'system') {
            return parsed.content;
        }
    } catch {
        /* 不是 JSON：当纯文本 */
    }
    return blob;
}

/** 两步之间的段级差异（复用 content-store 的 sha 对齐：先比 sha，不取正文） */
function changesOf(before: readonly SegmentRef[], after: readonly SegmentRef[]): ContentChange[] {
    const diff = diffSegments(before, after);
    const out: ContentChange[] = [];
    for (const seg of diff.added) out.push({ role: seg.role, ...(seg.label === undefined ? {} : { label: seg.label }), change: 'added' });
    for (const pair of diff.changed) {
        out.push({
            role: pair.after.role,
            ...(pair.after.label === undefined ? {} : { label: pair.after.label }),
            change: 'changed',
        });
    }
    for (const seg of diff.removed) out.push({ role: seg.role, ...(seg.label === undefined ? {} : { label: seg.label }), change: 'removed' });
    return out;
}

/**
 * 读一轮的全文构成。
 *
 * @param home 实例数据根（`config.home`；不是 `~/.diy2` —— 从实例内调用时必须给对）
 * @param turnId 轮次 id（`turn-xxxx`）
 * @param seq 只给某一步带 system 全文（缺省 = 全都不带，省流量）
 */
export async function readTurnContent(opts: {
    readonly home: string;
    readonly turnId: string;
    readonly seq?: number;
}): Promise<ContentReport> {
    const entries = await listSteps(opts.home, opts.turnId);
    if (entries.length === 0) {
        return {
            turnId: opts.turnId,
            source: 'none',
            note: '正文仓里没有这一轮的请求：可能早于正文仓（##75，2026-12-12）上线，或已按保留期清掉',
            steps: [],
        };
    }

    const steps: ContentStep[] = [];
    let previous: readonly SegmentRef[] | undefined;
    for (const entry of entries) {
        const manifest = await readManifest(opts.home, dayOfEntry(entry), entry);
        // 坏帧 / 被并发写打断：跳过，但不假装这一轮只有别的几步（下面 note 会说明条数差）
        if (manifest === null) continue;
        const segments = manifest.segments;
        // OpenAI 形状把 system 放在 `messages[0]`（role=system，段是 `message:system`）——
        // 只认 `role === 'system'` 的话，真机上永远找不到 system（2026-12-12 实测）。
        const systemSeg =
            segments.find((segment) => segment.role === 'system') ??
            segments.find((segment) => segment.role === 'message' && segment.label === 'system');
        let chunks: ContentChunk[] | undefined;
        let system: ContentStep['system'];
        if (systemSeg !== undefined) {
            const raw = await readBlob(opts.home, systemSeg.sha);
            const text = raw === null ? null : systemTextOf(raw);
            if (text !== null) {
                chunks = splitSystem(text).map((part) => ({
                    label: part.label,
                    bytes: bytesOf(part.text),
                    sha: shortHash(part.text),
                }));
                if (opts.seq !== undefined && entry.seq === opts.seq) {
                    system = { text, bytes: bytesOf(text) };
                }
            }
        }
        const step: ContentStep = {
            seq: entry.seq,
            at: new Date(entry.at).toISOString(),
            ...(manifest.model === undefined ? {} : { model: manifest.model }),
            ...(systemSeg === undefined ? {} : { systemHash: systemSeg.sha.slice(0, 12) }),
            segments: segments.map((segment) => ({
                role: segment.role,
                ...(segment.label === undefined ? {} : { label: segment.label }),
                sha: segment.sha,
                bytes: segment.bytes,
                ...(segment === systemSeg && chunks !== undefined ? { chunks } : {}),
            })),
            ...(system === undefined ? {} : { system }),
            ...(previous === undefined ? {} : { diffFromPrev: changesOf(previous, segments) }),
        };
        steps.push(step);
        previous = segments;
    }

    if (steps.length === 0) {
        return {
            turnId: opts.turnId,
            source: 'none',
            note: '索引里有这一轮，但 manifest 读不出来（帧损坏或正在写）—— 不是「没发过请求」',
            steps: [],
        };
    }
    return { turnId: opts.turnId, source: 'content', steps };
}
