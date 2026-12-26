// service.test.ts —— 子 agent 基础模块：树身份 / 生命周期 / 消息 / 结算等待 / 事件（纯内存 adapter，无宿主）。

import { getEventListeners } from 'node:events';
import { describe, expect, it } from 'vitest';

import {
    isTerminalState,
    SubagentError,
    type SubagentAdapter,
    type SubagentEvent,
    type SubagentMessage,
    type SubagentRecord,
    type SubagentStartRequest,
} from '@diy-agent/subagent-contracts';
import { createSubagentService, type SubagentServiceDeps } from '@diy-agent/subagent';

interface SpawnCall {
    parent: SubagentRecord;
    request: SubagentStartRequest;
}

interface Recorder {
    deps: Omit<SubagentServiceDeps, 'adapter'> & { adapter: SubagentAdapter };
    spawns: SpawnCall[];
    delivered: Array<{ message: SubagentMessage; first: boolean }>;
    stopped: Array<{ id: string; reason?: string }>;
}

/** 纯内存 adapter：每次 spawn 造一个新 id（可按 idPrefix 指定），可选让首条投递失败 */
function makeAdapter(options?: { idPrefix?: string; failDeliver?: (first: boolean) => Error | undefined }): Recorder {
    const spawns: SpawnCall[] = [];
    const delivered: Array<{ message: SubagentMessage; first: boolean }> = [];
    const stopped: Array<{ id: string; reason?: string }> = [];
    let seq = 0;
    const adapter: SubagentAdapter = {
        spawn: async (input) => {
            spawns.push(input);
            seq += 1;
            return { id: `${options?.idPrefix ?? 'child'}-${String(seq)}` };
        },
        deliver: async (input) => {
            const failure = options?.failDeliver?.(input.first);
            if (failure !== undefined) throw failure;
            delivered.push(input);
        },
        stop: async (input) => {
            stopped.push(input);
        },
    };
    return { deps: { adapter }, spawns, delivered, stopped };
}

function setup(extra?: Partial<Omit<SubagentServiceDeps, 'adapter'>>, adapterOptions?: Parameters<typeof makeAdapter>[0]) {
    const recorder = makeAdapter(adapterOptions);
    const service = createSubagentService({ ...recorder.deps, ...extra });
    service.registerRoot({ id: 'root', name: '根' });
    const events: SubagentEvent[] = [];
    service.on((event) => events.push(event));
    return { service, events, ...recorder };
}

