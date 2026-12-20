// reverse.test.ts —— AG-UI 事件 → diy AgentEvent 的反向投影（与 ./projection 同一张映射表）。
//
// 钉的判据：
//   ① 标准槽位翻回 diy 事件：run.started / text.delta / reasoning.delta / tool.call（args 三帧合成）/
//      tool.result（content 解回原值 + isError）/ state / item(a2ui)；终态 run.finished（reason/usage/cost）/
//      run.failed；
//   ② CUSTOM diy.* 按出口同一张表翻回：item / ask / notice / progress / turn.usage / context.usage /
//      model.changed / skill.loaded / context.changed；
//   ③ 投影 → 反向 一圈下来 diy 的语义不丢（回归：谁改了映射表的另一头，这里就红）。

import { describe, expect, it } from 'vitest';

import type { AgentEvent } from '@diy-agent/agent-protocol';

import { createAguiProjector, createAguiReverseProjector, type AguiEvent } from '../src/index';

const THREAD = 'default/reverse';
const NOW = 1_700_000_000_000;

/** diy 事件 → AG-UI → diy 事件（一圈） */
function roundtrip(events: readonly AgentEvent[]): AgentEvent[] {
    const projector = createAguiProjector({ threadId: THREAD, runId: 'run-1', now: () => NOW });
    const reverse = createAguiReverseProjector({ runId: 'run-1', now: () => NOW });
    const out: AgentEvent[] = [];
    for (const event of events) {
        for (const agui of projector.project(event)) {
            for (const back of reverse.project(agui)) out.push(back);
        }
    }
    return out;
}

