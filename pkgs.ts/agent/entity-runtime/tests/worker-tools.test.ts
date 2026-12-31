// worker-tools.test.ts —— agent 工具面 `work_worker_*`（2026-12-30 执行者建模 v3 / Work #305）。
//
// 钉（工具收敛 ⑦）：没传 workers 宿主就没有这些工具；传了只剩 1 个 `work_worker_write`
// （heartbeat / release / revoke / assign 工具已撤；派 / 换执行者走 works.spawn，底层 RPC works.worker.assign 保留）。
// 写交付按「我是谁」绑 botId + fencing token：当前执行者可写，换人 / 旧 token 被拒。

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
    return { store, workitem, workIdOf };
}

describe('work_worker_* 工具面（v3 收敛）', () => {
    it('没传 workers 宿主就没有这些工具；传了只剩 work_worker_write（1 个）', () => {
        const none = buildWorkTools({});
        expect(Object.keys(none).filter((name) => name.startsWith('work_worker_'))).toEqual([]);

        const { store, workIdOf } = setup();
        const tools = buildWorkTools({ workers: { store, botId: 'owner-bot', workIdOf } });
        const names = Object.keys(tools)
            .filter((name) => name.startsWith('work_worker_'))
            .sort();
        expect(names).toEqual(['work_worker_write']);
    });

    it('worker 写交付（带当前 token）；错 token 被拒；换人后旧 token / 旧 bot 被拒', async () => {
        const { store, workitem, workIdOf } = setup();
        const first = store.assignWorker({ workId: 't1' });
        const workerTools = buildWorkTools({
            workers: {
                store,
                botId: first.worker.workerBotId ?? '',
                workIdOf: (id) => {
                    const workId = String(id ?? '').trim();
                    if (workId === '') throw new Error('workId 必填');
                    if (workId !== 't1') throw new Error(`workId 不是这个 worker 执行的 Work：${workId}`);
                    return workId;
                },
            },
        });

        const written = (await toolOf(workerTools, 'work_worker_write').execute({
            workId: 't1',
            workitemId: workitem.id,
            token: first.worker.fencingToken,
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

        // 换执行者（owner / 人触发）→ 旧 worker 的旧 token 写被拒
        const second = store.assignWorker({ workId: 't1', reason: '换人' });
        expect(second.worker.fencingToken).toBe(2);
        await expect(
            toolOf(workerTools, 'work_worker_write').execute({
                workId: 't1',
                workitemId: workitem.id,
                token: first.worker.fencingToken,
                deliverable: 'x',
            }),
        ).rejects.toThrow(/持有者|token/);

        const secondTools = buildWorkTools({
            workers: { store, botId: second.worker.workerBotId ?? '', workIdOf: (id) => String(id) },
        });
        const written2 = (await toolOf(secondTools, 'work_worker_write').execute({
            workId: 't1',
            workitemId: workitem.id,
            token: second.worker.fencingToken,
            deliverable: '新执行者交付',
        })) as { deliverable: string };
        expect(written2.deliverable).toBe('新执行者交付');
    });
});
