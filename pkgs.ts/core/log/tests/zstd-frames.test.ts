// zstd-frames.test.ts —— 「多 frame 拼接」容器的读侧（u49）。
//
// 判据：
//   Z1 三条记录 → 三个 frame；每条独立解出来都对
//   Z2 只解其中一帧：拿到的是那一条，不是整份（随机读的实质）
//   Z3 尾巴被截断（模拟写到一半崩）⇒ 前面几帧仍完整，`tornStart` 指出尾巴起点
//   Z4 结构坏了（magic 被改）⇒ 抛，不给错的区间

import { describe, expect, it } from 'vitest';

import { compressZstdFrame, decompressZstdFrame, scanZstdFrames } from '../src/zstd-frames';

const records = ['{"a":1}', '{"b":"第二条，带中文"}', '{"c":3}'];

function container(): Buffer {
    return Buffer.concat(records.map((text) => compressZstdFrame(text)));
}

describe('Z1/Z2 分帧与随机读', () => {
    it('三条记录 = 三个 frame，各自解得对', () => {
        const scan = scanZstdFrames(container());
        expect(scan.frames).toHaveLength(3);
        expect(scan.tornStart).toBeUndefined();
        expect(
            scan.frames.map((_, index) => decompressZstdFrame(container(), scan.frames[index]!).toString('utf8')),
        ).toEqual(records);
    });

    it('只解第 2 帧 = 只要那一条', () => {
        const buffer = container();
        const scan = scanZstdFrames(buffer);
        expect(decompressZstdFrame(buffer, scan.frames[1]!).toString('utf8')).toBe(records[1]);
    });
});

describe('Z3/Z4 崩溃与损坏', () => {
    it('尾巴截断 ⇒ 前面完整，tornStart 指在最后一帧起点', () => {
        const full = container();
        const scan = scanZstdFrames(full);
        const last = scan.frames[2]!;
        const torn = scanZstdFrames(full.subarray(0, last.start + 5));
        expect(torn.frames).toHaveLength(2);
        expect(torn.tornStart).toBe(last.start);
    });

    it('magic 被改 ⇒ 抛（不给错区间）', () => {
        const broken = container();
        broken.writeUInt32LE(0xdeadbeef, 0);
        expect(() => scanZstdFrames(broken)).toThrow(/magic/);
    });
});
