// zstd-frames.ts —— 「多 zstd frame 顺序拼接」容器的读侧原语（u49）。
//
// ── 为什么不是 gzip ──
//   gzip 是单条 deflate 流：想读第 N 字节只能从头解（`createGunzip` 没有 seek）。
//   能随机的变体都要额外结构（BGZF 的 64KB block + `.gzi` 索引就是自己重做了这一层）。
//   zstd 允许**一串独立 frame 拼在一个文件里**，而 frame 边界**不解压就能扫出来** ——
//   只要记下 `[start, end)`，随机读就变成「解那一帧」。dsh 的会话日志正是这么做的
//   （`<upstream>/deepseek-harness/packages/session/session-persistence-jsonl/src/zstd.ts`），
//   这里按同一思路重写了一份最小实现，只覆盖我们需要的两件事：
//     · 追加：每写一条记录 = 追加一个独立 frame（崩了只丢最后一帧）
//     · 定位：扫 frame 边界拿偏移表（不碰数据），按偏移解单帧
//
// ── 不做什么 ──
//   不实现字典、不做吞吐优化（一条记录一次 `zstdCompressSync` 足够：raw request 60KB 级）。
//   分帧大小由调用方决定（我们 = 一条记录一帧），本文件不攒批。

import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';

const ZSTD_MAGIC = 0xfd2fb528;

/** 一个结构完整的 zstd frame 占的字节区间 */
export interface ZstdFrameRange {
    /** 起始字节（含） */
    readonly start: number;
    /** 结束字节（不含） */
    readonly end: number;
}

export interface ZstdFrameScan {
    /** 按文件顺序的完整 frame */
    readonly frames: readonly ZstdFrameRange[];
    /**
     * 末尾那帧的起点（文件在帧中间就结束了）。
     *
     * 崩溃/断电会留下这个尾巴：**前面每一帧都还是好的**，把它截掉即可。
     * 不是错误 —— 这就是追加式容器要能说清的那种状态。
     */
    readonly tornStart?: number;
}

/** 一帧的压缩结果（带 checksum：坏字节能被 zstd 自己发现，不用我们再存一份校验和去比） */
export function compressZstdFrame(text: string): Buffer {
    return zstdCompressSync(Buffer.from(text, 'utf8'), { params: { [constants.ZSTD_c_checksumFlag]: 1 } });
}

/** 解一帧（调用方保证 `range` 来自 `scanZstdFrames`） */
export function decompressZstdFrame(buffer: Buffer, range: ZstdFrameRange): Buffer {
    return zstdDecompressSync(buffer.subarray(range.start, range.end));
}

function corrupt(reason: string): Error {
    return new Error(`zstd 容器结构坏了：${reason}`);
}

/**
 * 扫出所有完整 frame 的区间（**不解压**）。
 *
 * 走的是 zstd 的帧结构：magic → frame header descriptor（单段 / 字典 / 内容长度 / 校验）→
 * 逐块 header（3 字节：last 标志、类型、大小）→ 块体 → 可选 4 字节校验和。
 * 任何一处对不上就抛（结构坏了比给个错区间好）；文件在帧中间结束则返回 `tornStart`。
 */
export function scanZstdFrames(buffer: Buffer): ZstdFrameScan {
    const frames: ZstdFrameRange[] = [];
    let offset = 0;
    while (offset < buffer.length) {
        const start = offset;
        if (buffer.length - offset < 4) return { frames, tornStart: start };
        if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) throw corrupt(`第 ${String(offset)} 字节不是 frame magic`);
        offset += 4;
        if (offset >= buffer.length) return { frames, tornStart: start };

        const descriptor = buffer.readUInt8(offset);
        offset += 1;
        if ((descriptor & 0x08) !== 0) throw corrupt('frame header 的保留位不是 0');

        const contentSizeFlag = descriptor >>> 6;
        const singleSegment = (descriptor & 0x20) !== 0;
        const checksum = (descriptor & 0x04) !== 0;
        const dictionaryFlag = descriptor & 0x03;
        const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
        const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
        const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
        if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start };
        offset += remainingHeaderBytes;

        for (;;) {
            if (buffer.length - offset < 3) return { frames, tornStart: start };
            const header = buffer.readUIntLE(offset, 3);
            offset += 3;
            const lastBlock = (header & 0x01) !== 0;
            const blockType = (header >>> 1) & 0x03;
            const blockSize = header >>> 3;
            if (blockType === 3) throw corrupt('块类型 3 是保留值');
            // RLE 块只占 1 字节（不管 header 里写多大）
            const bodyBytes = blockType === 1 ? 1 : blockSize;
            if (buffer.length - offset < bodyBytes) return { frames, tornStart: start };
            offset += bodyBytes;
            if (lastBlock) break;
        }
        if (checksum) {
            if (buffer.length - offset < 4) return { frames, tornStart: start };
            offset += 4;
        }
        frames.push({ start, end: offset });
    }
    return { frames };
}
