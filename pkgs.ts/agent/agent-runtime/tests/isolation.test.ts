// isolation.test.ts —— 隔离验证（P0）：2 Agent × 2 用户 × 4 Thread，memory 与 file 两种 store。
//
// 这组测试钉的是「多 agent / 多用户 / 多线程共用一条 runtime 时状态不会串」：
//  ① 时间线（items / seq）按 threadId 隔离：2 个 agent、2 个用户、4 条线程互不可见
//  ② 线程状态（state.patch / model.set）按线程隔离
//  ③ 并发 run 互不打断；run.cancel 只停该线程
//  ④ 结构化上下文按线程隔离：runtime 的 context(threadId) 钩子 + safe-agent 的 contextSession(threadId) 工厂
//  ⑤ file store 重启后仍按 threadId 隔离（同目录重建 runtime 读回各自线程）
//
// 注：当前协议里「用户」没有服务端身份（threadId 就是会话地址，human 作者固定 human:me）——
// 这里的 2 个用户 = 各自独立的 threadId 命名空间；真正的 userId 请求上下文与权限归 P1 RFC。

import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { LanguageModelV3StreamPart, LanguageModelV3StreamResult, LanguageModelV3Usage } from '@ai-sdk/provider';
import type { Bot } from '@diy-agent/agent';
import { MockLanguageModelV3 } from 'ai/test';
import { afterEach, describe, expect, it } from 'vitest';

import type { AgentCommand, AgentEvent } from '@diy-agent/agent-protocol';
import {
    createAgentContext,
    createAgentRuntime,
    createFileStore,
    createMemoryStore,
    createSafeAgent,
    type AgentAdapter,
    type AgentStore,
} from '@diy-agent/agent-runtime';
import { builtinModelPricing } from '@diy-agent/llm-provider/cost';
import { builtinProviderStrategies } from '@diy-agent/llm-provider/strategies';

/** 2 个用户的 4 条线程：每用户各一条走 alpha、一条走 beta（2 Agent × 2 用户 × 4 Thread） */
const THREADS = [
    { threadId: 'alice/t1', userId: 'alice', agentId: 'alpha', botName: '甲助手' },
    { threadId: 'alice/t2', userId: 'alice', agentId: 'beta', botName: '乙助手' },
    { threadId: 'bob/t1', userId: 'bob', agentId: 'alpha', botName: '甲助手' },
    { threadId: 'bob/t2', userId: 'bob', agentId: 'beta', botName: '乙助手' },
] as const;

const AGENT_NAMES: Record<string, string> = { alpha: '甲助手', beta: '乙助手' };

/** 回显当前线程文本的 adapter；可延迟（并发/取消用），记录收到 abort / 已起跑的线程 */
function echoAdapter(id: string, delayMs = 0): AgentAdapter & { aborted: string[]; started: string[] } {
    const aborted: string[] = [];
    const started: string[] = [];
    return {
        id,
        author: { id, name: AGENT_NAMES[id] ?? id, role: 'bot' },
        aborted,
        started,
        run(input) {
            return {
                subscribe(observer) {
                    started.push(input.threadId);
                    const finish = (): void => {
                        observer.complete?.();
                    };
                    const timer = setTimeout(() => {
                        if (input.signal.aborted) {
                            finish();
                            return;
                        }
                        const text =
                            input.command.type === 'user.message' ? `${input.threadId} ← ${input.command.text}` : '';
                        observer.next?.({ type: 'text.delta', runId: input.runId, delta: text });
                        finish();
                    }, delayMs);
                    const onAbort = (): void => {
                        aborted.push(input.threadId);
                        clearTimeout(timer);
                        finish();
                    };
                    if (input.signal.aborted) onAbort();
                    else input.signal.addEventListener('abort', onAbort, { once: true });
                    return {
                        unsubscribe() {
                            clearTimeout(timer);
                            input.signal.removeEventListener('abort', onAbort);
                        },
                    };
                },
            };
        },
    };
}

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

function send(runtime: ReturnType<typeof createAgentRuntime>, threadId: string, agentId: string, text: string) {
    const command: AgentCommand = { type: 'user.message', text };
    return collect(runtime.command({ threadId, agentId, command }));
}

/** 等条件成立（轮询 2ms，不以固定 sleep 卡点；超时给明确错误） */
function waitFor(condition: () => boolean, what = '条件'): Promise<void> {
    return new Promise((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const check = (): void => {
            if (condition()) {
                resolve();
                return;
            }
            if (Date.now() > deadline) {
                reject(new Error(`等待超时：${what}`));
                return;
            }
            setTimeout(check, 2);
        };
        check();
    });
}