async function errorOf(promise: Promise<unknown>): Promise<SubagentError> {
    const error = await promise.then(
        () => undefined,
        (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(SubagentError);
    return error as SubagentError;
}

describe('isTerminalState', () => {
    it('settled / failed / stopped 是终态，其余不是', () => {
        expect(isTerminalState('settled')).toBe(true);
        expect(isTerminalState('failed')).toBe(true);
        expect(isTerminalState('stopped')).toBe(true);
        expect(isTerminalState('starting')).toBe(false);
        expect(isTerminalState('running')).toBe(false);
        expect(isTerminalState('idle')).toBe(false);
    });
});

describe('registerRoot', () => {
    it('树根幂等（同一个 id 重复调用返回同一记录）', () => {
        const { service } = setup();
        const first = service.registerRoot({ id: 'root', name: '换个名字' });
        expect(first.state).toBe('running');
        expect(first.parentId).toBeNull();
        expect(first.rootId).toBe('root');
        expect(first.depth).toBe(0);
        expect(first.name).toBe('根');
        expect(service.registerRoot({ id: 'root' })).toBe(first);
        expect(service.list()).toHaveLength(1);
    });

    it('树根记录带 meta 透传与 createdAt / updatedAt（首次注册时定下）', () => {
        let tick = 0;
        const service = createSubagentService({ ...makeAdapter().deps, now: () => (tick += 1) });
        const root = service.registerRoot({ id: 'root', meta: { tag: 'upper' } });
        expect(root.meta).toEqual({ tag: 'upper' });
        expect(root.createdAt).toBe(root.updatedAt);
        expect(root.createdAt).toBe(1);
        // 幂等：已有记录原样返回（后来的 meta 不覆盖）
        expect(service.registerRoot({ id: 'root', meta: { tag: 'later' } }).meta).toEqual({ tag: 'upper' });
    });
});

describe('start', () => {
    it('建子：树位置 / 首条消息 first=true / 事件 created → started', async () => {
        let tick = 0;
        const { service, events, spawns, delivered } = setup({ now: () => (tick += 10) });
        const result = await service.start({
            parentId: 'root',
            prompt: '子任务说明',
            label: '做一件事',
            name: '小帮手',
            meta: { flag: 1 },
        });

        expect(result.childId).toBe('child-1');
        expect(result.name).toBe('小帮手');
        expect(result.messageId).toBe('msg-1');

        const child = service.get('child-1');
        expect(child).toMatchObject({
            id: 'child-1',
            name: '小帮手',
            parentId: 'root',
            rootId: 'root',
            depth: 1,
            label: '做一件事',
            state: 'running',
            meta: { flag: 1 },
        });
        expect(spawns).toHaveLength(1);
        expect(spawns[0]?.parent.id).toBe('root');
        expect(delivered).toHaveLength(1);
        expect(delivered[0]?.first).toBe(true);
        expect(delivered[0]?.message).toMatchObject({
            id: 'msg-1',
            fromId: 'root',
            toId: 'child-1',
            text: '子任务说明',
        });
        expect(events.map((e) => e.kind)).toEqual(['created', 'started']);
        expect(events[0]?.id).toBe('child-1');
        expect(events[0]?.rootId).toBe('root');
        expect(events[0]?.parentId).toBe('root');
        expect(events[1]?.message?.id).toBe('msg-1');
    });

    it('adapter 没给名字时退回请求里的 name；都没有就没有 name 键', async () => {
        const { service } = setup();
        const withName = await service.start({ parentId: 'root', prompt: 'p', name: '请求里的名字' });
        expect(withName.name).toBe('请求里的名字');
        expect(service.get(withName.childId)?.name).toBe('请求里的名字');

        const withoutName = await service.start({ parentId: 'root', prompt: 'p' });
        expect('name' in withoutName).toBe(false);
        expect('name' in (service.get(withoutName.childId) ?? {})).toBe(false);
    });

    it('父不存在 → parent-not-found', async () => {
        const { service, spawns } = setup();
        const error = await errorOf(service.start({ parentId: 'nope', prompt: 'p' }));
        expect(error.code).toBe('parent-not-found');
        expect(spawns).toEqual([]);
    });

    it('树深超上限 → depth-limit（默认只许一层，禁止孙）', async () => {
        const { service } = setup();
        await service.start({ parentId: 'root', prompt: 'p' });
        const error = await errorOf(service.start({ parentId: 'child-1', prompt: '孙' }));
        expect(error.code).toBe('depth-limit');

        const deep = setup({ maxDepth: 2 });
        await deep.service.start({ parentId: 'root', prompt: 'p' });
        const grand = await deep.service.start({ parentId: 'child-1', prompt: '孙' });
        expect(deep.service.get(grand.childId)).toMatchObject({ depth: 2, rootId: 'root', parentId: 'child-1' });
    });

    it('policy.allowStart 拒 → policy-denied，且不调 adapter', async () => {
        const { service, spawns, delivered } = setup({
            policy: { allowStart: () => ({ allow: false, reason: '这棵树满了' }) },
        });
        const error = await errorOf(service.start({ parentId: 'root', prompt: 'p' }));
        expect(error.code).toBe('policy-denied');
        expect(error.message).toBe('这棵树满了');
        expect(spawns).toEqual([]);
        expect(delivered).toEqual([]);
    });

    it('policy.allowStart 允许时正常建子', async () => {
        const { service } = setup({ policy: { allowStart: async () => ({ allow: true }) } });
        const result = await service.start({ parentId: 'root', prompt: 'p' });
        expect(service.get(result.childId)?.state).toBe('running');
    });

    it('adapter 返回已存在的 id → duplicate-id', async () => {
        const adapter: SubagentAdapter = {
            spawn: async () => ({ id: 'root' }),
            deliver: async () => undefined,
        };
        const service = createSubagentService({ adapter });
        service.registerRoot({ id: 'root' });
        const error = await errorOf(service.start({ parentId: 'root', prompt: 'p' }));
        expect(error.code).toBe('duplicate-id');
    });

    it('首条消息投递失败 → 子置 failed、发 failed 事件、抛 adapter-failed，不残留 running', async () => {
        const recorder = makeAdapter({
            failDeliver: (first) => (first ? new Error('通道断了') : undefined),
        });
        const service = createSubagentService({ ...recorder.deps, now: () => 5 });
        service.registerRoot({ id: 'root' });
        const events: SubagentEvent[] = [];
        service.on((e) => events.push(e));

        const error = await errorOf(service.start({ parentId: 'root', prompt: 'p' }));
        expect(error.code).toBe('adapter-failed');
        expect(error.message).toBe('首条消息投递失败：通道断了');
        expect(service.get('child-1')?.state).toBe('failed');
        expect(events.map((e) => e.kind)).toEqual(['created', 'failed']);
        expect(events[1]?.reason).toContain('通道断了');
        expect(service.messages()).toEqual([]);
    });
});

describe('send', () => {
    it('按 id 发给同树的父：first=false、进流水、发 message 事件', async () => {
        const { service, events, delivered } = setup();
        const child = await service.start({ parentId: 'root', prompt: 'go' });
        events.length = 0;

        const sent = await service.send({ fromId: child.childId, to: 'root', text: '回报', replyTo: 'msg-1' });
        expect(sent.toId).toBe('root');
        expect(sent.messageId).toBe('msg-2');
        expect(delivered[1]).toEqual({
            message: expect.objectContaining({
                id: 'msg-2',
                fromId: child.childId,
                toId: 'root',
                text: '回报',
                replyTo: 'msg-1',
            }),
            first: false,
        });
        expect(events.map((e) => e.kind)).toEqual(['message']);
        expect(events[0]?.id).toBe('root');
        expect(events[0]?.message?.id).toBe('msg-2');
        expect(service.messages()).toHaveLength(2);
        expect(service.messages({ toId: 'root' }).map((m) => m.text)).toEqual(['回报']);
    });

    it('别名（parent）经 resolver 解析成真实 id', async () => {
        const { service, delivered } = setup({
            resolver: {
                resolveTarget: ({ from, to }) => (to === 'parent' && from.parentId !== null ? from.parentId : undefined),
            },
        });
        const child = await service.start({ parentId: 'root', prompt: 'go' });
        const sent = await service.send({ fromId: child.childId, to: 'parent', text: '问一下' });
        expect(sent.toId).toBe('root');
        expect(delivered.at(-1)?.message.toId).toBe('root');
    });

    it('发送方不存在 → not-found；目标找不到 → target-not-found', async () => {
        const { service } = setup();
        const ghost = await errorOf(service.send({ fromId: 'nope', to: 'root', text: 'x' }));
        expect(ghost.code).toBe('not-found');

        const missing = await errorOf(service.send({ fromId: 'root', to: 'nope', text: 'x' }));
        expect(missing.code).toBe('target-not-found');
    });

    it('resolver 解析出的 id 不在记录里 → target-not-found', async () => {
        const { service } = setup({ resolver: { resolveTarget: () => 'phantom' } });
        const error = await errorOf(service.send({ fromId: 'root', to: '别名', text: 'x' }));
        expect(error.code).toBe('target-not-found');
    });

    it('跨树 → target-out-of-tree（不调 adapter）', async () => {
        const { service, delivered } = setup();
        service.registerRoot({ id: 'other' });
        const child = await service.start({ parentId: 'root', prompt: 'go' });
        const before = delivered.length;
        const error = await errorOf(service.send({ fromId: child.childId, to: 'other', text: 'x' }));
        expect(error.code).toBe('target-out-of-tree');
        expect(delivered).toHaveLength(before);
    });

    it('policy.allowSend 拒 → policy-denied，且不投递', async () => {
        const { service, delivered } = setup({
            policy: { allowSend: () => ({ allow: false, reason: '不允许往这边发' }) },
        });
        const child = await service.start({ parentId: 'root', prompt: 'go' });
        const before = delivered.length;
        const error = await errorOf(service.send({ fromId: child.childId, to: 'root', text: 'x' }));
        expect(error.code).toBe('policy-denied');
        expect(error.message).toBe('不允许往这边发');
        expect(delivered).toHaveLength(before);
    });

    it('adapter 投递失败 → adapter-failed，不发 message 事件', async () => {
        const recorder = makeAdapter({ failDeliver: (first) => (first ? undefined : new Error('断了')) });
        const service = createSubagentService(recorder.deps);
        service.registerRoot({ id: 'root' });
        const child = await service.start({ parentId: 'root', prompt: 'go' });
        const events: SubagentEvent[] = [];
        service.on((e) => events.push(e));
        const error = await errorOf(service.send({ fromId: child.childId, to: 'root', text: 'x' }));
        expect(error.code).toBe('adapter-failed');
        expect(error.message).toBe('消息投递失败：断了');
        expect(events).toEqual([]);
        expect(service.messages()).toHaveLength(1);
    });
});

describe('settle / stop', () => {
    it('settle completed → state settled，settled 事件带 outcome；重复结算幂等', async () => {
        const { service, events } = setup();
        const child = await service.start({ parentId: 'root', prompt: 'go' });
        events.length = 0;

        await service.settle({ id: child.childId, outcome: { status: 'completed', summary: '做完了', data: 42 } });
        expect(service.get(child.childId)?.state).toBe('settled');
        expect(events.map((e) => e.kind)).toEqual(['settled']);
        expect(events[0]?.outcome).toEqual({ status: 'completed', summary: '做完了', data: 42 });
        expect(events[0]?.reason).toBe('做完了');

        await service.settle({ id: child.childId, outcome: { status: 'failed' } });
        expect(service.get(child.childId)?.state).toBe('settled');
        expect(events).toHaveLength(1);
    });

    it('settle failed → state failed；settle aborted → state stopped', async () => {
        const { service, events } = setup();
        const a = await service.start({ parentId: 'root', prompt: 'a' });
        const b = await service.start({ parentId: 'root', prompt: 'b' });
        await service.settle({ id: a.childId, outcome: { status: 'failed' } });
        await service.settle({ id: b.childId, outcome: { status: 'aborted' } });
        expect(service.get(a.childId)?.state).toBe('failed');
        expect(service.get(b.childId)?.state).toBe('stopped');
        expect(events.filter((e) => e.kind === 'failed')).toHaveLength(1);
        expect(events.filter((e) => e.kind === 'stopped')).toHaveLength(1);
    });

    it('settle / stop 未知 id → not-found', async () => {
        const { service } = setup();
        expect((await errorOf(service.settle({ id: 'nope', outcome: { status: 'completed' } }))).code).toBe('not-found');
        expect((await errorOf(service.stop('nope'))).code).toBe('not-found');
    });

    it('stop 调 adapter.stop（带 reason）、置 stopped、发 stopped 事件；已终态幂等', async () => {
        const { service, events, stopped } = setup();
        const child = await service.start({ parentId: 'root', prompt: 'go' });
        events.length = 0;

        await service.stop(child.childId, '不需要了');
        expect(stopped).toEqual([{ id: child.childId, reason: '不需要了' }]);
        expect(service.get(child.childId)?.state).toBe('stopped');
        expect(events.map((e) => e.kind)).toEqual(['stopped']);
        expect(events[0]?.reason).toBe('不需要了');

        await service.stop(child.childId);
        expect(stopped).toHaveLength(1);
        expect(events).toHaveLength(1);
    });

    it('adapter 没有 stop 也能停（只置状态 + 发事件）', async () => {
        const adapter: SubagentAdapter = {
            spawn: async () => ({ id: 'c-1' }),
            deliver: async () => undefined,
        };
        const service = createSubagentService({ adapter });
        service.registerRoot({ id: 'root' });
        const child = await service.start({ parentId: 'root', prompt: 'go' });
        await service.stop(child.childId);
        expect(service.get(child.childId)?.state).toBe('stopped');
    });
});

describe('waitSettled', () => {
    it('已终态：立即返回 timedOut=false', async () => {
        const { service } = setup();
        const child = await service.start({ parentId: 'root', prompt: 'go' });
        await service.settle({ id: child.childId, outcome: { status: 'completed' } });
        await expect(service.waitSettled({ id: child.childId, timeoutMs: 50 })).resolves.toEqual({
            timedOut: false,
            state: 'settled',
        });
    });

    it('挂起后被 settle 唤醒（多个等待者都醒）', async () => {
        const { service } = setup();
        const child = await service.start({ parentId: 'root', prompt: 'go' });
        const first = service.waitSettled({ id: child.childId, timeoutMs: 1000 });
        const second = service.waitSettled({ id: child.childId, timeoutMs: 1000 });
        await service.settle({ id: child.childId, outcome: { status: 'completed' } });
        await expect(first).resolves.toEqual({ timedOut: false, state: 'settled' });
        await expect(second).resolves.toEqual({ timedOut: false, state: 'settled' });
    });

    it('超时：timedOut=true 且带当时状态；之后进程继续照常结算', async () => {
        const { service, events } = setup();
        const child = await service.start({ parentId: 'root', prompt: 'go' });
        const waited = await service.waitSettled({ id: child.childId, timeoutMs: 5 });
        expect(waited).toEqual({ timedOut: true, state: 'running' });
        await service.settle({ id: child.childId, outcome: { status: 'completed' } });
        expect(service.get(child.childId)?.state).toBe('settled');
        expect(events.filter((e) => e.kind === 'settled')).toHaveLength(1);
    });

    it('AbortSignal 中止 → timedOut=true，且不再等后续结算', async () => {
        const { service } = setup();
        const child = await service.start({ parentId: 'root', prompt: 'go' });
        const controller = new AbortController();
        const waited = service.waitSettled({ id: child.childId, timeoutMs: 10_000, signal: controller.signal });
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);
        controller.abort();
        await expect(waited).resolves.toEqual({ timedOut: true, state: 'running' });
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    });

    it('超时后再 abort：监听器不残留、不抛错、不改变已返回的结果', async () => {
        const { service } = setup();
        const child = await service.start({ parentId: 'root', prompt: 'go' });
        const controller = new AbortController();
        const waited = await service.waitSettled({ id: child.childId, timeoutMs: 1, signal: controller.signal });
        expect(waited).toEqual({ timedOut: true, state: 'running' });
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
        expect(() => {
            controller.abort();
        }).not.toThrow();
        expect(service.get(child.childId)?.state).toBe('running');
    });

    it('被结算唤醒后同样摘掉 abort 监听', async () => {
        const { service } = setup();
        const child = await service.start({ parentId: 'root', prompt: 'go' });
        const controller = new AbortController();
        const waited = service.waitSettled({ id: child.childId, timeoutMs: 10_000, signal: controller.signal });
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);
        await service.settle({ id: child.childId, outcome: { status: 'completed' } });
        await expect(waited).resolves.toEqual({ timedOut: false, state: 'settled' });
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    });

    it('未知 id → not-found', async () => {
        const { service } = setup();
        expect((await errorOf(service.waitSettled({ id: 'nope' }))).code).toBe('not-found');
    });
});

