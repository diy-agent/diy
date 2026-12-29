// model-store.test.ts —— 存储行为：memory / file 线程 store + file / static 模型 store 工厂。

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { AgentEvent } from '@diy-agent/agent-protocol';
import {
    createAgentRuntime,
    createFileModelStore,
    createFileStore,
    createMemoryStore,
    createStaticModelStore,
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

describe('线程 store（memory / file，装配层传实例）', () => {
    it('memory store：runtime 不传 store 的缺省 = 内存（两个 runtime 各一份，不共享）', async () => {
        const runtime1 = createAgentRuntime({ agents: { default: echoAdapter() } });
        await collect(runtime1.command({ threadId: 't1', command: { type: 'user.message', text: '你好' } }));
        expect((await runtime1.snapshot('t1')).items.filter((item) => item.type === 'chat').map((item) => item.text)).toEqual(['你好', 'ok']);
        const runtime2 = createAgentRuntime({ agents: { default: echoAdapter() } });
        expect((await runtime2.snapshot('t1')).items).toEqual([]);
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

    it('runtime 传 file store 实例：两个 runtime 共享同一份持久化数据', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'agent-rt-'));
        dirs.push(dir);
        const runtime1 = createAgentRuntime({ agents: { default: echoAdapter() }, store: createFileStore({ dir }) });
        await collect(runtime1.command({ threadId: 't1', command: { type: 'user.message', text: '你好' } }));
        const runtime2 = createAgentRuntime({ agents: { default: echoAdapter() }, store: createFileStore({ dir }) });
        const snap = await runtime2.snapshot('t1');
        expect(snap.items.filter((item) => item.type === 'chat').map((item) => item.text)).toEqual(['你好', 'ok']);
    });

    it('memory store 工厂：能 append / 读回', async () => {
        const store = createMemoryStore();
        await store.append('t1', [{ id: 'u1', at: 1, type: 'chat', text: 'hi' }]);
        expect((await store.load('t1')).items.map((item) => item.text)).toEqual(['hi']);
    });
});

describe('模型 store 工厂（file / static）', () => {
    const OPTIONS = [{ modelKey: 'acc@p/m', provider: 'p', account: 'acc', model: 'm' }];

    it('createStaticModelStore：直接给目录', () => {
        expect(createStaticModelStore(OPTIONS).list()).toEqual(OPTIONS);
    });

    it('createFileModelStore：按传入 env 读 model/config.yaml（缺省空 env = 没有目录）', () => {
        const dir = mkdtempSync(join(tmpdir(), 'agent-model-store-'));
        dirs.push(dir);
        mkdirSync(join(dir, 'sources'), { recursive: true });
        writeFileSync(
            join(dir, 'config.yaml'),
            `stdProviders:
  acme:
    accounts:
      - type: apiKey
        name: main
        data:
          value: sk-TEST
    filter:
      include: [small-1]
`,
            'utf8',
        );
        writeFileSync(
            join(dir, 'sources', 'models.dev.json'),
            JSON.stringify({
                acme: {
                    id: 'acme',
                    name: 'Acme',
                    npm: '@ai-sdk/openai-compatible',
                    api: 'https://acme.example/v1',
                    models: { 'small-1': { name: 'Small 1' } },
                },
            }),
            'utf8',
        );
        const store = createFileModelStore({ env: { DIY_MODEL_CONFIG: join(dir, 'config.yaml') } });
        expect(store.list().map((option) => [option.modelKey, option.provider, option.account, option.model, option.label])).toEqual([
            ['main@acme/small-1', 'acme', 'main', 'small-1', 'Small 1'],
        ]);
        // 传空 env → 不读 process.env，没有数据根 = 空目录
        expect(createFileModelStore({ env: {} }).list()).toEqual([]);
    });

    it('runtime 传 modelStore: static → 快照 model.options 来自模型 store', async () => {
        const runtime = createAgentRuntime({
            agents: { default: echoAdapter() },
            modelStore: createStaticModelStore(OPTIONS),
        });
        const snap = await runtime.snapshot('t1');
        expect(snap.model).toEqual({ options: OPTIONS });
    });

    it('runtime 不传 modelStore / models → 没模型目录（snapshot.model 缺省）', async () => {
        const runtime = createAgentRuntime({ agents: { default: echoAdapter() } });
        const snap = await runtime.snapshot('t1');
        expect(snap.model).toBeUndefined();
    });
});
