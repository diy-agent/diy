// client.test.ts —— createAguiWsClient（AgentClient 的 AG-UI/WS 实现）端到端：
// 走真 diy-rpc 通道（内存 transport）+ 真 runtime，覆盖 agent-ui 依赖的那几条路径：
//   ① 发消息 / 流式 / 工具 / ask / a2ui：AgentCommand(user.message) → RunAgentInput → AG-UI 事件 → 反向 → AgentEvent
//   ② 换模型（model.set → forwardedProps.modelKey → model.changed）
//   ③ 技能（skill.load → skill.loaded）+ `/skill:<名>` 引用在快照里可见
//   ④ 压缩（compact → notice + item；随后 snapshot 的 items 变了）
//   ⑤ 取消（run.cancel 命令 → 流内 RUN_FINISHED(cancelled)）
//   ⑥ 快照（agui.snapshot，diy 扩展）

import { describe, expect, it } from 'vitest';

import { ChannelClientBinding, ChannelServerBinding, createMemTransportPair } from '@diy-agent/rpc';
import type { AgentEvent, AgentAskRequest } from '@diy-agent/agent-protocol';
import {
    createAgentRuntime,
    type AgentAdapter,
    type AgentSkillProvider,
} from '@diy-agent/agent-runtime';

import { bindAguiWs, createAguiWsClient } from '../src/index';

const THREAD = 'default/agui-client';

/** 假 adapter：按脚本发事件（可延迟 / 可失败；abort 可观测） */
function scriptedAdapter(
    events: Array<Omit<AgentEvent, 'runId'> | ((runId: string) => AgentEvent)>,
    opts?: { delayMs?: number },
): AgentAdapter & { aborted: boolean[] } {
    const aborted: boolean[] = [];
    return {
        id: 'demo',
        author: { id: 'demo', name: '演示助手', role: 'bot' },
        aborted,
        run(input) {
            return {
                subscribe(observer) {
                    const index = aborted.length;
                    aborted.push(false);
                    input.signal.addEventListener('abort', () => {
                        aborted[index] = true;
                        observer.complete?.();
                    });
                    setTimeout(() => {
                        if (input.signal.aborted) return;
                        for (const item of events) {
                            observer.next?.(
                                (typeof item === 'function' ? item(input.runId) : { ...item, runId: input.runId }) as AgentEvent,
                            );
                        }
                        observer.complete?.();
                    }, opts?.delayMs ?? 0);
                    return {
                        unsubscribe() {
                            aborted[index] = true;
                        },
                    };
                },
            };
        },
    };
}

const SKILLS: AgentSkillProvider = {
    list: () => [{ name: 'demo', desc: '演示技能' }],
    load: (name) =>
        name === 'demo' ? { name: 'demo', desc: '演示技能', content: '按步骤做…' } : undefined,
};

interface Harness {
    client: ReturnType<typeof createAguiWsClient>;
    dispose: () => void;
}

function harness(adapter: AgentAdapter, opts?: { compact?: { keepTurns?: number } }): Harness {
    const { serverTx, clientTx } = createMemTransportPair();
    const server = new ChannelServerBinding(serverTx);
    const runtime = createAgentRuntime({
        agents: { default: adapter },
        skills: SKILLS,
        ...(opts?.compact === undefined ? {} : { compact: opts.compact }),
    });
    bindAguiWs(server, { runtime });
    return {
        client: createAguiWsClient({ client: new ChannelClientBinding(clientTx) }),
        dispose: () => server.destroy(),
    };
}

function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
    return new Promise((resolve, reject) => {
        const deadline = Date.now() + timeoutMs;
        const tick = (): void => {
            if (predicate()) {
                resolve();
                return;
            }
            if (Date.now() > deadline) {
                reject(new Error('等超时'));
                return;
            }
            setTimeout(tick, 5);
        };
        tick();
    });
}