describe('contextFor', () => {
    it('把 child / parent 交给 context 端口，原样返回它算出的附加值', async () => {
        const seen: Array<{ child: SubagentRecord; parent: SubagentRecord | null }> = [];
        const { service } = setup({
            context: {
                contribute: (input) => {
                    seen.push(input);
                    return { hint: `深度 ${String(input.child.depth)}` };
                },
            },
        });
        const child = await service.start({ parentId: 'root', prompt: 'go' });

        await expect(service.contextFor(child.childId)).resolves.toEqual({ hint: '深度 1' });
        expect(seen[0]?.child.id).toBe(child.childId);
        expect(seen[0]?.parent?.id).toBe('root');

        await expect(service.contextFor('root')).resolves.toEqual({ hint: '深度 0' });
        expect(seen[1]?.parent).toBeNull();
    });

    it('没有 context 端口 → {}；端口返回 undefined → {}；未知 id → not-found', async () => {
        const bare = setup();
        const child = await bare.service.start({ parentId: 'root', prompt: 'go' });
        await expect(bare.service.contextFor(child.childId)).resolves.toEqual({});

        const undefinedPort = setup({ context: { contribute: () => undefined } });
        const child2 = await undefinedPort.service.start({ parentId: 'root', prompt: 'go' });
        await expect(undefinedPort.service.contextFor(child2.childId)).resolves.toEqual({});

        expect((await errorOf(bare.service.contextFor('nope'))).code).toBe('not-found');
    });
});

