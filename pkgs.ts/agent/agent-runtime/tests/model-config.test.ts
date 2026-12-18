// model-config.test.ts —— 模型切换 / 推理强度（model.set + 目录 + 快照 + 传给 adapter）。

import { describe, expect, it } from 'vitest';

import type { AgentEvent, AgentModelOption } from '@diy-agent/agent-protocol';
import { createAgentRuntime, type AgentAdapter } from '@diy-agent/agent-runtime';

const OPTIONS: AgentModelOption[] = [
    { modelKey: 'acc@p/m1', provider: 'p', account: 'acc', model: 'm1', efforts: ['low', 'high'] },
    { modelKey: 'acc@p/m2', provider: 'p', account: 'acc', model: 'm2', efforts: [] },
];

function collect(events$: ReturnType<ReturnType<typeof createAgentRuntime>['command']>): Promise<AgentEvent[]> {
    return new Promise((resolve, reject) => {
        const events: AgentEvent[] = [];
        events$.subscribe({
            next: (event) => events.push(event),
            error: (error: unknown) => reject(error instanceof Error ? error : new Error(String(error))),
            complete: () => resolve(events),
        });
    });
}

function captureAdapter(): AgentAdapter & { models: unknown[] } {
    const models: unknown[] = [];
    return {
        id: 'a',
        models,
        run(input) {
            models.push(input.model);
            return {
                subscribe(observer) {
                    queueMicrotask(() => {
                        observer.next?.({ type: 'text.delta', runId: input.runId, delta: 'ok' });
                        observer.complete?.();
                    });
                    return { unsubscribe() {} };
                },
            };
        },
    };
}

describe('model.set / 模型目录 / 推理强度', () => {
    it('model.set 改当前值 → model.changed 事件 + snapshot.model 含目录；下一次 run 传给 adapter', async () => {
        const adapter = captureAdapter();
        const runtime = createAgentRuntime({ agents: { default: adapter }, models: OPTIONS });
        const snap0 = await runtime.snapshot('t1');
        expect(snap0.model).toEqual({ options: OPTIONS });

        const events = await collect(
            runtime.command({
                threadId: 't1',
                command: { type: 'model.set', modelKey: 'acc@p/m1', reasoningEffort: 'high' },
            }),
        );
        expect(events).toEqual([
            {
                type: 'model.changed',
                model: { modelKey: 'acc@p/m1', reasoningEffort: 'high', options: OPTIONS },
            },
        ]);
        const snap1 = await runtime.snapshot('t1');
        expect(snap1.model).toMatchObject({ modelKey: 'acc@p/m1', reasoningEffort: 'high' });

        await collect(runtime.command({ threadId: 't1', command: { type: 'user.message', text: 'hi' } }));
        expect(adapter.models[0]).toEqual({ modelKey: 'acc@p/m1', reasoningEffort: 'high' });

        // 空串 = 恢复缺省 effort
        const cleared = await collect(
            runtime.command({ threadId: 't1', command: { type: 'model.set', reasoningEffort: '' } }),
        );
        expect(cleared[0]).toEqual({
            type: 'model.changed',
            model: { modelKey: 'acc@p/m1', options: OPTIONS },
        });
    });
});