const tmpDirs: string[] = [];
function makeTmpDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'agent-iso-'));
    tmpDirs.push(dir);
    return dir;
}
afterEach(() => {
    for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe.each(['memory', 'file'] as const)('隔离：%s store（2 Agent × 2 用户 × 4 Thread）', (kind) => {
    const storeOf = (dir: string) =>
        kind === 'memory' ? createMemoryStore() : createFileStore({ dir });

    it('时间线 / seq 按线程隔离：各线程只见自己的消息，bot 身份按 agent 区分', async () => {
        const dir = makeTmpDir();
        const runtime = createAgentRuntime({
            agents: { alpha: echoAdapter('alpha'), beta: echoAdapter('beta') },
            store: storeOf(dir),
        });

        for (const thread of THREADS) {
            await send(runtime, thread.threadId, thread.agentId, `来自 ${thread.threadId}`);
        }

        for (const thread of THREADS) {
            const snap = await runtime.snapshot(thread.threadId);
            expect(snap.threadId).toBe(thread.threadId);
            expect(snap.items).toHaveLength(2);
            expect(snap.items.map((item) => item.seq)).toEqual([1, 2]);
            expect(snap.items[0]!.text).toBe(`来自 ${thread.threadId}`);
            expect(snap.items[0]!.author?.role).toBe('human');
            expect(snap.items[1]!.text).toBe(`${thread.threadId} ← 来自 ${thread.threadId}`);
            expect(snap.items[1]!.author?.name).toBe(thread.botName);
            // 别的线程 / 用户 / agent 的文本不能出现在这条线程里
            for (const other of THREADS) {
                if (other.threadId === thread.threadId) continue;
                expect(JSON.stringify(snap.items)).not.toContain(other.threadId);
            }
        }

        if (kind === 'file') {
            // 每条线程一个文件，名字互不冲突（alice/t1 与 bob/t1 不能撞）
            expect(readdirSync(dir).filter((name) => name.endsWith('.json')).length).toBe(THREADS.length);
        }
    });

    it('state.patch / model.set 按线程隔离', async () => {
        const dir = makeTmpDir();
        const runtime = createAgentRuntime({
            agents: { alpha: echoAdapter('alpha'), beta: echoAdapter('beta') },
            store: storeOf(dir),
            models: [{ modelKey: 'catalog/model', provider: 'catalog', model: 'model' }],
        });

        for (const thread of THREADS) {
            await collect(
                runtime.command({
                    threadId: thread.threadId,
                    command: { type: 'state.patch', patch: { owner: thread.threadId } },
                }),
            );
        }
        for (const thread of THREADS) {
            expect((await runtime.snapshot(thread.threadId)).state).toEqual({ owner: thread.threadId });
        }

        await collect(
            runtime.command({
                threadId: 'alice/t1',
                command: { type: 'model.set', modelKey: 'catalog/model', reasoningEffort: 'high' },
            }),
        );
        expect((await runtime.snapshot('alice/t1')).model?.modelKey).toBe('catalog/model');
        expect((await runtime.snapshot('alice/t1')).model?.reasoningEffort).toBe('high');
        for (const other of THREADS.filter((thread) => thread.threadId !== 'alice/t1')) {
            const snap = await runtime.snapshot(other.threadId);
            expect(snap.model?.modelKey).toBeUndefined();
            expect(snap.model?.reasoningEffort).toBeUndefined();
        }
    });

    it('并发 run 互不打断；run.cancel 只停该线程', async () => {
        const dir = makeTmpDir();
        const alpha = echoAdapter('alpha', 200);
        const beta = echoAdapter('beta', 200);
        const runtime = createAgentRuntime({ agents: { alpha, beta }, store: storeOf(dir) });

        const all = Promise.all(
            THREADS.map((thread) => send(runtime, thread.threadId, thread.agentId, `并发 ${thread.threadId}`)),
        );
        await waitFor(() => alpha.started.length === 2 && beta.started.length === 2, '4 条线程起跑');
        await collect(
            runtime.command({ threadId: 'alice/t1', command: { type: 'run.cancel' } }),
        );
        await all;

        expect(alpha.aborted).toEqual(['alice/t1']);
        expect(beta.aborted).toEqual([]);

        const cancelled = await runtime.snapshot('alice/t1');
        expect(cancelled.items.map((item) => item.author?.role)).toEqual(['human']);
        for (const other of THREADS.filter((thread) => thread.threadId !== 'alice/t1')) {
            const snap = await runtime.snapshot(other.threadId);
            expect(snap.items.map((item) => item.author?.role)).toEqual(['human', 'bot']);
            expect(snap.items[1]!.text).toContain(other.threadId);
        }
    });

    it('同一线程单写者：已有正在跑的轮再发 user.message → 拒绝；结束后可再发', async () => {
        const dir = makeTmpDir();
        const alpha = echoAdapter('alpha', 200);
        const runtime = createAgentRuntime({
            agents: { alpha, beta: echoAdapter('beta') },
            store: storeOf(dir),
        });

        const first = send(runtime, 'alice/t1', 'alpha', '第一条');
        await waitFor(() => alpha.started.length === 1, '第一轮起跑');
        await expect(send(runtime, 'alice/t1', 'alpha', '第二条')).rejects.toThrow(/已有正在跑的轮/);
        await first;
        expect((await runtime.snapshot('alice/t1')).items.map((item) => item.text)).toEqual([
            '第一条',
            'alice/t1 ← 第一条',
        ]);

        await send(runtime, 'alice/t1', 'alpha', '第三条');
        expect((await runtime.snapshot('alice/t1')).items).toHaveLength(4);
    });

    it('单写者闸门覆盖收尾写入：收尾 append 期间第二条仍被拒绝', async () => {
        const dir = makeTmpDir();
        const base = storeOf(dir);
        let releaseAppend: () => void = () => {};
        const appendGate = new Promise<void>((resolve) => {
            releaseAppend = resolve;
        });
        let appendCalls = 0;
        const gatedStore: AgentStore = {
            load: (threadId) => base.load(threadId),
            append: async (threadId, items) => {
                appendCalls += 1;
                if (appendCalls === 2) await appendGate; // 第 2 次 = 收尾的 bot 条目
                await base.append(threadId, items);
            },
            ...(base.saveState === undefined ? {} : { saveState: base.saveState }),
            ...(base.replace === undefined ? {} : { replace: base.replace }),
            ...(base.delete === undefined ? {} : { delete: base.delete }),
        };
        const runtime = createAgentRuntime({
            agents: { alpha: echoAdapter('alpha') },
            store: gatedStore,
        });

        const first = send(runtime, 'alice/t1', 'alpha', '第一条');
        await waitFor(() => appendCalls >= 2, '进入收尾 append');
        await expect(send(runtime, 'alice/t1', 'alpha', '第二条')).rejects.toThrow(/已有正在跑的轮/);
        releaseAppend();
        await first;
        expect((await runtime.snapshot('alice/t1')).items.map((item) => item.text)).toEqual([
            '第一条',
            'alice/t1 ← 第一条',
        ]);
    });

    it('旧订阅 late-unsubscribe 不会误杀同线程新一轮', async () => {
        const dir = makeTmpDir();
        const runtime = createAgentRuntime({
            agents: { alpha: echoAdapter('alpha', 120) },
            store: storeOf(dir),
        });

        let firstDone: () => void = () => {};
        const firstDoneP = new Promise<void>((resolve) => {
            firstDone = resolve;
        });
        const sub1 = runtime
            .command({ threadId: 'alice/t1', agentId: 'alpha', command: { type: 'user.message', text: '第一轮' } })
            .subscribe({ complete: () => firstDone() });
        await firstDoneP;

        let secondStarted: () => void = () => {};
        const secondStartedP = new Promise<void>((resolve) => {
            secondStarted = resolve;
        });
        const secondP = new Promise<AgentEvent[]>((resolve, reject) => {
            const events: AgentEvent[] = [];
            runtime
                .command({ threadId: 'alice/t1', agentId: 'alpha', command: { type: 'user.message', text: '第二轮' } })
                .subscribe({
                    next: (event) => {
                        events.push(event);
                        if (event.type === 'run.started') secondStarted();
                    },
                    error: (error: unknown) => reject(error instanceof Error ? error : new Error(String(error))),
                    complete: () => resolve(events),
                });
        });
        await secondStartedP;
        sub1.unsubscribe(); // late：第一轮已结束，此时 active 里是第二轮
        const events2 = await secondP;
        expect(events2.some((event) => event.type === 'run.finished' && event.reason === 'done')).toBe(true);
        expect((await runtime.snapshot('alice/t1')).items).toHaveLength(4);
    });

    it('结构化上下文按线程隔离：context(threadId) 钩子（snapshot + context.changed）', async () => {
        const dir = makeTmpDir();
        const runtime = createAgentRuntime({
            agents: { alpha: echoAdapter('alpha'), beta: echoAdapter('beta') },
            store: storeOf(dir),
            context: (threadId) => ({ vars: { thread: threadId, cwd: { path: `/w/${threadId}` } } }),
        });

        for (const thread of THREADS) {
            expect((await runtime.snapshot(thread.threadId)).context?.vars?.['thread']).toBe(thread.threadId);
            const events = await send(runtime, thread.threadId, thread.agentId, 'hi');
            const changed = events.find((event) => event.type === 'context.changed');
            expect(changed?.type === 'context.changed' && changed.context.vars?.['thread']).toBe(thread.threadId);
        }
    });

    if (kind === 'file') {
        it('file store 重启后仍按 threadId 隔离（同目录重建 runtime 读回各自线程）', async () => {
            const dir = makeTmpDir();
            const runtime1 = createAgentRuntime({
                agents: { alpha: echoAdapter('alpha'), beta: echoAdapter('beta') },
                store: createFileStore({ dir }),
            });
            for (const thread of THREADS) {
                await send(runtime1, thread.threadId, thread.agentId, `持久化 ${thread.threadId}`);
            }

            const runtime2 = createAgentRuntime({
                agents: { alpha: echoAdapter('alpha'), beta: echoAdapter('beta') },
                store: createFileStore({ dir }),
            });
            for (const thread of THREADS) {
                const snap = await runtime2.snapshot(thread.threadId);
                expect(snap.items).toHaveLength(2);
                expect(snap.items[0]!.text).toBe(`持久化 ${thread.threadId}`);
                expect(snap.items[1]!.text).toBe(`${thread.threadId} ← 持久化 ${thread.threadId}`);
                for (const other of THREADS) {
                    if (other.threadId === thread.threadId) continue;
                    expect(JSON.stringify(snap.items)).not.toContain(other.threadId);
                }
            }
        });
    }
});

describe('safe-agent：contextSession 工厂按 threadId 取（线程级隔离）', () => {
    const usage: LanguageModelV3Usage = {
        inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 5, text: 5, reasoning: 0 },
    };
    function textReply(text: string): LanguageModelV3StreamResult {
        const parts: LanguageModelV3StreamPart[] = [
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 't' },
            { type: 'text-delta', id: 't', delta: text },
            { type: 'text-end', id: 't' },
            { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage },
        ];
        return {
            stream: new ReadableStream<LanguageModelV3StreamPart>({
                start(controller) {
                    for (const part of parts) controller.enqueue(part);
                    controller.close();
                },
            }),
        };
    }
    const BOT: Bot = { id: 'demo-bot', name: '演示助手', color: '#123456', persona: '回答短。', modelKey: '' };

    it('两条线程各自的 system 信封带自己的 cwd（不是全局共享的一份）', async () => {
        const model = new MockLanguageModelV3({
            provider: 'stub',
            modelId: 'm',
            doStream: () => Promise.resolve(textReply('ok')),
        });
        const sessions = new Map<string, ReturnType<typeof createAgentContext>>();
        const runtime = createAgentRuntime({
            agents: {
                default: createSafeAgent({
                    pricing: builtinModelPricing(),
                    providerStrategies: builtinProviderStrategies(),
                    bot: BOT,
                    model,
                    contextSession: (threadId) => {
                        let session = sessions.get(threadId);
                        if (session === undefined) {
                            session = createAgentContext({
                                sections: [{ key: 'cwd', value: () => ({ path: `/w/${threadId}` }) }],
                            });
                            sessions.set(threadId, session);
                        }
                        return session;
                    },
                }),
            },
        });

        await send(runtime, 'alice/t1', 'default', '你好');
        await send(runtime, 'bob/t1', 'default', '你好');

        expect(sessions.size).toBe(2);
        const systems = model.doStreamCalls.map((call) => {
            const prompt = call.prompt as Array<{ role: string; content: unknown }>;
            const system = prompt.find((message) => message.role === 'system');
            return typeof system?.content === 'string' ? system.content : JSON.stringify(system?.content);
        });
        expect(systems[0]).toContain('/w/alice/t1');
        expect(systems[0]).not.toContain('/w/bob/t1');
        expect(systems[1]).toContain('/w/bob/t1');
        expect(systems[1]).not.toContain('/w/alice/t1');
    });

    it('contextSession 工厂返回 undefined（未登记线程）→ 回退 identityContextOf(bot)', async () => {
        const model = new MockLanguageModelV3({
            provider: 'stub',
            modelId: 'm',
            doStream: () => Promise.resolve(textReply('ok')),
        });
        const runtime = createAgentRuntime({
            agents: {
                default: createSafeAgent({
                    pricing: builtinModelPricing(),
                    providerStrategies: builtinProviderStrategies(),
                    bot: BOT,
                    model,
                    contextSession: () => undefined,
                }),
            },
        });

        await send(runtime, 'unknown/thread', 'default', '你好');
        const prompt = model.doStreamCalls[0]!.prompt as Array<{ role: string; content: unknown }>;
        const system = prompt.find((message) => message.role === 'system');
        const systemText = typeof system?.content === 'string' ? system.content : JSON.stringify(system?.content);
        expect(systemText).toContain('演示助手');
        expect(systemText).toContain('回答短。');
    });
});
