// context-tree.test.ts —— 上下文树的数据层（u136）
//
// 这份测试的主线是**一个统计口径错误**：`usage.inputTokens` 是整轮各步之和，
// 不是一次请求的大小。第一版实现拿它去比「一次请求的转录」得出「历史占 97.8%」，
// 完全错。所以下面每条都在钉「两个口径分开」。

import { describe, expect, it } from 'vitest';

import { contextTreeOf, turnUsageRowsOf } from '@diy-agent/agent';
import type { TranscriptEntry } from '@diy-agent/agent';

const entry = (role: 'user' | 'assistant' | 'tool', content: string, turn: number): TranscriptEntry => ({
    message: { role, content },
    origin: role === 'user' ? 'public' : 'self',
    turn,
});

describe('contextTreeOf：一次请求的构成', () => {
    it('按真实拼装顺序分段：system → 历史 → 增量', async () => {
        const tree = contextTreeOf({
            system: '你是助手',
            transcript: [entry('user', 'hi', 1)],
            delta: '变量增量',
        });
        expect(tree.segments.map((s) => s.kind)).toEqual(['system', 'transcript', 'delta']);
    });

    it('历史按**轮次**分组（人不逐条读，轮次才是阅读单位）', async () => {
        const tree = contextTreeOf({
            transcript: [entry('user', 'a', 1), entry('assistant', 'b', 1), entry('user', 'c', 2)],
        });
        const transcript = tree.segments.find((s) => s.kind === 'transcript')!;
        expect(transcript.children?.map((c) => c.label)).toEqual(['第 1 轮', '第 2 轮']);
        expect(transcript.entries).toBe(3);
        // 子项之和 = 父项
        const sum = (transcript.children ?? []).reduce((acc, c) => acc + c.tokens, 0);
        expect(sum).toBe(transcript.tokens);
    });

    it('system 为空 / 没给就不占一段（别画一个 0 的条）', async () => {
        const tree = contextTreeOf({ transcript: [entry('user', 'hi', 1)], system: '   ' });
        expect(tree.segments.map((s) => s.kind)).toEqual(['transcript']);
    });

    it('空房间：没有分段，不抛错', async () => {
        const tree = contextTreeOf({ transcript: [] });
        expect(tree.segments).toEqual([]);
        expect(tree.perRequestEstimatedTokens).toBe(0);
    });

    it('**只报一次请求的量** —— 这个字段的语义就是单次，不是整轮', async () => {
        // 这条钉的是命名与语义：曾经这里叫 estimatedTokens + 一个 calibration 比值，
        // 而 measured.inputTokens（整轮）混进来做校准，于是同一棵树里出现了两个口径。
        const tree = contextTreeOf({ transcript: [entry('user', 'x'.repeat(400), 1)] });
        expect(tree).not.toHaveProperty('measured');
        expect(tree).not.toHaveProperty('calibration');
        // 400 个 ASCII 字符 ➜ 一百多 token（CJK 感知的粗估，不追求精确）
        expect(tree.perRequestEstimatedTokens).toBeGreaterThan(50);
        expect(tree.perRequestEstimatedTokens).toBeLessThan(500);
    });
});

describe('turnUsageRowsOf：整轮 vs 单次（关键区分）', () => {
    it('算出 perRequestInput，才是和「上下文有多大」可比的那个数', async () => {
        // 真实数据：fl-01a246dc 的 dev 轮 —— 整轮 52586、3 步
        const [row] = turnUsageRowsOf([
            { turn: 8, botId: 'bot-dev', usage: { inputTokens: 52586, outputTokens: 283 }, requests: 3 },
        ]);
        expect(row?.inputTokens).toBe(52586);
        expect(row?.requests).toBe(3);
        expect(row?.perRequestInput).toBe(Math.round(52586 / 3)); // ≈ 17529
    });

    it('没有 requests 就算不出单次 —— 留 undefined，不瞎猜', async () => {
        const [row] = turnUsageRowsOf([
            { turn: 8, botId: 'bot-dev', usage: { inputTokens: 52586, outputTokens: 283 } },
        ]);
        expect(row?.perRequestInput).toBeUndefined();
        // 整轮的数照样给（它对账用）
        expect(row?.inputTokens).toBe(52586);
    });

    it('环比差额：定位「哪一轮突然涨了」', async () => {
        const rows = turnUsageRowsOf([
            { turn: 8, botId: 'dev', usage: { inputTokens: 52586, outputTokens: 283 }, requests: 3 },
            { turn: 9, botId: 'review', usage: { inputTokens: 284776, outputTokens: 4111 }, requests: 13 },
        ]);
        expect(rows[0]?.deltaFromPrev).toBeUndefined();
        expect(rows[1]?.deltaFromPrev).toBe(284776 - 52586);
    });

    it('按轮次排序（入参乱序也要稳）', async () => {
        const rows = turnUsageRowsOf([
            { turn: 9, botId: 'b', usage: { inputTokens: 200, outputTokens: 1 } },
            { turn: 8, botId: 'a', usage: { inputTokens: 100, outputTokens: 1 } },
        ]);
        expect(rows.map((r) => r.turn)).toEqual([8, 9]);
        expect(rows[1]?.deltaFromPrev).toBe(100);
    });

    it('没结算的轮（usage 缺）不参与差额，也不写 0', async () => {
        const rows = turnUsageRowsOf([
            { turn: 8, botId: 'a', usage: { inputTokens: 100, outputTokens: 1 } },
            { turn: 9, botId: 'b' }, // 报错轮：没有 usage
            { turn: 10, botId: 'c', usage: { inputTokens: 300, outputTokens: 1 } },
        ]);
        expect(rows[1]?.inputTokens).toBeUndefined();
        // 第 10 轮与第 8 轮比（跳过错的那条），不是与 0 比
        expect(rows[2]?.deltaFromPrev).toBe(200);
    });
});
