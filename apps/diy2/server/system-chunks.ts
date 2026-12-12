// system-chunks.ts —— system 正文的**分节**：写侧算一次（落进 manifest），读端直接用。
//
// 为什么单独一份（u16，2026-12-12）：哪一节占多少字节，是「这轮为什么这么大」的唯一数据源
// （u12 规划 §4 第 2 件 / 缺陷 D3、D4）。原先只在读端现切 —— 切分规则一改，旧数据就切不对，
// 而且每读一次都要重切。现在 `recordRequest` 落盘时把 `{label, bytes, sha}` 写进 manifest，
// **记的是那一刻的真相**（与 u5「变量树一条变一棵、可回放」同一思路）；旧 manifest 没有这
// 一栏时由读端回退现切（不静默丢，也不假装「只有一节」）。
//
// 纪律：写侧与读端**共用这一份实现**，不许各写一套（两套切法 = 对账永远差几字节）。

import { createHash } from 'node:crypto';

/** 一节正文（切分中间产物） */
export interface SystemChunkText {
    readonly label: string;
    readonly text: string;
}

/** 一节在 manifest 里的样子：只有身份与大小，正文按需从整段 blob 里取 */
export interface SystemChunkRef {
    readonly label: string;
    readonly bytes: number;
    /** 这一节的短指纹（12 位）：判「同一节两步之间变没变」 */
    readonly sha: string;
}

/** `sha256` 前 12 位 —— 与 `diy2.request.system_hash` 同口径 */
export function shortHash(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12);
}

export function bytesOf(text: string): number {
    return Buffer.byteLength(text, 'utf8');
}

/**
 * 把 system 切成三节：`preamble`（手写前缀）/ `help:` / `vars:`。
 *
 * 为什么按这两个顶层键切而不是按 `#` 标题：信封的顶层键是**协议**（help 在第一行、vars 在
 * 最后一节），而 `#` 标题是内容自己的格式（AGENTS.md 里到处是）—— 按后者切会把一节 AGENTS
 * 拆成十几个碎块，看板反而更乱。
 *
 * 切不出来（没有 `help:` / `vars:`）就整段一节，**不硬造**三节空壳。
 */
export function splitSystem(system: string): SystemChunkText[] {
    const helpAt = system.search(/(^|\n)help:\n/);
    const varsAt = system.search(/(^|\n)vars:\n/);
    if (helpAt < 0 || varsAt < 0 || varsAt < helpAt) return [{ label: 'system', text: system }];
    // 切片**不重不漏**：三段按原字节首尾相接（合起来 = 原串），这样「分段字节之和」
    // 才真的能对账；段首那个换行留给显示层去 trim，不在这里悄悄吃掉。
    const parts: SystemChunkText[] = [];
    const preamble = system.slice(0, helpAt);
    if (preamble.trim() !== '') parts.push({ label: 'preamble', text: preamble });
    parts.push({ label: 'help', text: system.slice(helpAt, varsAt) });
    parts.push({ label: 'vars', text: system.slice(varsAt) });
    return parts;
}

/** 切分 + 量字节 + 算指纹（manifest 里存这个） */
export function chunksOfSystem(text: string): SystemChunkRef[] {
    return splitSystem(text).map((part) => ({
        label: part.label,
        bytes: bytesOf(part.text),
        sha: shortHash(part.text),
    }));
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

/**
 * 某一段是不是 system 段（两种存法都算）；是就返回要切分的**正文**，不是返回 null。
 *
 * 写侧用：`segmentsOfBody` 到现在仍是「顶层 system → role:'system'」「messages[] 里的
 * system → role:'message', label:'system'」两种，切分不能只认第一种（真机正是第二种）。
 */
export function systemBodyOfSegment(segment: { readonly role: string; readonly label?: string; readonly text: string }): string | null {
    if (segment.role === 'system') return systemTextOf(segment.text);
    if (segment.role === 'message' && segment.label === 'system') return systemTextOf(segment.text);
    return null;
}
