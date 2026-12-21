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
//   · 分节**优先用 manifest 里落盘的**（u16：写侧按 help/vars 切好 `{label, bytes, sha}`）；
//     旧 manifest 没有这一栏时回退现切 —— 两条路是**同一份实现**（`system-chunks.ts`）。
//   · 不出本机：只读 `<home>/content/`，不碰任何导出口。

import { localISOString } from '@diy-agent/time';

import {
    dayOfEntry,
    diffSegments,
    listSteps,
    readBlob,
    readManifest,
    type SegmentRef,
} from '@diy-agent/diy2-storage';
import { bytesOf, chunksOfSystem, systemTextOf } from '@diy-agent/diy2-runtime';

// 分节的实现只有一份（写侧 `content-store` 与读端共用）：`system-chunks.ts`。这里再导出，
// 别处（`traces-read`、测试）照旧从本文件取，不必关心它搬过家。
export { splitSystem, systemTextOf } from '@diy-agent/diy2-runtime';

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
            // 写侧落盘时已切好（u16）：直接拿，不必为了看节大小去读 5 万字节的 blob；
            // 而且它记的是**那一刻**的切分，后来的切分规则改了也不会回头改写历史。
            if (systemSeg.chunks !== undefined) {
                chunks = systemSeg.chunks.map((chunk) => ({ label: chunk.label, bytes: chunk.bytes, sha: chunk.sha }));
            }
            const wantsText = opts.seq !== undefined && entry.seq === opts.seq;
            if (chunks === undefined || wantsText) {
                const raw = await readBlob(opts.home, systemSeg.sha);
                const text = raw === null ? null : systemTextOf(raw);
                if (text !== null) {
                    // 旧 manifest（没有 `chunks` 栏，u16 之前落的）：回退现切 —— 与写侧同一份实现。
                    chunks ??= chunksOfSystem(text).map((chunk) => ({ label: chunk.label, bytes: chunk.bytes, sha: chunk.sha }));
                    if (wantsText) system = { text, bytes: bytesOf(text) };
                }
            }
        }
        const step: ContentStep = {
            seq: entry.seq,
            at: localISOString(new Date(entry.at)),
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
