// worker-tools.test.ts —— agent 工具面 `work_worker_*`（Work #281：执行者并回 Work，1:1）。
//
// 钉：没传 workers 宿主就没有这些工具；传了齐 5 个（assign / heartbeat / release / revoke / write）；
// 工具按「我是谁」绑 botId：owner 派活 / 回收；worker 续期 / 写交付 / 释放。

import { describe, expect, it } from 'vitest';

import { buildWorkTools } from '../../work-tools/src/index';
import { TEST_PROJECT_ID, openTestStore, seedBot } from './test-store';

type Executable = { execute: (input: unknown) => Promise<unknown> };

function toolOf(tools: ReturnType<typeof buildWorkTools>, name: string): Executable {
    return tools[name] as unknown as Executable;
}

function setup() {
    const store = openTestStore(':memory:');
    store.saveWork({
        id: 't1',
        title: '任务',
        projectId: TEST_PROJECT_ID,
        dir: null,
        status: 'open',
        closedAt: null,
    });
    seedBot(store, { id: 'owner-bot', type: 'project', domainId: 't1' });
    store.db.prepare("UPDATE work_works SET owner_bot_id = 'owner-bot' WHERE id = 't1'").run();
    const workitem = store.saveWorkItem({ workId: 't1', workitem: '这条交给 worker', status: 'open' });
    const workIdOf = (input: unknown): string => {
        const workId = typeof input === 'string' ? input.trim() : '';
        if (workId === '') throw new Error('workId 必填：传 vars.works 条目里的 id（没有默认 Work）');
        return workId;
    };
    const ownerTools = buildWorkTools({ workers: { store, botId: 'owner-bot', workIdOf } });
    return { store, workitem, ownerTools };
}

describe('work_worker_* 工具面', () => {
    it('没传 workers 宿主就没有这些工具；传了齐 5 个', () => {
        const none = buildWorkTools({});
        expect(Object.keys(none).filter((name) => name.startsWith('work_worker_'))).toEqual([]);

        const { ownerTools } = setup();
        const names = Object.keys(ownerTools)
            .filter((name) => name.startsWith('work_worker_'))
            .sort();
        expect(names).toEqual([
            'work_worker_assign',
            'work_worker_heartbeat',
            'work_worker_release',
            'work_worker_revoke',
            'work_worker_write',
        ]);
    });

    it('owner assign → worker 续期 / 写交付（带 token）→ owner revoke', async () => {
        const { store, workitem, ownerTools } = setup();
        const assigned = (await toolOf(ownerTools, 'work_worker_assign').execute({ workId: 't1' })) as {
            worker: { workerBotId: string; sessionId: string; fencingToken: number };
        };
        const worker = assigned.worker;
        expect(worker.fencingToken).toBe(1);

        const workerTools = buildWorkTools({
            workers: {
                store,
                botId: worker.workerBotId,
                workIdOf: (id) => {
                    const workId = String(id ?? '').trim();
                    if (workId === '') throw new Error('workId 必填');
                    if (workId !== 't1') throw new Error(`workId 不是这个 worker 执行的 Work：${workId}`);
                    return workId;
                },
            },
        });

        const heartbeat = (await toolOf(workerTools, 'work_worker_heartbeat').execute({
            workId: 't1',
            token: worker.fencingToken,
        })) as { expiresAt: number };
        expect(heartbeat.expiresAt).toBeGreaterThan(Date.now());

        const written = (await toolOf(workerTools, 'work_worker_write').execute({
            workId: 't1',
            workitemId: workitem.id,
            token: worker.fencingToken,
            deliverable: '做完了',
            receipt: '跑了测试',
        })) as { deliverable: string; receipt: string };
        expect(written.deliverable).toBe('做完了');
        expect(store.workItemOf('t1', workitem.id)).toMatchObject({
            deliverable: '做完了',
            receipt: '跑了测试',
        });

        // 错 token 写被拒
        await expect(
            toolOf(workerTools, 'work_worker_write').execute({
                workId: 't1',
                workitemId: workitem.id,
                token: 99,
                deliverable: 'x',
            }),
        ).rejects.toThrow(/token/);

        // owner revoke
        await toolOf(ownerTools, 'work_worker_revoke').execute({ workId: 't1', reason: '换个 worker' });
        expect(store.workerOfWork('t1')?.status).toBe('revoked');
    });

    it('worker 不能 revoke', async () => {
        const { store, ownerTools } = setup();
        const assigned = (await toolOf(ownerTools, 'work_worker_assign').execute({ workId: 't1' })) as {
            worker: { workerBotId: string };
        };
        const workerTools = buildWorkTools({
            workers: { store, botId: assigned.worker.workerBotId, workIdOf: (id) => String(id) },
        });
        await expect(
            toolOf(workerTools, 'work_worker_revoke').execute({ workId: 't1', reason: '自己回收' }),
        ).rejects.toThrow(/不能 revoke/);
    });
});
