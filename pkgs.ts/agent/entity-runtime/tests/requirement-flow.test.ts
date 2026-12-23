// requirement-flow.test.ts —— 批次类型 + flow 打勾态（批 22，2026-12-23）。
//
// 锁：
//   · work_batches.type / flow 读写往返；旧批 type null 不挡验收；
//   · flow 派生视图（步骤 / 当前步 / done）与验收闸门（flow 未全 done 拒收，全 done 才过）；
//   · batch 工具：create 缺省 type=dev，可带 type；action=step 标 done / 回退；未知步骤报错。

import { describe, expect, it } from 'vitest';

import { batchFlowView, defaultFlowsConfig } from '@diy-agent/protocol';

import { TEST_PROJECT_ID, openTestStore } from './test-store';
import { buildWorkTools } from '../../work-tools/src/index';

type Executable = { execute: (input: unknown) => Promise<unknown> };

function setup(taskId = 't1') {
    const store = openTestStore(':memory:');
    store.saveTask({
        id: taskId,
        title: '任务',
        projectId: TEST_PROJECT_ID,
        dir: null,
        status: 'open',
        closedAt: null,
        modelKey: 'm',
    });
    const flows = defaultFlowsConfig();
    const tools = buildWorkTools({ requirements: { store, taskId, flows: () => flows } });
    const req = store.saveRequirement({ taskId, requirement: '要做的事', status: 'done' });
    return { store, taskId, flows, tools, req };
}

const exec = async (tools: ReturnType<typeof buildWorkTools>, name: string, input: unknown): Promise<unknown> =>
    (tools[name] as unknown as Executable).execute(input);

