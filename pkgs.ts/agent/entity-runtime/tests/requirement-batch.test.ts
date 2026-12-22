// requirement-batch.test.ts —— 批次（`work_batches`）的仓储层契约（2026-12-16 批次为中心）。
//
// 钉的是这几条地基：
//   · 批三态：prep（准备，可多条）→ active（进行中，同一任务最多一条）→ closed（已收）；
//   · 引用单向：批持有 requirements（有序），requirement 不存 batch；
//   · 验收 = **批里需求全标 done（bot 标注）** + 没收掉的修改要求为 0 → 一次关掉全部需求 → 批 closed；
//   · memo（bot 记事本）持久化；
//   · 老列已在上一期清掉（u14）。
import { describe, expect, it } from 'vitest';

import { TEST_PROJECT_ID, openTestStore } from './test-store';
import { openStore, type Store } from '../src/db';

function setup(taskId = 'task:1'): Store {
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
    it('开批：状态按内容派生（无需求 = not_started / 有 open 需求 = in_progress）；多条批可同时进行中（不再唯一）', async () => {
        const store = setup();
        const taskId = 'task:1';
        const [u1, u2] = seedRequirements(store, taskId, 2);
        const empty = store.saveBatch({ taskId, title: '空批' });
        expect(empty.status).toBe('not_started');
        const first = store.saveBatch({ taskId, title: '一批', requirements: [u1!] });
        expect(first.status).toBe('in_progress');
        const second = store.saveBatch({ taskId, title: '二批', requirements: [u2!, u1!] });
        expect(second.id).toBe('3');
        expect(second.status).toBe('in_progress');
        expect(second.requirements).toEqual([u2, u1]);
        // 两条批同时 in_progress：没有「唯一 active」的索引 / 校验
        expect(store.listBatches(taskId).filter((b) => b.status === 'in_progress')).toHaveLength(2);
    });

    it('派生状态：需求全 done → awaiting_accept；改回 open → in_progress；验收后 closed', async () => {
        const store = setup();
        const taskId = 'task:1';
        const [u1] = seedRequirements(store, taskId, 1);
        const batch = store.saveBatch({ taskId, title: '一批', requirements: [u1!] });
        expect(batch.status).toBe('in_progress');
        store.saveRequirement({ taskId, id: u1!, requirement: '需求 1', status: 'done' });
        expect(store.batchOf(taskId, batch.id)?.status).toBe('awaiting_accept');
        store.saveRequirement({ taskId, id: u1!, requirement: '需求 1', status: 'open' });
        expect(store.batchOf(taskId, batch.id)?.status).toBe('in_progress');
        store.saveRequirement({ taskId, id: u1!, requirement: '需求 1', status: 'done' });
        const accepted = store.acceptBatch(taskId, batch.id);
        expect(accepted.batch.status).toBe('closed');
    });

    it('updatedAt：写批 / 批内需求变更都往前走（「最近在做」的排序依据）', async () => {
        const store = setup();
        const taskId = 'task:1';
        const [u1] = seedRequirements(store, taskId, 1);
        const before = Date.now();
        const batch = store.saveBatch({ taskId, title: '一批', requirements: [u1!] });
        expect(batch.updatedAt).toBeGreaterThanOrEqual(before);
        const stamp = batch.updatedAt;
        await new Promise((resolve) => setTimeout(resolve, 5));
        store.saveRequirement({ taskId, id: u1!, requirement: '需求 1', status: 'done' });
        expect(store.batchOf(taskId, batch.id)?.updatedAt).toBeGreaterThan(stamp);
    });

    it('requirements 引用不存在的 requirement 直接报错（不落一条脏引用）', async () => {
        const store = setup();
        expect(() => store.saveBatch({ taskId: 'task:1', requirements: ['u99'] })).toThrow(/不存在的需求/);
    });

    it('memo 持久化；git 现场列表（整列替换 + 兼容旧单对象）', async () => {
        const store = setup();
        const taskId = 'task:1';
        const [u1] = seedRequirements(store, taskId, 1);
        const batch = store.saveBatch({
            taskId,
            title: '一批',
            requirements: [u1!],
            memo: '先做数据层；卡在迁移 117',
            git: [
                { worktree: '/tmp/wt', branch: '94-batch-center' },
                { worktree: '/tmp/other', pr: 'PR #1206' },
            ],
        });
        expect(batch.memo).toBe('先做数据层；卡在迁移 117');
        expect(batch.git).toEqual([
            { worktree: '/tmp/wt', branch: '94-batch-center', pr: '' },
            { worktree: '/tmp/other', branch: '', pr: 'PR #1206' },
        ]);
        const again = store.saveBatch({ taskId, id: batch.id, memo: '更新：117 过了' });
        expect(again.memo).toBe('更新：117 过了');
        expect(again.git).toEqual(batch.git);
        // 整列替换：空项丢掉；传 [] = 清空
        expect(store.saveBatch({ taskId, id: batch.id, git: [{ worktree: '', branch: '', pr: '' }] }).git).toEqual([]);
        // 旧库单对象（2026-12-22 之前）：读成单元素数组
        store.db
            .prepare('UPDATE work_batches SET git = ? WHERE task_id = ? AND id = ?')
            .run(JSON.stringify({ worktree: '/old/wt', branch: 'old-br', pr: 'PR #1' }), taskId, batch.id);
        expect(store.batchOf(taskId, batch.id)?.git).toEqual([{ worktree: '/old/wt', branch: 'old-br', pr: 'PR #1' }]);
    });

    it('验收：prep 批不必先 start 也能验收；需求还有 open 被拒；全部 done 才一次关掉', async () => {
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

    it('验收：任何未关闭的批都走同一道闸；没有 batchId 直接报错（没有「当前批」了）', async () => {
        const store = setup();
        const taskId = 'task:1';
        const [u1] = seedRequirements(store, taskId, 1, 'done');
        const batch = store.saveBatch({ taskId, title: '进行中', requirements: [u1!] });
        expect(() => store.acceptBatch(taskId)).toThrow(/要给 batch/);
        const result = store.acceptBatch(taskId, batch.id);
        expect(result.closed).toEqual([u1]);
        expect(result.batch.status).toBe('closed');
    });

    it('验收被没收掉的修改要求挡住（人的修改要求没闭环）', async () => {
        const store = setup();
        const taskId = 'task:1';
        const [u1] = seedRequirements(store, taskId, 1, 'done');
        const batch = store.saveBatch({ taskId, title: '一批', requirements: [u1!] });
        store.annotateBatchNote(taskId, '文件名不对', batch.id);
        expect(() => store.acceptBatch(taskId, batch.id)).toThrow(/修改要求/);
        store.resolveBatchNote(taskId, 'n1', batch.id);
        const result = store.acceptBatch(taskId, batch.id);
        expect(result.closed).toEqual([u1]);
    });

    it('修改要求可删：人删掉自己写的修改要求后不再挡验收；删不存在的报错', async () => {
        const store = setup();
        const taskId = 'task:1';
        const [u1] = seedRequirements(store, taskId, 1, 'done');
        const batch = store.saveBatch({ taskId, title: '一批', requirements: [u1!] });
        store.annotateBatchNote(taskId, '写错了', batch.id);
        expect(() => store.acceptBatch(taskId, batch.id)).toThrow(/修改要求/);
        const after = store.removeBatchNote(taskId, 'n1', batch.id);
        expect(after.notes).toEqual([]);
        expect(store.acceptBatch(taskId, batch.id).batch.status).toBe('closed');
        expect(() => store.removeBatchNote(taskId, 'n99', batch.id)).toThrow(/没有这条修改要求/);
    });

    it('踢出：从 requirements 移走，那条自己没被关', async () => {
        const store = setup();
        const taskId = 'task:1';
        const [u1, u2] = seedRequirements(store, taskId, 2);
        const batch = store.saveBatch({ taskId, title: '一批', requirements: [u1!, u2!] });
        const after = store.dropBatchRequirement(taskId, u1!, batch.id);
        expect(after.requirements).toEqual([u2]);
        expect(store.requirementOf(taskId, u1!)?.status).toBe('open');
        expect(store.batchOf(taskId, batch.id)?.requirements).toEqual([u2]);
        expect(() => store.dropBatchRequirement(taskId, u1!, batch.id)).toThrow(/不在批/);
    });

    it('写钩子 onLedgerChange：写需求 / 删需求 / 写批都会回调 taskId（用来广播 ledger.changed）', async () => {
        const seen: string[] = [];
        const store = openStore(':memory:', { onLedgerChange: (taskId) => seen.push(taskId) });
        store.saveProject({ id: TEST_PROJECT_ID, name: '测试项目', dir: null, createdAt: 0 });
        store.saveTask({
            id: 'task:1',
            title: '任务',
            projectId: TEST_PROJECT_ID,
            dir: null,
            status: 'open',
            closedAt: null,
            modelKey: 'm',
        });
        const [u1] = seedRequirements(store, 'task:1', 1);
        const before = seen.length;
        store.saveBatch({ taskId: 'task:1', title: '一批', requirements: [u1!] });
        expect(seen.length).toBe(before + 1);
        store.saveRequirement({ taskId: 'task:1', id: u1!, requirement: '需求 1', status: 'done' });
        expect(seen.length).toBe(before + 2);
        store.removeRequirement('task:1', u1!);
        expect(seen.length).toBe(before + 3);
        expect(seen.every((id) => id === 'task:1')).toBe(true);
    });

    it('老列已在下一期清掉：work_requirements 没有 plan / todos / batch（u14）；留档表也已被 132 删除', async () => {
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