describe('createAguiReverseProjector', () => {
    it('一轮完整语义（文本 / 推理 / 工具 / a2ui / 状态 / 自定义 / 终态）投影再反向不丢', () => {
        const events: AgentEvent[] = [
            { type: 'run.started', runId: 'diy-run-1', at: NOW },
            { type: 'reasoning.delta', runId: 'diy-run-1', delta: '想一下' },
            { type: 'tool.call', runId: 'diy-run-1', callId: 'c1', name: 'now', input: { tz: 'UTC' } },
            { type: 'tool.result', runId: 'diy-run-1', callId: 'c1', output: { now: '2026-01-01T00:00:00Z' } },
            { type: 'text.delta', runId: 'diy-run-1', delta: '现在' },
            { type: 'text.delta', runId: 'diy-run-1', delta: '时间…' },
            { type: 'item', item: { id: 'a1', at: NOW, type: 'a2ui', text: '[{"version":"1.0"}]' } },
            { type: 'state', state: { city: 'NYC' } },
            {
                type: 'ask',
                runId: 'diy-run-1',
                ask: { id: 'ask-1', questions: [{ id: 'q1', question: '选哪个？', kind: 'choice' }] } as never,
            },
            { type: 'notice', kind: 'compacted', text: '折叠了 2 条' },
            { type: 'progress', awaiting: 'model-stream', idleMs: 10, alive: true, stage: 'quiet' },
            {
                type: 'turn.usage',
                runId: 'diy-run-1',
                step: 1,
                modelKey: 'm1',
                usage: { inputTokens: 10, outputTokens: 2 },
                cost: 0.01,
            },
            { type: 'context.usage', runId: 'diy-run-1', tokens: 1200, windowTokens: 128_000 },
            { type: 'model.changed', model: { modelKey: 'm2' } },
            { type: 'skill.loaded', name: 'demo', skill: { name: 'demo', desc: 'd', content: 'c' } },
            { type: 'context.changed', context: { vars: { cwd: { path: '/tmp' } } } },
            {
                type: 'run.finished',
                runId: 'diy-run-1',
                reason: 'done',
                usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 4 },
                cost: 0.001,
            },
        ];
        const back = roundtrip(events);
        // 投影→反向 的 runId 是请求给的（run-1），不是 diy 内部 runId
        expect(back.map((event) => event.type)).toEqual([
            'run.started',
            'reasoning.delta',
            'tool.call',
            'tool.result',
            'text.delta',
            'text.delta',
            'item',
            'state',
            'ask',
            'notice',
            'progress',
            'turn.usage',
            'context.usage',
            'model.changed',
            'skill.loaded',
            'context.changed',
            'run.finished',
        ]);
        expect(back[0]).toMatchObject({ type: 'run.started', runId: 'run-1', at: NOW });
        expect(back[2]).toMatchObject({ type: 'tool.call', callId: 'c1', name: 'now', input: { tz: 'UTC' } });
        expect(back[3]).toMatchObject({ type: 'tool.result', callId: 'c1', output: { now: '2026-01-01T00:00:00Z' } });
        expect(back[6]).toMatchObject({ type: 'item', item: { id: 'a1', type: 'a2ui', text: '[{"version":"1.0"}]' } });
        expect(back[7]).toMatchObject({ type: 'state', state: { city: 'NYC' } });
        expect(back[8]).toMatchObject({ type: 'ask', ask: { id: 'ask-1' } });
        expect(back[9]).toMatchObject({ type: 'notice', kind: 'compacted', text: '折叠了 2 条' });
        expect(back[10]).toMatchObject({ type: 'progress', awaiting: 'model-stream', idleMs: 10, alive: true });
        expect(back[11]).toMatchObject({ type: 'turn.usage', step: 1, modelKey: 'm1', cost: 0.01 });
        expect(back[12]).toMatchObject({ type: 'context.usage', tokens: 1200, windowTokens: 128_000 });
        expect(back[13]).toMatchObject({ type: 'model.changed', model: { modelKey: 'm2' } });
        expect(back[14]).toMatchObject({ type: 'skill.loaded', name: 'demo' });
        expect(back[16]).toMatchObject({
            type: 'run.finished',
            runId: 'run-1',
            reason: 'done',
            usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 4 },
            cost: 0.001,
        });
    });

    it('工具失败（isError）与 run.failed / cancelled 的终态翻得回来', () => {
        const back = roundtrip([
            { type: 'run.started', runId: 'r1', at: NOW },
            { type: 'tool.result', runId: 'r1', callId: 'c1', output: 'boom', isError: true },
            { type: 'run.failed', runId: 'r1', message: '模型挂了' },
        ]);
        expect(back[1]).toMatchObject({ type: 'tool.result', callId: 'c1', output: 'boom', isError: true });
        expect(back[2]).toMatchObject({ type: 'run.failed', message: '模型挂了' });

        const cancelled = roundtrip([
            { type: 'run.started', runId: 'r1', at: NOW },
            { type: 'run.finished', runId: 'r1', reason: 'cancelled' },
        ]);
        expect(cancelled.at(-1)).toMatchObject({ type: 'run.finished', reason: 'cancelled' });
    });

    it('item 的 chat 条目（CUSTOM diy.item）原样翻回', () => {
        const item = {
            id: 'u-1',
            at: NOW,
            type: 'chat' as const,
            author: { id: 'human:me', name: '我', role: 'human' as const },
            status: 'done' as const,
            text: '在吗',
        };
        const back = roundtrip([
            { type: 'item', item },
            { type: 'run.started', runId: 'r1', at: NOW },
            { type: 'run.finished', runId: 'r1', reason: 'done' },
        ]);
        expect(back[0]).toMatchObject({ type: 'run.started', runId: 'run-1' });
        expect(back[1]).toEqual({ type: 'item', item });
    });

    it('没见过的 CUSTOM / 未知事件不报错、不产事件', () => {
        const reverse = createAguiReverseProjector();
        const unknown: AguiEvent = { type: 'CUSTOM', name: 'someone.else', value: { x: 1 }, timestamp: NOW };
        expect(reverse.project(unknown)).toEqual([]);
        expect(reverse.finished).toBe(false);
    });
});
