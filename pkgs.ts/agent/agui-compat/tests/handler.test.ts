// handler.test.ts —— createAguiHandler：AG-UI 1.0 HTTP+SSE 标准 binding 的出口。
//
// 用真的 createAgentRuntime（内存 store + 假 adapter）测，不 mock：
//   ① 合法 RunAgentInput → 200 text/event-stream，SSE 帧 = AG-UI 事件，首条 RUN_STARTED、末条 RUN_FINISHED；
//   ② 坏输入在开流之前用 HTTP 4xx 拒掉（不开流、不发 RUN_STARTED）；
//   ③ 开了流之后的失败走流内 RUN_ERROR；
//   ④ 前置命令（state.patch / model.set）的产物也在流里（STATE_SNAPSHOT / CUSTOM diy.model.changed）；
//   ⑤ 客户端断开（abort）→ runtime 退订 → adapter 收到 abort。

import { describe, expect, it } from 'vitest';

import type { AgentEvent } from '@diy-agent/agent-protocol';
import { createAgentRuntime, type AgentAdapter } from '@diy-agent/agent-runtime';

import { createAguiHandler, type AguiEvent } from '../src/index';

const THREAD = 'default/agui-bench';
const NOW = 1_700_000_000_000;

/** 假 adapter：订阅后异步发几个内容事件 */
function scriptedAdapter(
    events: Array<Omit<AgentEvent, 'runId'> | ((runId: string) => AgentEvent)>,
    opts?: { delayMs?: number; fail?: string },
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
                    });
                    setTimeout(() => {
                        if (input.signal.aborted) {
                            observer.complete?.();
                            return;
                        }
                        if (opts?.fail !== undefined) {
                            observer.error?.(new Error(opts.fail));
                            return;
                        }
                        for (const item of events) {
                            const event =
                                typeof item === 'function' ? item(input.runId) : { ...item, runId: input.runId };
                            observer.next?.(event as AgentEvent);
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

/** 读 Response 的 SSE 帧 → AG-UI 事件数组（按 `\n\n` 切；只认 `data:` 行） */
async function readSse(res: Response): Promise<AguiEvent[]> {
    const text = await res.text();
    return text
        .split('\n\n')
        .filter((frame) => frame.trim() !== '')
        .map((frame) => {
            const lines = frame.split('\n');
            const data = lines.filter((line) => line.startsWith('data: ')).map((line) => line.slice(6));
            expect(data).toHaveLength(1);
            return JSON.parse(data[0]!) as AguiEvent;
        });
}

function post(handler: (req: Request) => Promise<Response>, body: unknown): Promise<Response> {
    return handler(
        new Request('http://test.local/agui', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: typeof body === 'string' ? body : JSON.stringify(body),
        }),
    );
}

function runInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        threadId: THREAD,
        runId: 'run-1',
        messages: [{ id: 'm1', role: 'user', content: '在吗' }],
        ...overrides,
    };
}

