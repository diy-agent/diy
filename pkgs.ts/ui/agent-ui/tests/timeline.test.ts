// timeline.test.ts —— 按轮分组（buildAgentTimeline / processSummaryOf，批 18 / u56 阶段 1d）。

import { describe, expect, it } from 'vitest';

import type { AgentItem } from '@diy-agent/agent-protocol';

import { buildAgentTimeline, processSummaryOf, textOfEntry } from '../src/timeline';

const human = { id: 'human:me', name: '我', role: 'human' as const };
const bot = { id: 'bot', name: '助手', role: 'bot' as const };

const item = (patch: Partial<AgentItem> & { id: string; type: string; at: number }): AgentItem => ({
    seq: 1,
    ...patch,
    data: { turnId: 't1', ...(patch.data ?? {}) },
});

describe('buildAgentTimeline：按轮分组', () => {
    it('同一轮的 bot 条目归一条 assistant（过程组 + 文本），用户消息单独成条', () => {
        const items: AgentItem[] = [
            item({ id: 'u1', type: 'chat', at: 1, author: human, text: '先看看目录', data: { turnId: 't1' } }),
            item({ id: 'r1', type: 'reasoning', at: 2, author: bot, text: '先想想', data: { turnId: 't1' } }),
            item({ id: 'tool1', type: 'tool', at: 3, author: bot, status: 'done', data: { turnId: 't1', name: 'bash' } }),
            item({ id: 'b1', type: 'chat', at: 4, author: bot, text: '当前目录是 /tmp', data: { turnId: 't1' } }),
        ];
        const entries = buildAgentTimeline(items);
        expect(entries.map((entry) => entry.key)).toEqual(['u1', 't1:bot']);
        const assistant = entries[1]!;
        expect(assistant.role).toBe('assistant');
        expect(assistant.blocks.map((block) => block.kind)).toEqual(['process', 'text']);
        const process = assistant.blocks[0]!;
        expect(process.kind === 'process' && process.runs.map((run) => run.kind)).toEqual(['reasoning', 'tool']);
        expect(textOfEntry(assistant)).toBe('当前目录是 /tmp');
    });

    it('不同 turnId 的 assistant 分开成条；文本结束后再来的过程开启新过程组', () => {
        const items: AgentItem[] = [
            item({ id: 'b1', type: 'chat', at: 1, author: bot, text: '第一段', data: { turnId: 't1' } }),
            item({ id: 'r1', type: 'reasoning', at: 2, author: bot, text: '想', data: { turnId: 't1' } }),
            item({ id: 'b2', type: 'chat', at: 3, author: bot, text: '第二段', data: { turnId: 't1' } }),
            item({ id: 'b3', type: 'chat', at: 4, author: bot, text: '下一轮', data: { turnId: 't2' } }),
        ];
        const entries = buildAgentTimeline(items);
        expect(entries.map((entry) => entry.key)).toEqual(['t1:bot', 't2:bot']);
        expect(entries[0]!.blocks.map((block) => block.kind)).toEqual(['text', 'process', 'text']);
    });

    it('同一轮同作者被用户插话打断成两段 → key 不重复（第二段带 #1）', () => {
        const items: AgentItem[] = [
            item({ id: 'b1', type: 'chat', at: 1, author: bot, text: '第一段', data: { turnId: 't1' } }),
            item({ id: 'u1', type: 'chat', at: 2, author: human, text: '插话', data: { turnId: 't1' } }),
            item({ id: 'b2', type: 'chat', at: 3, author: bot, text: '第二段', data: { turnId: 't1' } }),
        ];
        const keys = buildAgentTimeline(items).map((entry) => entry.key);
        expect(keys).toEqual(['t1:bot', 'u1', 't1:bot#1']);
        expect(new Set(keys).size).toBe(keys.length);
    });

    it('空正文的 chat 条目（流式占位）不切开过程组（对齐 chat-core runsOf）', () => {
        const items: AgentItem[] = [
            item({ id: 'r1', type: 'reasoning', at: 1, author: bot, text: '先想', data: { turnId: 't1' } }),
            item({ id: 'b0', type: 'chat', at: 2, author: bot, text: '', data: { turnId: 't1' } }),
            item({ id: 'tool1', type: 'tool', at: 3, author: bot, data: { turnId: 't1', name: 'bash' } }),
            item({ id: 'r2', type: 'reasoning', at: 4, author: bot, text: '再想', data: { turnId: 't1' } }),
            item({ id: 'b1', type: 'chat', at: 5, author: bot, text: '答完了', data: { turnId: 't1' } }),
        ];
        const blocks = buildAgentTimeline(items)[0]!.blocks;
        expect(blocks.map((block) => block.kind)).toEqual(['process', 'text']);
        expect(processSummaryOf(blocks[0]!.kind === 'process' ? blocks[0]!.runs : [])).toBe('执行了 1 步 · 思考 2 段');
    });

    it('无 author 的 chat（结论项 c-*）不进时间线（对齐 chat-core buildTimeline）', () => {
        const items: AgentItem[] = [
            item({ id: 'msg-1#1', type: 'chat', at: 1, author: bot, text: '现在是 10:00', data: { turnId: 't1' } }),
            item({ id: 'c-t1-bot', type: 'chat', at: 2, text: '现在是 10:00', data: { turnId: 't1' } }),
        ];
        const entries = buildAgentTimeline(items);
        expect(entries.length).toBe(1);
        expect(entries[0]!.blocks.length).toBe(1);
        expect(textOfEntry(entries[0]!)).toBe('现在是 10:00');
    });

    it('error / ask 是硬边界：切断过程组并独立成块', () => {
        const items: AgentItem[] = [
            item({ id: 'r1', type: 'reasoning', at: 1, author: bot, text: '想', data: { turnId: 't1' } }),
            item({ id: 'e1', type: 'error', at: 2, author: bot, text: '炸了', data: { turnId: 't1' } }),
            item({ id: 'tool1', type: 'tool', at: 3, author: bot, data: { turnId: 't1', name: 'bash' } }),
        ];
        const blocks = buildAgentTimeline(items)[0]!.blocks;
        expect(blocks.map((block) => block.kind)).toEqual(['process', 'error', 'process']);
    });

    it('压缩（type=compact 或 notice 带 data.compact）归进过程组；job-done notice 独立成条', () => {
        const compactNotice = item({
            id: 'n1',
            type: 'notice',
            at: 2,
            author: bot,
            data: { turnId: 't1', compact: { kind: 'result' } },
        });
        const jobNotice = item({ id: 'n2', type: 'notice', at: 3, data: { turnId: 't1', job: { run: 'r1' } } });
        const entries = buildAgentTimeline([compactNotice, jobNotice]);
        // compact notice 有 author=bot → 进 assistant 条目的 process 组；job-done 无 author → 独立条
        expect(entries[0]!.role).toBe('assistant');
        expect(entries[0]!.blocks[0]!.kind).toBe('process');
        expect(entries[1]!.role).toBe('notice');
        expect(entries[1]!.blocks[0]!.kind).toBe('notice');
    });
});

