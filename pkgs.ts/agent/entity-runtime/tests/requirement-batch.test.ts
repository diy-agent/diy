// requirement-batch.test.ts —— 批次（`work_batches`）的仓储层契约（2026-12-16 批次为中心）。
//
// 钉的是这几条地基：
//   · 批三态：prep（准备，可多条）→ active（进行中，同一任务最多一条）→ closed（已收）；
//   · 引用单向：批持有 requirements（有序），requirement 不存 batch；
//   · 验收 = **批里需求全标 done（bot 标注）** + 没收掉的批注为 0 → 一次关掉全部需求 → 批 closed；
//   · memo（bot 记事本）持久化；
//   · 老列已在上一期清掉（u14）。
import { describe, expect, it } from 'vitest';

import { TEST_PROJECT_ID, openTestStore } from './test-store';
import type { Store } from '../src/db';

function setup(taskId = 'task:1'): Store {
    const store = openTestStore(':memory:');
    store.saveTask({
        id: taskId,
        title: '任务',
        summary: '',
        body: '',
        projectId: TEST_PROJECT_ID,
        workspace: null,
        status: 'open',
        closedAt: null,
        modelKey: 'm',
    });
    return store;
}

function seedRequirements(store: Store, taskId: string, count: number, status: 'open' | 'done' = 'open'): string[] {
    const ids: string[] = [];
    for (let index = 1; index <= count; index += 1) {
        const requirement = store.saveRequirement({ taskId, requirement: `需求 ${String(index)}`, status });
        ids.push(requirement.id);
    }
    return ids;
}

describe('批次（work_batches）', () => {
    it('开批默认 prep（准备批可多条）；显式 active 才成为当前批；同一任务第二条 active 被拒', () => {
        const store = setup();
        const taskId = 'task:1';
        const [u1, u2] = seedRequirements(store, taskId, 2);
        const prep = store.saveBatch({ taskId, title: '准备批', requirements: [u1!] });
        expect(prep.status).toBe('prep');
        expect(store.activeBatchOf(taskId)).toBeUndefined();
        const prep2 = store.saveBatch({ taskId, title: '准备批二', requirements: [u2!] });
        expect(prep2.status).toBe('prep');
        expect(prep2.id).toBe('2');

        const active = store.saveBatch({ taskId, title: '开始做', requirements: [u2!, u1!], status: 'active' });
        expect(active.id).toBe('3');
        expect(active.requirements).toEqual([u2, u1]);
        expect(store.activeBatchOf(taskId)?.id).toBe('3');
        expect(() => store.saveBatch({ taskId, title: '第二批', status: 'active' })).toThrow(/已经有当前批次/);
    });

    it('requirements 引用不存在的 requirement 直接报错（不落一条脏引用）', () => {
        const store = setup();
        expect(() => store.saveBatch({ taskId: 'task:1', requirements: ['u99'] })).toThrow(/不存在的需求/);
    });

    it('memo 持久化（bot 记事本）；git 部分字段合并', () => {
        const store = setup();
        const taskId = 'task:1';
        const [u1] = seedRequirements(store, taskId, 1);
        const batch = store.saveBatch({
            taskId,
            title: '一批',
            requirements: [u1!],
            memo: '先做数据层；卡在迁移 117',
            git: { worktree: '/tmp/wt', branch: '94-batch-center' },
        });
        expect(batch.memo).toBe('先做数据层；卡在迁移 117');
        expect(batch.git).toEqual({ worktree: '/tmp/wt', branch: '94-batch-center', pr: '' });
        const again = store.saveBatch({ taskId, id: batch.id, memo: '更新：117 过了' });
        expect(again.memo).toBe('更新：117 过了');
        expect(again.git.worktree).toBe('/tmp/wt');
    });

    it('验收：prep 批不必先 start 也能验收；需求还有 open 被拒；全部 done 才一次关掉', () => {
        const store = setup();
        const taskId = 'task:1';
        const [u1, u2] = seedRequirements(store, taskId, 2);
        const prep = store.saveBatch({ taskId, title: '准备批', requirements: [u1!, u2!] });
        expect(() => store.acceptBatch(taskId, prep.id)).toThrow(/没标完成/);

        // bot 标注完成（done）→ 才能验收
        store.saveRequirement({ taskId, id: u1!, requirement: '需求 1', status: 'done' });
        expect(() => store.acceptBatch(taskId, prep.id)).toThrow(/没标完成/);
        store.saveRequirement({ taskId, id: u2!, requirement: '需求 2', status: 'done' });

        const result = store.acceptBatch(taskId, prep.id);
        expect(result.closed.sort()).toEqual([u1, u2].sort());
        expect(store.requirementOf(taskId, u1!)?.status).toBe('closed');
        expect(store.requirementOf(taskId, u2!)?.status).toBe('closed');
        expect(result.batch.status).toBe('closed');
        expect(result.batch.closedAt).not.toBeNull();
    });

    it('验收：active 批也走同一道闸（无 active 时可传 batch id）', () => {
        const store = setup();
        const taskId = 'task:1';
        const [u1] = seedRequirements(store, taskId, 1, 'done');
        store.saveBatch({ taskId, title: '进行中', requirements: [u1!], status: 'active' });
        const result = store.acceptBatch(taskId);
        expect(result.closed).toEqual([u1]);
        expect(result.batch.status).toBe('closed');
    });

    it('验收被没收掉的批注挡住（人的意见没闭环）', () => {
        const store = setup();
        const taskId = 'task:1';
        const [u1] = seedRequirements(store, taskId, 1, 'done');
        store.saveBatch({ taskId, title: '一批', requirements: [u1!], status: 'active' });
        store.annotateBatchNote(taskId, '文件名不对');
        expect(() => store.acceptBatch(taskId)).toThrow(/批注/);
        store.resolveBatchNote(taskId, 'n1');
        const result = store.acceptBatch(taskId);
        expect(result.closed).toEqual([u1]);
    });

    it('踢出：从 requirements 移走，那条自己没被关', () => {
        const store = setup();
        const taskId = 'task:1';
        const [u1, u2] = seedRequirements(store, taskId, 2);
        store.saveBatch({ taskId, title: '一批', requirements: [u1!, u2!], status: 'active' });
        const after = store.dropBatchRequirement(taskId, u1!);
        expect(after.requirements).toEqual([u2]);
        expect(store.requirementOf(taskId, u1!)?.status).toBe('open');
        expect(store.activeBatchOf(taskId)?.requirements).toEqual([u2]);
        expect(() => store.dropBatchRequirement(taskId, u1!)).toThrow(/不在批/);
    });

    it('老列已在下一期清掉：work_requirements 没有 plan / todos / batch（u14）；留档表也已被 132 删除', () => {
        const store = setup();
        const columns = (store.db.prepare('PRAGMA table_info(work_requirements)').all() as Array<{ name: string }>).map(
            (row) => row.name,
        );
        for (const dead of ['plan', 'todos', 'batch', 'accept', 'owner', 'review_notes', 'parent_id', 'kind']) {
            expect(columns).not.toContain(dead);
        }
        expect(
            store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='task_requirements_legacy'").get(),
        ).toBeUndefined();
    });
});