describe('createAguiHandler', () => {
    it('合法输入 → 200 text/event-stream：首条 RUN_STARTED（用请求的 runId）、文本事件、末条 RUN_FINISHED', async () => {
        const adapter = scriptedAdapter([{ type: 'text.delta', delta: '你好' }]);
        const runtime = createAgentRuntime({ agents: { default: adapter } });
        const handler = createAguiHandler({ runtime, now: () => NOW });

        const res = await post(handler, runInput());
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toContain('text/event-stream');

        const events = await readSse(res);
        // user / bot 的 chat 条目走 CUSTOM diy.item（diy UI 靠它们落定时间线；标准客户端忽略）
        expect(events.map((event) => event.type)).toEqual([
            'RUN_STARTED',
            'CUSTOM',
            'TEXT_MESSAGE_START',
            'TEXT_MESSAGE_CONTENT',
            'TEXT_MESSAGE_END',
            'CUSTOM',
            'RUN_FINISHED',
        ]);
        expect(events[0]).toMatchObject({ type: 'RUN_STARTED', threadId: THREAD, runId: 'run-1', timestamp: NOW });
        expect(events[1]).toMatchObject({ type: 'CUSTOM', name: 'diy.item', value: { type: 'chat', text: '在吗' } });
        expect(events[3]).toMatchObject({ type: 'TEXT_MESSAGE_CONTENT', delta: '你好' });
        // 文本 END 在 bot chat 条目之前（顺序不反）
        expect(events[4]).toMatchObject({ type: 'TEXT_MESSAGE_END' });
        expect(events[5]).toMatchObject({ type: 'CUSTOM', name: 'diy.item', value: { type: 'chat', text: '你好' } });
        expect(events.at(-1)).toMatchObject({
            type: 'RUN_FINISHED',
            threadId: THREAD,
            runId: 'run-1',
            outcome: { type: 'success' },
        });
    });

    it('坏输入在开流之前被 4xx 拒掉（JSON 错误，不是事件流）', async () => {
        const runtime = createAgentRuntime({ agents: { default: scriptedAdapter([]) } });
        const handler = createAguiHandler({ runtime });

        const cases: Array<{ body: unknown; status: number }> = [
            { body: '{not-json', status: 400 },
            { body: runInput({ threadId: '' }), status: 400 },
            { body: runInput({ messages: [{ id: 'm1', role: 'assistant', content: 'hi' }] }), status: 400 },
            { body: runInput({ runId: undefined }), status: 400 },
            { body: 'null', status: 400 },
        ];
        for (const item of cases) {
            const res = await post(handler, item.body);
            expect(res.status).toBe(item.status);
            expect(res.headers.get('content-type')).toContain('application/json');
            const payload = (await res.json()) as { error?: string };
            expect(typeof payload.error).toBe('string');
        }
    });

    it('路径 / 方法不对 → 404 / 405', async () => {
        const runtime = createAgentRuntime({ agents: { default: scriptedAdapter([]) } });
        const handler = createAguiHandler({ runtime });

        const notFound = await handler(new Request('http://test.local/other', { method: 'POST', body: '{}' }));
        expect(notFound.status).toBe(404);

        const wrongMethod = await handler(new Request('http://test.local/agui', { method: 'GET' }));
        expect(wrongMethod.status).toBe(405);
    });

    it('前置命令（state + forwardedProps.modelKey）：流里带 STATE_SNAPSHOT 与 CUSTOM diy.model.changed', async () => {
        const adapter = scriptedAdapter([{ type: 'text.delta', delta: 'ok' }]);
        const runtime = createAgentRuntime({ agents: { default: adapter } });
        const handler = createAguiHandler({ runtime });

        const res = await post(handler, runInput({ state: { city: 'NYC' }, forwardedProps: { modelKey: 'm2' } }));
        const events = await readSse(res);
        expect(events[0]?.type).toBe('RUN_STARTED');
        expect(events.some((event) => event.type === 'STATE_SNAPSHOT')).toBe(true);
        const modelChanged = events.find(
            (event): event is Extract<AguiEvent, { type: 'CUSTOM' }> =>
                event.type === 'CUSTOM' && event.name === 'diy.model.changed',
        );
        expect(modelChanged).toBeDefined();
        expect(events.at(-1)?.type).toBe('RUN_FINISHED');
    });

    it('adapter 失败（流已开）→ 流内 RUN_ERROR（先有 RUN_STARTED）', async () => {
        const adapter = scriptedAdapter([], { fail: '模型挂了' });
        const runtime = createAgentRuntime({ agents: { default: adapter } });
        const handler = createAguiHandler({ runtime });

        const res = await post(handler, runInput());
        expect(res.status).toBe(200);
        const events = await readSse(res);
        // user item + 落盘的 error 条目各一条 CUSTOM diy.item；run.failed 翻成 RUN_ERROR
        expect(events.map((event) => event.type)).toEqual(['RUN_STARTED', 'CUSTOM', 'CUSTOM', 'RUN_ERROR']);
        expect(events[2]).toMatchObject({ type: 'CUSTOM', name: 'diy.item', value: { type: 'error' } });
        expect(events.at(-1)).toMatchObject({ type: 'RUN_ERROR', message: '模型挂了' });
    });

    it('客户端断开（abort）→ 退订 → adapter 的 AbortSignal 收到 abort', async () => {
        const adapter = scriptedAdapter([{ type: 'text.delta', delta: '慢' }], { delayMs: 200 });
        const runtime = createAgentRuntime({ agents: { default: adapter } });
        const handler = createAguiHandler({ runtime });

        const ac = new AbortController();
        const res = await handler(
            new Request('http://test.local/agui', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(runInput()),
                signal: ac.signal,
            }),
        );
        expect(res.status).toBe(200);
        const reader = res.body!.getReader();
        // 读第一帧（RUN_STARTED，流一开就会发）→ 稍等一会（让 runtime 的 adapter 订阅上）→ 断开
        await reader.read();
        await new Promise((resolve) => setTimeout(resolve, 30));
        ac.abort();
        await reader.cancel().catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(adapter.aborted.some(Boolean)).toBe(true);
    });
});
