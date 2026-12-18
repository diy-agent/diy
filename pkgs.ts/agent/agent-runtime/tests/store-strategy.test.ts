// store-strategy.test.ts —— 存储策略：memory / file 线程 store + file / static 模型 store + 自定义注册。

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { AgentEvent } from '@diy-agent/agent-protocol';
import {
    agentModelStoreStrategyKinds,
    agentStoreStrategyKinds,
    createAgentModelStore,
    createAgentRuntime,
    createAgentStore,
    createFileStore,
    registerAgentModelStoreStrategy,
    registerAgentStoreStrategy,
    type AgentAdapter,
} from '@diy-agent/agent-runtime';

const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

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

function echoAdapter(): AgentAdapter {
    return {
        id: 'a',
        run(input) {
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

describe('线程 store 策略（memory / file / 自定义）', () => {
    it('createAgentStore：内置 memory/file；未知策略报错并列出可用', () => {
        expect(agentStoreStrategyKinds()).toEqual(expect.arrayContaining(['memory', 'file']));
        expect(createAgentStore({ kind: 'memory' })).toBeDefined();
        expect(() => createAgentStore({ kind: 'nope' })).toThrow(/未知的 store 策略.*memory/);
    });

    it('file store：append/load/saveState/replace/delete 持久化到 JSON 文件', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'agent-store-'));
        dirs.push(dir);
        const store = createFileStore({ dir });
        await store.append('t1', [{ id: 'u1', at: 1, type: 'chat', text: 'hi' }]);
        await store.saveState?.('t1', { city: 'NYC' });
        let snap = await store.load('t1');
        expect(snap.seq).toBe(1);
        expect(snap.items[0]?.seq).toBe(1);
        expect(snap.state).toEqual({ city: 'NYC' });
        // 换一个实例（模拟重启）仍然读得到
        const again = createFileStore({ dir });
        snap = await again.load('t1');
        expect(snap.items[0]?.text).toBe('hi');
        await again.replace?.('t1', [{ id: 'u2', seq: 5, at: 2, type: 'chat', text: 'kept' }]);
        snap = await again.load('t1');
        expect(snap.seq).toBe(5);
        expect(snap.items.map((item) => item.id)).toEqual(['u2']);
        expect(snap.state).toEqual({ city: 'NYC' });
        expect(readFileSync(join(dir, 't1.json'), 'utf8')).toContain('kept');
        await again.delete?.('t1');
        expect((await again.load('t1')).items).toEqual([]);
    });

    it('runtime 用 storeConfig: file：两个 runtime 实例共享同一份持久化数据', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'agent-rt-'));
        dirs.push(dir);
        const config = { kind: 'file', options: { dir } } as const;
        const runtime1 = createAgentRuntime({ agents: { default: echoAdapter() }, storeConfig: config });
        await collect(runtime1.command({ threadId: 't1', command: { type: 'user.message', text: '你好' } }));
        const runtime2 = createAgentRuntime({ agents: { default: echoAdapter() }, storeConfig: config });
        const snap = await runtime2.snapshot('t1');
        expect(snap.items.filter((item) => item.type === 'chat').map((item) => item.text)).toEqual(['你好', 'ok']);
    });

    it('registerAgentStoreStrategy：自定义策略可注册 / 注销', () => {
        const unregister = registerAgentStoreStrategy({
            kind: 'custom-mem',
            create: () => createAgentStore({ kind: 'memory' }),
        });
        expect(agentStoreStrategyKinds()).toContain('custom-mem');
        expect(createAgentStore({ kind: 'custom-mem' })).toBeDefined();
        unregister();
        expect(agentStoreStrategyKinds()).not.toContain('custom-mem');
    });
});

describe('模型 store 策略（file / static / 自定义）', () => {
    const OPTIONS = [{ modelKey: 'acc@p/m', provider: 'p', account: 'acc', model: 'm' }];

    it('createAgentModelStore：static 直接给目录；未知策略报错', () => {
        expect(agentModelStoreStrategyKinds()).toEqual(expect.arrayContaining(['file', 'static']));
        expect(createAgentModelStore({ kind: 'static', options: { options: OPTIONS } }).list()).toEqual(OPTIONS);
        expect(() => createAgentModelStore({ kind: 'nope' })).toThrow(/未知的模型 store 策略/);
    });

    it('runtime 用 modelStoreConfig: static → 快照 model.options 来自模型 store', async () => {
        const runtime = createAgentRuntime({
            agents: { default: echoAdapter() },
            modelStoreConfig: { kind: 'static', options: { options: OPTIONS } },
        });
        const snap = await runtime.snapshot('t1');
        expect(snap.model).toEqual({ options: OPTIONS });
    });

    it('registerAgentModelStoreStrategy：自定义模型 store 可注册 / 注销', () => {
        const unregister = registerAgentModelStoreStrategy({
            kind: 'custom-model',
            create: () => ({ list: () => OPTIONS }),
        });
        expect(createAgentModelStore({ kind: 'custom-model' }).list()).toEqual(OPTIONS);
        unregister();
        expect(agentModelStoreStrategyKinds()).not.toContain('custom-model');
    });
});