describe('processSummaryOf：过程组标题', () => {
    const run = (kind: 'reasoning' | 'tool' | 'compact', status?: AgentItem['status']) => ({
        kind,
        item: item({ id: `${kind}-${String(Math.random())}`, type: kind, at: 1, ...(status === undefined ? {} : { status }) }),
    });

    it('执行了 N 步 · 思考 N 段 · 压缩 N 次', () => {
        const runs = [run('reasoning'), run('tool', 'done'), run('tool', 'done'), run('compact')] as never;
        expect(processSummaryOf(runs)).toBe('执行了 2 步 · 思考 1 段 · 压缩 1 次');
    });

    it('有失败工具 → （K 步失败）；有运行中工具 → 正在执行 N 步…', () => {
        const failed = [run('tool', 'done'), run('tool', 'failed')] as never;
        expect(processSummaryOf(failed)).toBe('执行了 2 步（1 步失败）');
        // diy2 的 tool 失败在 data.state='error'（item.status 仍是 done）
        const diy2Failed = [
            {
                kind: 'tool',
                item: item({ id: 'tool-x', type: 'tool', at: 1, status: 'done', data: { state: 'error' } }),
            },
            { kind: 'tool', item: item({ id: 'tool-y', type: 'tool', at: 2, status: 'done', data: { state: 'ok' } }) },
        ] as never;
        expect(processSummaryOf(diy2Failed)).toBe('执行了 2 步（1 步失败）');
        const running = [run('tool', 'streaming'), run('reasoning')] as never;
        expect(processSummaryOf(running)).toBe('正在执行 1 步… · 思考 1 段');
    });
});
