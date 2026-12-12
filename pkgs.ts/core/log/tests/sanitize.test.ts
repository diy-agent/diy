// sanitize.test.ts —— 超预算时**身份键要留下**（2026-12-12 真机踩到的那条）。
//
// 背景：`diy2.llm.request` 的 `gen_ai.input.messages` 能有十几 KB，整块超预算时
// `sanitizeData` 以前把它整体换成 `{truncated:true, bytes}` —— 于是 `diy2.room.id` /
// `diy2.turn.id` 一起没了，按房间筛 span 一条都找不到（用户看到的是「这个房间没有 trace」）。
// 现在：给了 `keepKeys` 就保住身份键、其余大值压成短摘要。

import { describe, expect, it } from 'vitest';

import { SPAN_IDENTITY_KEYS, sanitizeData } from '../src/sanitize.js';

const big = 'x'.repeat(20_000);

describe('sanitizeData', () => {
    it('没超预算时原样返回（不带 truncated 标记）', () => {
        const out = sanitizeData({ 'diy2.room.id': 'room-a', 'diy2.turn.id': 'turn-1' }, 16 * 1024);
        expect(out).toEqual({ 'diy2.room.id': 'room-a', 'diy2.turn.id': 'turn-1' });
    });

    it('超预算且没给 keepKeys：保持老行为（整块换成截断标记）', () => {
        const out = sanitizeData({ 'gen_ai.input.messages': big, 'diy2.room.id': 'room-a' }, 1024);
        expect(out).toEqual({ truncated: true, bytes: expect.any(Number) });
    });

    it('超预算但给了 keepKeys：身份键留原值，大值被压短，带 truncated 标记', () => {
        const out = sanitizeData(
            { 'gen_ai.input.messages': big, 'diy2.room.id': 'room-a', 'diy2.turn.id': 'turn-1' },
            1024,
            { keepKeys: SPAN_IDENTITY_KEYS },
        );
        expect(out?.['diy2.room.id']).toBe('room-a');
        expect(out?.['diy2.turn.id']).toBe('turn-1');
        const messages = String(out?.['gen_ai.input.messages']);
        expect(messages.length).toBeLessThan(400);
        expect(messages).toContain('+');
        expect(out?.truncated).toBe(true);
        // 落盘体积确实降下来了（否则「压」是假的）
        expect(JSON.stringify(out).length).toBeLessThan(1024);
    });

    it('对象型大值压成结构化标记（正文不落盘，体积可读）', () => {
        const out = sanitizeData(
            { 'gen_ai.input.messages': [{ role: 'user', content: big }], 'diy2.room.id': 'room-a' },
            512,
            { keepKeys: SPAN_IDENTITY_KEYS },
        );
        expect(out?.['diy2.room.id']).toBe('room-a');
        expect(out?.['gen_ai.input.messages']).toMatchObject({ truncated: true });
    });
});