describe('createAguiWsClient（AG-UI/WS 的 AgentClient）', () => {
    it('发消息/流式/工具/ask/a2ui：事件反向成 diy AgentEvent（含 user/bot 条目与终态）', async () => {
        const ask: AgentAskRequest = {
            id: 'ask-1',
            questions: [{ id: 'q1', question: '选哪个？', kind: 'choice' }],
        } as unknown as AgentAskRequest;
        const adapter = scriptedAdapter([
            { type: 'reasoning.delta', delta: '想一下…' },
            { type: 'tool.call', callId: 'c1', name: 'now', input: { tz: 'UTC' } },
            { type: 'tool.result', callId: 'c1', output: { now: '2026-01-01T00:00:00Z' } },
            { type: 'text.delta', delta: '你好' },
            { type: 'item', item: { id: 'a1', at: 1, type: 'a2ui', text: '[{"version":"1.0"}]' } },
            (runId) => ({ type: 'ask', runId, ask }),
        ]);
        const h = harness(adapter);
        const events: AgentEvent[] = [];
        let finished = false;
        await h.client.post({ threadId: THREAD, command: { type: 'user.message', text: '在吗' } }, (event) => {
            events.push(event);
            if (event.type === 'run.finished' || event.type === 'run.failed') finished = true;
        });
        await waitUntil(() => finished);

        expect(events.map((event) => event.type)).toEqual([
            'run.started',
            'item',
            'reasoning.delta',
            'tool.call',
            'tool.result',
            'text.delta',
            'item',
            'ask',
            'item',
            'run.finished',
        ]);
        expect(events[1]).toMatchObject({ item: { type: 'chat', text: '在吗' } });
        expect(events[3]).toMatchObject({ callId: 'c1', name: 'now', input: { tz: 'UTC' } });
        expect(events[4]).toMatchObject({ callId: 'c1', output: { now: '2026-01-01T00:00:00Z' } });
        expect(events[6]).toMatchObject({ item: { id: 'a1', type: 'a2ui', text: '[{"version":"1.0"}]' } });
        expect(events[7]).toMatchObject({ ask: { id: 'ask-1' } });
        expect(events[8]).toMatchObject({ item: { type: 'chat', text: '你好' } });
        expect(events[9]).toMatchObject({ type: 'run.finished', reason: 'done' });

        const snap = await h.client.snapshot(THREAD);
        expect(snap.items.filter((item) => item.type === 'chat').map((item) => item.text)).toEqual(['在吗', '你好']);
        h.dispose();
    });

    it('换模型（model.set）→ model.changed；技能（skill.load）→ skill.loaded；ask.answer → notice', async () => {
        const h = harness(scriptedAdapter([]));
        const modelEvents: AgentEvent[] = [];
        await h.client.post({ threadId: THREAD, command: { type: 'model.set', modelKey: 'm2' } }, (event) =>
            modelEvents.push(event),
        );
        expect(modelEvents.map((event) => event.type)).toContain('model.changed');
        expect(modelEvents.find((event) => event.type === 'model.changed')).toMatchObject({
            model: { modelKey: 'm2' },
        });
        const snap = await h.client.snapshot(THREAD);
        expect(snap.model?.modelKey).toBe('m2');

        const skillEvents: AgentEvent[] = [];
        await h.client.post({ threadId: THREAD, command: { type: 'skill.load', name: 'demo' } }, (event) =>
            skillEvents.push(event),
        );
        expect(skillEvents.find((event) => event.type === 'skill.loaded')).toMatchObject({
            name: 'demo',
            skill: { content: '按步骤做…' },
        });

        const askEvents: AgentEvent[] = [];
        await h.client.post(
            { threadId: THREAD, command: { type: 'ask.answer', askId: 'ask-1', answer: { answers: {} } as never } },
            (event) => askEvents.push(event),
        );
        expect(askEvents.find((event) => event.type === 'notice')).toMatchObject({ kind: 'ask.answered' });
        h.dispose();
    });

    it('压缩（compact）：notice + 摘要 item；随后 snapshot 的 items 变了', async () => {
        const h = harness(scriptedAdapter([{ type: 'text.delta', delta: '答' }]));
        // 两轮对话（各 user + bot 两条 chat = 4 条 chat；两轮 human）
        for (const text of ['第一轮', '第二轮']) {
            const events: AgentEvent[] = [];
            let finished = false;
            await h.client.post({ threadId: THREAD, command: { type: 'user.message', text } }, (event) => {
                events.push(event);
                if (event.type === 'run.finished' || event.type === 'run.failed') finished = true;
            });
            await waitUntil(() => finished);
        }
        const before = await h.client.snapshot(THREAD);
        expect(before.items.filter((item) => item.type === 'chat')).toHaveLength(4);

        const compactEvents: AgentEvent[] = [];
        await h.client.post({ threadId: THREAD, command: { type: 'compact', keepTurns: 1 } }, (event) =>
            compactEvents.push(event),
        );
        expect(compactEvents.find((event) => event.type === 'notice')).toMatchObject({ kind: 'compacted' });
        expect(compactEvents.find((event) => event.type === 'item')).toMatchObject({
            item: { type: 'compact' },
        });
        const after = await h.client.snapshot(THREAD);
        expect(after.items.filter((item) => item.type === 'chat')).toHaveLength(2);
        expect(after.items[0]).toMatchObject({ type: 'compact' });
        h.dispose();
    });

    it('取消（run.cancel 命令）：慢轮收到 run.finished(cancelled)，adapter 的 signal 被 abort', async () => {
        const adapter = scriptedAdapter([{ type: 'text.delta', delta: '慢' }], { delayMs: 200 });
        const h = harness(adapter);
        const events: AgentEvent[] = [];
        let finished = false;
        await h.client.post({ threadId: THREAD, command: { type: 'user.message', text: '跑慢点' } }, (event) => {
            events.push(event);
            if (event.type === 'run.finished' || event.type === 'run.failed') finished = true;
        });
        await waitUntil(() => events.some((event) => event.type === 'run.started'));

        // cancel = post(run.cancel)（命令流：notice cancelled + RUN_FINISHED(command)）；
        // 慢轮那条流据此收口成 RUN_FINISHED(cancelled) → 反向 run.finished reason=cancelled
        await h.client.cancel?.(THREAD);
        await waitUntil(() => finished);
        expect(events.at(-1)).toMatchObject({ type: 'run.finished', reason: 'cancelled' });
        expect(adapter.aborted.some(Boolean)).toBe(true);
        h.dispose();
    });

    it('断线补洞：snapshot().aguiSeq 对账 → replay(fromSeq) 把后半段事件反向成 AgentEvent 续回（含终态）', async () => {
        const adapter = scriptedAdapter([
            { type: 'reasoning.delta', delta: '想' },
            { type: 'text.delta', delta: '你好' },
        ]);
        const h = harness(adapter);
        const events: AgentEvent[] = [];
        let finished = false;
        await h.client.post({ threadId: THREAD, command: { type: 'user.message', text: '在吗' } }, (event) => {
            events.push(event);
            if (event.type === 'run.finished' || event.type === 'run.failed') finished = true;
        });
        await waitUntil(() => finished);

        const snap = await h.client.snapshot(THREAD);
        expect(typeof snap.aguiSeq).toBe('number');
        expect(snap.aguiSeq).toBeGreaterThan(0);

        // 假装客户端断线前只看到前 3 条 AG-UI 事件 → 从 seq 3 之后重放
        const replayed: AgentEvent[] = [];
        const result = await h.client.replay(THREAD, 3, (event) => replayed.push(event));
        expect(result.lastSeq).toBe(snap.aguiSeq);
        expect(result.finished).toBe(true);
        expect(replayed.at(-1)).toMatchObject({ type: 'run.finished', reason: 'done' });

        // 从 0 重放 = 整轮（reverse 后第一条是 run.started）
        const whole: AgentEvent[] = [];
        const all = await h.client.replay(THREAD, 0, (event) => whole.push(event));
        expect(all.finished).toBe(true);
        expect(whole[0]).toMatchObject({ type: 'run.started' });
        h.dispose();
    });
});
