// chat.history 的 tool 结果裁剪：回包体积的唯一闸门（2026-11-26，28MB → 秒级）。
import { describe, expect, it } from 'vitest';

import { trimToolResults } from '../server/app';
import type { Item } from '@diy-agent/protocol';

const base = { id: 'x', seq: 1, turn: 1, turnId: 't1', at: 1, status: 'done' as const };

function tool(result: unknown): Item {
    return {
        ...base,
        author: { id: 'b1', name: 'b', color: '#fff', role: 'bot' },
        type: 'tool',
        data: { name: 'bash', result, state: 'ok' },
    };
}

describe('trimToolResults —— 历史回包瘦身', () => {
    it('小结果原样带（不动内容）', () => {
        const item = tool('ok');
        const [out] = trimToolResults([item]);
        expect(out).toBe(item);
    });

    it('大结果裁到 120 字，并写明原文多少字（不假装是全部）', () => {
        const big = 'x'.repeat(9_500_000);
        const [out] = trimToolResults([tool(big)]);
        const result = (out as Extract<Item, { type: 'tool' }>).data.result as string;
        expect(result.length).toBeLessThan(200);
        expect(result).toContain('原文 9500000 字');
    });

    it('外置条目的 preview 也裁到 120 字（ref / bytes / lines 不动）', () => {
        // 2026-11-30 起 >120 字的结果直接外置，条目里没有 result，只剩 preview（头尾各
        // 最多 40 行 / 8000 字）。只裁 result 时这些条目每条驮最多 16KB 回包 ——
        // 回包体积直接回到 2026-11-26 瘦身前。
        const ref = {
            ref: 'runs/tool/2026-11-30/task-a/call_1.txt',
            bytes: 30_000,
            lines: 500,
            truncated: true as const,
            preview: { head: 'h'.repeat(4000), tail: 't'.repeat(4000) },
        };
        const item: Item = {
            ...base,
            author: { id: 'b1', name: 'b', color: '#fff', role: 'bot' },
            type: 'tool',
            data: { name: 'bash', state: 'ok', output: ref },
        };
        const [out] = trimToolResults([item]);
        const output = (out as Extract<Item, { type: 'tool' }>).data.output!;
        expect(output.preview.head.length).toBeLessThan(200);
        expect(output.preview.tail.length).toBeLessThan(200);
        expect(output.preview.head).toContain('历史里只带前 120 字');
        // 身份信息不能动：UI 靠它显示大小 / 行数，链接靠它核 ref
        expect(output.ref).toBe(ref.ref);
        expect(output.bytes).toBe(ref.bytes);
        expect(output.lines).toBe(ref.lines);
    });

    it('preview 没超阈值时原样返回（不造新对象）', () => {
        const ref = {
            ref: 'runs/tool/2026-11-30/task-a/call_2.txt',
            bytes: 900,
            lines: 3,
            truncated: true as const,
            preview: { head: '短预览', tail: '' },
        };
        const item: Item = {
            ...base,
            author: { id: 'b1', name: 'b', color: '#fff', role: 'bot' },
            type: 'tool',
            data: { name: 'bash', state: 'ok', output: ref },
        };
        expect(trimToolResults([item])[0]).toBe(item);
    });

    it('非 tool 条目一个字节都不动（chat / notice / error）', () => {
        const chat: Item = {
            ...base,
            author: { id: 'b1', name: 'b', color: '#fff', role: 'bot' },
            type: 'chat',
            data: { text: 'y'.repeat(5000) },
        };
        const [out] = trimToolResults([chat]);
        expect(out).toBe(chat);
    });

    it('result 不是字符串（对象/空）不碰 —— 结构不是我们造的，不猜', () => {
        const obj = tool({ stdout: 'z'.repeat(100_000) });
        const [out] = trimToolResults([obj]);
        expect(out).toBe(obj);
    });
});