describe('批次类型 + flow', () => {
    it('store：type / flow 往返；旧批 type = null；未设 flow = null', () => {
        const { store, taskId } = setup();
        const old = store.saveBatch({ taskId, title: '旧批' });
        expect(old.type).toBeNull();
        expect(old.flow).toBeNull();
        const created = store.saveBatch({ taskId, title: '新批', type: 'dev' });
        expect(created.type).toBe('dev');
        const marked = store.saveBatch({
            taskId,
            id: created.id,
            flow: { steps: { dev: { done: true, at: 123 } } },
        });
        expect(marked.flow).toEqual({ steps: { dev: { done: true, at: 123 } } });
        const reread = store.batchOf(taskId, created.id);
        expect(reread?.type).toBe('dev');
        expect(reread?.flow).toEqual({ steps: { dev: { done: true, at: 123 } } });
        // 改类型不清打勾（按 step id 保留可匹配项）
        const changed = store.saveBatch({ taskId, id: created.id, type: 'bug' });
        expect(changed.flow).toEqual({ steps: { dev: { done: true, at: 123 } } });
        expect(batchFlowView(defaultFlowsConfig(), changed).steps.map((step) => step.done)).toEqual([
            false,
            false,
            false,
            false,
            false,
        ]);
    });

    it('派生视图：有 flow → steps / current / done；普通聊天类型 → 无 flow 直接 done', () => {
        const flows = defaultFlowsConfig();
        const dev = batchFlowView(flows, { type: 'dev', flow: { steps: { dev: { done: true, at: 5 } } } });
        expect(dev.type).toEqual({ id: 'dev', name: '需求开发' });
        expect(dev.flow).toEqual({ id: 'dev', name: '需求开发' });
        expect(dev.total).toBe(5);
        expect(dev.doneCount).toBe(1);
        expect(dev.current).toBe('verify');
        expect(dev.done).toBe(false);
        const chat = batchFlowView(flows, { type: 'chat', flow: null });
        expect(chat.flow).toBeNull();
        expect(chat.done).toBe(true);
        expect(chat.steps).toEqual([]);
        const legacy = batchFlowView(flows, { type: null, flow: null });
        expect(legacy.type).toBeNull();
        expect(legacy.done).toBe(true);
    });

    it('验收闸门：flow 未全 done 拒收（说差哪步）；全 done 才收；旧批 / 普通聊天不受影响', () => {
        const { store, taskId, req } = setup();
        const flows = defaultFlowsConfig();
        const batch = store.saveBatch({ taskId, title: '开发批', type: 'dev', requirements: [req.id] });
        expect(() => store.acceptBatch(taskId, batch.id, flows)).toThrow(/flow 还没走完：开发、自审/);
        store.saveBatch({
            taskId,
            id: batch.id,
            flow: {
                steps: {
                    dev: { done: true, at: 1 },
                    verify: { done: true, at: 2 },
                    review: { done: true, at: 3 },
                    pr: { done: true, at: 4 },
                    merge: { done: true, at: 5 },
                },
            },
        });
        const accepted = store.acceptBatch(taskId, batch.id, flows);
        expect(accepted.batch.status).toBe('closed');

        // 旧批（type null）：即使传了 flows 也不被 flow 闸门挡
        const req2 = store.saveRequirement({ taskId, requirement: '旧批需求', status: 'done' });
        const old = store.saveBatch({ taskId, title: '旧批', requirements: [req2.id] });
        expect(store.acceptBatch(taskId, old.id, flows).batch.status).toBe('closed');

        // 普通聊天类型（flowId null）：无 flow、不挡
        const req3 = store.saveRequirement({ taskId, requirement: '聊天批需求', status: 'done' });
        const chat = store.saveBatch({ taskId, title: '聊天批', type: 'chat', requirements: [req3.id] });
        const chatView = batchFlowView(flows, chat);
        expect(chatView.flow).toBeNull();
        expect(store.acceptBatch(taskId, chat.id, flows).batch.status).toBe('closed');
    });

    it('batch 工具：create 缺省 type=dev / 可指定；action=step 标 done 与回退；未知步骤报错', async () => {
        const { tools, store, taskId } = setup();
        const schema = (tools['batch'] as unknown as { inputSchema: { shape: { action: { options: string[] } } } }).inputSchema;
        expect(schema.shape.action.options).toContain('step');

        const created = (await exec(tools, 'batch', { action: 'create', title: '开发批' })) as {
            id: string;
            type?: string;
            typeName?: string;
            flow?: { id: string; steps: Array<{ id: string; done: boolean }>; current: string | null; done: boolean };
        };
        expect(created.type).toBe('dev');
        expect(created.typeName).toBe('需求开发');
        expect(created.flow?.steps).toHaveLength(5);
        expect(created.flow?.current).toBe('dev');
        expect(created.flow?.done).toBe(false);

        const chat = (await exec(tools, 'batch', { action: 'create', title: '聊', type: 'chat' })) as {
            id: string;
            type?: string;
            flow?: unknown;
        };
        expect(chat.type).toBe('chat');
        expect(chat.flow).toBeUndefined();
        await expect(
            exec(tools, 'batch', { action: 'create', title: '坏', type: 'missing' }),
        ).rejects.toThrow(/批次类型不存在/);

        const step = (await exec(tools, 'batch', { action: 'step', batch: created.id, step: 'dev' })) as {
            flow?: { steps: Array<{ id: string; done: boolean }>; current: string | null };
        };
        expect(step.flow?.steps.find((item) => item.id === 'dev')?.done).toBe(true);
        expect(step.flow?.current).toBe('verify');
        expect(store.batchOf(taskId, created.id)?.flow?.steps['dev']?.done).toBe(true);

        const reverted = (await exec(tools, 'batch', {
            action: 'step',
            batch: created.id,
            step: 'dev',
            done: false,
        })) as { flow?: { current: string | null } };
        expect(reverted.flow?.current).toBe('dev');
        expect(store.batchOf(taskId, created.id)?.flow?.steps['dev']).toBeUndefined();

        await expect(
            exec(tools, 'batch', { action: 'step', batch: created.id, step: 'nope' }),
        ).rejects.toThrow(/没有步骤 nope/);
        await expect(exec(tools, 'batch', { action: 'step', batch: chat.id, step: 'dev' })).rejects.toThrow(/没有 flow/);
    });
});
