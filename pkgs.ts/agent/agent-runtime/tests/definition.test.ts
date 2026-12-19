// definition.test.ts —— P1 契约类型落代码（批 21 / u70，RFC §3/§5/§6）。
//
// 钉四件事：
//   ① AgentDefinition 可注册进 runtime（与 AgentAdapter 混用、不破坏现有接入），
//      workspace / tools / note 按请求上下文 AgentRequestContext 现算；
//   ② AgentRequestContext 从 auth(req) → handler → runtime → adapter.run(input.context) 全程透传；
//   ③ runtime 路由对齐：agentId / threadId 以本次执行路由为准，不被 ctx 伪造覆盖；
//   ④ auth 抛错仍是 401；只验不收 context（void）时照旧工作。

import { describe, expect, it } from 'vitest';

import { decodeNdjson, type AgentEvent } from '@diy-agent/agent-protocol';
import {
    createAgentRuntime,
    createAgentService,
    createDefinitionAdapter,
    isAgentDefinition,
    type AgentAdapter,
    type AgentDefinition,
    type AgentRequestContext,
} from '@diy-agent/agent-runtime';

function echoAdapter(seen: Array<AgentRequestContext | undefined>): AgentAdapter {
    return {
        id: 'echo',
        author: { id: 'echo', name: '回显助手', role: 'bot' },
        run(input) {
            seen.push(input.context);
            return {
                subscribe(observer) {
                    observer.next?.({ type: 'text.delta', runId: input.runId, delta: 'ok' });
                    observer.complete?.();
                    return { unsubscribe: () => {} };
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

const DEF: AgentDefinition = {
    id: 'alpha',
    bot: { id: 'alpha-bot', name: '甲助手', color: '#123456', persona: '回答简短。', modelKey: '' },
};

describe('AgentDefinition / AgentRequestContext（P1 契约）', () => {
    it('isAgentDefinition 区分定义与 adapter；createDefinitionAdapter 映射 id / author', () => {
        const adapter = echoAdapter([]);
        expect(isAgentDefinition(adapter)).toBe(false);
        expect(isAgentDefinition(DEF)).toBe(true);
        const wrapped = createDefinitionAdapter(DEF);
        expect(wrapped.id).toBe('alpha');
        expect(wrapped.author).toEqual({ id: 'alpha-bot', name: '甲助手', color: '#123456', role: 'bot' });
    });

    it('definition 回调按请求上下文现算：workspace / tools / note 收到同一份 ctx', async () => {
        let workspaceCtx: AgentRequestContext | undefined;
        let toolsCtx: AgentRequestContext | undefined;
        let noteCtx: AgentRequestContext | undefined;
        let seenByNote: Promise<void>;
        let resolveNote: () => void;
        seenByNote = new Promise<void>((resolve) => {
            resolveNote = resolve;
        });
        const def: AgentDefinition = {
            ...DEF,
            workspace: (ctx) => {
                workspaceCtx = ctx;
                return { root: '/tmp/ws-alpha' };
            },
            tools: (ctx) => {
                toolsCtx = ctx;
                return {};
            },
            note: (ctx) => {
                noteCtx = ctx;
                resolveNote();
                return 'note-of-alpha';
            },
        };
        const runtime = createAgentRuntime({ agents: { alpha: def } });
        const subscription = runtime
            .command({
                threadId: 't1',
                agentId: 'alpha',
                command: { type: 'user.message', text: '在吗' },
                context: { userId: 'alice', agentId: 'alpha', threadId: 't1', permissions: ['read'] },
            })
            .subscribe({ next: () => {}, error: () => {}, complete: () => {} });
        await seenByNote;
        subscription.unsubscribe();

        expect(workspaceCtx).toMatchObject({ userId: 'alice', agentId: 'alpha', threadId: 't1' });
        expect(toolsCtx?.workspaceRoot).toBe('/tmp/ws-alpha');
        expect(noteCtx?.permissions).toEqual(['read']);
        expect(noteCtx?.workspaceRoot).toBe('/tmp/ws-alpha');
    });

    it('runtime 路由对齐：input.context 不能改写 agentId / threadId', async () => {
        let workspaceCtx: AgentRequestContext | undefined;
        let resolveWorkspace: () => void;
        const seenByWorkspace = new Promise<void>((resolve) => {
            resolveWorkspace = resolve;
        });
        const def: AgentDefinition = {
            ...DEF,
            workspace: (ctx) => {
                workspaceCtx = ctx;
                resolveWorkspace();
                return { root: '/tmp/ws' };
            },
        };
        const runtime = createAgentRuntime({ agents: { alpha: def } });
        const subscription = runtime
            .command({
                threadId: 'real-thread',
                agentId: 'alpha',
                command: { type: 'user.message', text: 'hi' },
                context: { userId: 'mallory', agentId: 'beta', threadId: 'other-thread' },
            })
            .subscribe({ next: () => {}, error: () => {}, complete: () => {} });
        await seenByWorkspace;
        subscription.unsubscribe();
        expect(workspaceCtx).toMatchObject({ userId: 'mallory', agentId: 'alpha', threadId: 'real-thread' });
    });

    it('author.color 空串与缺省都不带 color（与 createSafeAgent 同口径）', () => {
        const noColor = createDefinitionAdapter({
            ...DEF,
            bot: { ...DEF.bot, color: '' },
        });
        expect(noColor.author).toEqual({ id: 'alpha-bot', name: '甲助手', role: 'bot' });
        expect('color' in (noColor.author ?? {})).toBe(false);
        const omitted = createDefinitionAdapter({
            ...DEF,
            bot: { id: DEF.bot.id, name: DEF.bot.name, persona: DEF.bot.persona, modelKey: DEF.bot.modelKey },
        });
        expect('color' in (omitted.author ?? {})).toBe(false);
    });

    it('auth 产出 context → handler 透传到 adapter.run(input.context)（POST command NDJSON）', async () => {
        const seen: Array<AgentRequestContext | undefined> = [];
        const { handler } = createAgentService({
            agents: { default: echoAdapter(seen) },
            auth: () => ({ userId: 'bob', agentId: 'default', threadId: 't1' }),
        });
        const res = await handler(
            new Request('http://localhost/api/agent/command', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ threadId: 't1', command: { type: 'user.message', text: 'hi' } }),
            }),
        );
        expect(res.status).toBe(200);
        const lines = (await res.text()).split('\n').filter((line) => line.trim() !== '');
        const events = lines.map((line) => decodeNdjson(line)!);
        expect(events.some((event) => event.type === 'run.finished')).toBe(true);
        expect(seen[0]?.userId).toBe('bob');
    });

    it('auth 只做校验（返回 void）照旧；抛错 → 401', async () => {
        const seen: Array<AgentRequestContext | undefined> = [];
        const ok = createAgentService({
            agents: { default: echoAdapter(seen) },
            auth: () => {},
        });
        const res = await ok.handler(
            new Request('http://localhost/api/agent/command', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ threadId: 't1', command: { type: 'user.message', text: 'hi' } }),
            }),
        );
        expect(res.status).toBe(200);
        expect(seen[0]).toBeUndefined();

        const denied = createAgentService({
            agents: { default: echoAdapter(seen) },
            auth: () => {
                throw new Error('无凭证');
            },
        });
        const bad = await denied.handler(
            new Request('http://localhost/api/agent/snapshot?threadId=t1', { method: 'GET' }),
        );
        expect(bad.status).toBe(401);
    });

    it('agent 注册表可混用定义与 adapter；未注册报错不变', async () => {
        const seen: Array<AgentRequestContext | undefined> = [];
        const runtime = createAgentRuntime({
            agents: { default: echoAdapter(seen), alpha: DEF },
        });
        const events = await collect(
            runtime.command({ threadId: 't1', command: { type: 'user.message', text: '在吗' } }),
        );
        expect(events.some((event) => event.type === 'run.finished')).toBe(true);
        expect(seen).toHaveLength(1);
        await expect(
            collect(runtime.command({ threadId: 't2', agentId: 'nope', command: { type: 'user.message', text: 'x' } })),
        ).rejects.toThrow(/没有注册的 agent：nope/);
    });
});