describe('list / events', () => {
    it('list 按 rootId / parentId / state 过滤', async () => {
        const { service } = setup();
        service.registerRoot({ id: 'other' });
        const a = await service.start({ parentId: 'root', prompt: 'a' });
        const b = await service.start({ parentId: 'root', prompt: 'b' });
        await service.start({ parentId: 'other', prompt: 'c' });
        await service.settle({ id: a.childId, outcome: { status: 'completed' } });

        expect(service.list({ rootId: 'root' }).map((r) => r.id)).toEqual(['root', a.childId, b.childId]);
        expect(service.list({ parentId: 'root' }).map((r) => r.id)).toEqual([a.childId, b.childId]);
        expect(service.list({ state: 'settled' }).map((r) => r.id)).toEqual([a.childId]);
        expect(service.list({ rootId: 'other', state: 'running' }).map((r) => r.id)).toEqual(['other', 'child-3']);
        expect(service.list()).toHaveLength(5);
    });

    it('on 返回取消函数；订阅方抛错不影响状态机，也不影响其它订阅方', async () => {
        const { service } = setup();
        const seen: string[] = [];
        const off = service.on((event) => seen.push(event.kind));
        service.on(() => {
            throw new Error('订阅方自己炸了');
        });
        const child = await service.start({ parentId: 'root', prompt: 'go' });
        expect(seen).toEqual(['created', 'started']);

        off();
        await service.settle({ id: child.childId, outcome: { status: 'completed' } });
        expect(seen).toEqual(['created', 'started']);
    });

    it('adopt：把外部恢复的子记录装回树（幂等、不触发事件、父必须存在）', () => {
        const { service, events } = setup();
        const child = service.adopt({
            id: 'child-restored',
            parentId: 'root',
            name: '恢复的子',
            state: 'running',
            meta: { opaque: 1 },
            createdAt: 42,
        });
        expect(child).toMatchObject({
            id: 'child-restored',
            parentId: 'root',
            rootId: 'root',
            depth: 1,
            state: 'running',
            meta: { opaque: 1 },
            createdAt: 42,
        });
        // 幂等：再 adopt 一次返回原记录（不覆盖）
        expect(service.adopt({ id: 'child-restored', parentId: 'root', name: '另一个名字' }).name).toBe('恢复的子');
        // 不触发生命周期事件
        expect(events).toEqual([]);
        // 父不存在 → parent-not-found
        expect(() => service.adopt({ id: 'orphan', parentId: 'nope' })).toThrow(SubagentError);
    });

    it('adopt 的节点可被 send / settle 正常使用（恢复后不是死记录）', async () => {
        const { service } = setup();
        service.adopt({ id: 'child-restored', parentId: 'root' });
        const sent = await service.send({ fromId: 'child-restored', to: 'root', text: '我回来了' });
        expect(sent.toId).toBe('root');
        const settled = await service.settle({
            id: 'child-restored',
            outcome: { status: 'completed', summary: '完成' },
        });
        expect(settled).toBeUndefined();
        expect(service.get('child-restored')?.state).toBe('settled');
    });

    it('policy.onEvent 收到全部生命周期事件；它抛错不影响基础层', async () => {
        const kinds: string[] = [];
        const { service } = setup({
            policy: {
                onEvent: (event) => {
                    kinds.push(event.kind);
                    throw new Error('上层回调炸了');
                },
            },
        });
        const child = await service.start({ parentId: 'root', prompt: 'go' });
        await service.send({ fromId: child.childId, to: 'root', text: '回报' });
        await service.settle({ id: child.childId, outcome: { status: 'completed' } });
        expect(kinds).toEqual(['created', 'started', 'message', 'settled']);
        expect(service.get(child.childId)?.state).toBe('settled');
    });
});
