// worker-lease-tools.test.ts —— agent 工具面 `worker_lease_*`（批 11 / u42）。
//
// 钉：四件必齐（acquire / heartbeat / release / revoke / list）+ fencing 写（worker_lease_write）；
// 工具按「我是谁」绑 botId：owner 房（有 workId）派活；worker 房（无 workId）续期 / 写交付 / 释放。

import { describe, expect, it } from 'vitest';

import { buildWorkTools } from '../../work-tools/src/index';
import { TEST_PROJECT_ID, openTestStore, seedBot } from './test-store';

type Executable = { execute: (input: unknown) => Promise<unknown> };

function toolOf(tools: ReturnType<typeof buildWorkTools>, name: string): Executable {
    return tools[name] as unknown as Executable;
}

function setup() {
    const store = openTestStore(':memory:');
    store.saveTask({
        id: 't1',
        title: '任务',
        projectId: TEST_PROJECT_ID,
        dir: null,
        status: 'open',
        closedAt: null,
        pinnedAt: null,
    });
    seedBot(store, { id: 'owner-bot', type: 'project', domainId: 't1' });
    store.db.prepare("UPDATE work_tasks SET owner_bot_id = 'owner-bot' WHERE id = 't1'").run();
    const workitem = store.saveWorkItem({ taskId: 't1', workitem: '这条交给 worker', status: 'open' });
    const workIdOf = (input: unknown): string => {
        const workId = typeof input === 'string' ? input.trim() : '';
        if (workId === '') throw new Error('workId 必填：传 vars.works 条目里的 id（没有默认 Work）');
        return workId;
    };
    const ownerTools = buildWorkTools({ workerLeases: { store, botId: 'owner-bot', workIdOf } });
    return { store, workitem, ownerTools };
}

describe('worker_lease_* 工具面', () => {
    it('没传 workerLeases 宿主就没有这些工具；传了齐 6 个', () => {
        const none = buildWorkTools({});
        expect(Object.keys(none).filter((name) => name.startsWith('worker_lease_'))).toEqual([]);

        const { ownerTools } = setup();
        const names = Object.keys(ownerTools)
            .filter((name) => name.startsWith('worker_lease_'))
            .sort();
        expect(names).toEqual([
            'worker_lease_acquire',
            'worker_lease_heartbeat',
            'worker_lease_list',
            'worker_lease_release',
            'worker_lease_revoke',
            'worker_lease_write',
        ]);
    });

    it('owner acquire → worker 续期 / 写交付（带 token）→ owner list / revoke', async () => {
        const { store, workitem, ownerTools } = setup();
        const lease = (await toolOf(ownerTools, 'worker_lease_acquire').execute({ workId: 't1' })) as {
            id: string;
            workerBotId: string;
            sessionId: string;
            fencingToken: number;
        };
        expect(lease.fencingToken).toBe(1);

        // worker 的 Session 房：没有 workId（从自己名下的租约反查 work_id）
        const workerTools = buildWorkTools({
            workerLeases: {
                store,
                botId: lease.workerBotId,
                workIdOf: (id) => {
                    const workId = String(id ?? '').trim();
                    if (workId === '') throw new Error('workId 必填');
                    if (workId !== 't1') throw new Error(`workId 不在租约里：${workId}`);
                    return workId;
                },
            },
        });

        const heartbeat = (await toolOf(workerTools, 'worker_lease_heartbeat').execute({
            leaseId: lease.id,
            token: lease.fencingToken,
        })) as { expiresAt: number };
        expect(heartbeat.expiresAt).toBeGreaterThan(Date.now());

        const written = (await toolOf(workerTools, 'worker_lease_write').execute({
            workId: 't1',
            workitemId: workitem.id,
            token: lease.fencingToken,
            deliverable: '交付正文',
            receipt: '证据：测试全绿',
        })) as { deliverable: string; receipt: string };
        expect(written.deliverable).toBe('交付正文');
        expect(written.receipt).toBe('证据：测试全绿');

        // 错 token 写被拒
        await expect(
            toolOf(workerTools, 'worker_lease_write').execute({
                workId: 't1',
                workitemId: workitem.id,
                token: 999,
                deliverable: '不该写进去',
            }),
        ).rejects.toThrow(/fencing token/);

        const listed = (await toolOf(ownerTools, 'worker_lease_list').execute({ workId: 't1' })) as {
            leases: Array<{ id: string; status: string }>;
        };
        expect(listed.leases.map((item) => item.id)).toEqual([lease.id]);

        const revoked = (await toolOf(ownerTools, 'worker_lease_revoke').execute({
            leaseId: lease.id,
            reason: '重派',
        })) as { status: string };
        expect(revoked.status).toBe('revoked');

        // worker 不能 revoke
        await expect(
            toolOf(workerTools, 'worker_lease_revoke').execute({ leaseId: lease.id }),
        ).rejects.toThrow(/worker 不能 revoke/);

        // 重派后旧 token 写被拒；新 token 可写
        const second = (await toolOf(ownerTools, 'worker_lease_acquire').execute({ workId: 't1' })) as {
            id: string;
            workerBotId: string;
            fencingToken: number;
        };
        expect(second.fencingToken).toBe(2);
        const worker2Tools = buildWorkTools({
            workerLeases: { store, botId: second.workerBotId, workIdOf: (id) => String(id) },
        });
        // 旧 worker（旧 token / 不是持有者）都释放不了新租约
        await expect(
            toolOf(workerTools, 'worker_lease_release').execute({ leaseId: second.id, token: 1 }),
        ).rejects.toThrow(/fencing token/);
        await expect(
            toolOf(workerTools, 'worker_lease_release').execute({ leaseId: second.id, token: second.fencingToken }),
        ).rejects.toThrow(/不是租约/);
        const released = (await toolOf(worker2Tools, 'worker_lease_release').execute({
            leaseId: second.id,
            token: second.fencingToken,
        })) as { status: string };
        expect(released.status).toBe('released');
    });

    it('acquire 必传 workId；worker 不能再派 worker', async () => {
        const { ownerTools } = setup();
        await expect(toolOf(ownerTools, 'worker_lease_acquire').execute({})).rejects.toThrow(/workId 必填/);
        await expect(toolOf(ownerTools, 'worker_lease_list').execute({})).rejects.toThrow(/workId 必填/);

        const other = openTestStore(':memory:');
        other.saveTask({
            id: 't1',
            title: '任务',
            projectId: TEST_PROJECT_ID,
            dir: null,
            status: 'open',
            closedAt: null,
            pinnedAt: null,
        });
        seedBot(other, { id: 'w', type: 'worker', domainId: 't1' });
        const workerTools = buildWorkTools({ workerLeases: { store: other, botId: 'w', workIdOf: (id) => String(id) } });
        await expect(toolOf(workerTools, 'worker_lease_acquire').execute({ workId: 't1' })).rejects.toThrow(/worker 不能再派/);
    });
});
