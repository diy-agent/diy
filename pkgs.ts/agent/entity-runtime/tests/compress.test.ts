// compress.test.ts —— compress 工具的回执口径：把宿主结果翻译给模型，不吞错。
//
// 核心不变量：工具**不替模型想**（摘要从参数来），也**不把失败抛出去** ——
// 抛错会把这一轮打成失败；「没得压 / 摘要没成」都要以一句话回执如实告诉模型。

import { describe, expect, it } from 'vitest';

import { compressTool, type CompressHost, type CompressOutcome } from '../../chat-tools/src/compress';

type ToolLike = { execute: (input: unknown, options?: unknown) => Promise<unknown> };

function makeTool(outcome: CompressOutcome) {
    const calls: Array<{ summary: string; keepTurns?: number }> = [];
    const host: CompressHost = {
        compress: async (input) => {
            calls.push(input);
            return outcome;
        },
    };
    const tool = compressTool(host) as unknown as ToolLike;
    return { tool, calls };
}

describe('compress 工具', () => {
    it('没有宿主就没有这个工具（而不是给了再失败）', async () => {
        expect(compressTool(undefined)).toBeUndefined();
    });

    it('成功：summary / keepTurns 原样交宿主，回执写清压了多少', async () => {
        const { tool, calls } = makeTool({
            ok: true,
            dropped: 12,
            before: { entries: 34, chars: 68_000 },
            after: { entries: 22, chars: 41_000 },
            keepTurns: 2,
            summarized: true,
        });

        const text = await tool.execute({ summary: '【摘要】结论 X、待办 Y', keepTurns: 2 });

        expect(calls).toEqual([{ summary: '【摘要】结论 X、待办 Y', keepTurns: 2 }]);
        expect(String(text)).toContain('折叠 12 条');
        expect(String(text)).toContain('34 → 22');
        expect(String(text)).toContain('保留最近 2 轮');
        // 折叠从下一轮生效：这一轮的请求已经按旧上下文发出去了，别让模型等错东西
        expect(String(text)).toContain('下一轮生效');
    });

    it('keepTurns 不传：交宿主时就不带（缺省归房间）', async () => {
        const { tool, calls } = makeTool({
            ok: true,
            dropped: 1,
            before: { entries: 3, chars: 900 },
            after: { entries: 2, chars: 300 },
            keepTurns: 2,
            summarized: true,
        });

        await tool.execute({ summary: 'x' });

        expect(calls).toEqual([{ summary: 'x' }]);
    });

    it('没得压：一句话回执，不抛错（抛错会把这一轮打成失败）', async () => {
        const { tool } = makeTool({ ok: false, reason: '没有可压缩的内容（历史都在保留轮内）' });

        const text = await tool.execute({ summary: 'x' });

        expect(String(text)).toContain('没压成');
        expect(String(text)).toContain('没有可压缩的内容');
    });

    it('不传 summary（按指令未摘要）：回执说「按指令」，不说「没写成」', async () => {
        const calls: Array<{ summary?: string; keepTurns?: number }> = [];
        const host: CompressHost = {
            compress: async (input) => {
                calls.push(input);
                return {
                    ok: true,
                    dropped: 2,
                    before: { entries: 5, chars: 900 },
                    after: { entries: 3, chars: 300 },
                    keepTurns: 2,
                    summarized: false,
                };
            },
        };
        const tool = compressTool(host) as unknown as ToolLike;

        const text = await tool.execute({ keepTurns: 2 });

        // 不传 summary → 宿主收到的就是不带 summary 的入参（走 noSummary 路径）
        expect(calls).toEqual([{ keepTurns: 2 }]);
        expect(String(text)).toContain('折叠 2 条');
        expect(String(text)).toContain('按指令未生成摘要');
        expect(String(text)).not.toContain('摘要没写成');
    });

    it('折叠生效但摘要没成：回执分开说（别把「压了」说成「没压」）', async () => {
        const { tool } = makeTool({
            ok: true,
            dropped: 3,
            before: { entries: 5, chars: 900 },
            after: { entries: 2, chars: 300 },
            keepTurns: 0,
            summarized: false,
            summaryError: 'summary 为空（没有可写进折叠说明的摘要）',
        });

        const text = await tool.execute({ summary: '   ' });

        expect(String(text)).toContain('折叠 3 条');
        expect(String(text)).toContain('摘要没写成');
        expect(String(text)).toContain('折叠已生效，沿用旧摘要');
    });
});
