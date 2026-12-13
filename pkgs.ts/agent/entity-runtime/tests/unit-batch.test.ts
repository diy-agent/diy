// unit-batch.test.ts —— 当前工作包（`task_batches`）的仓储层契约。
//
// 这一层钉的是方案（`docs/plans/2026-12-12-batch-workpack.md` §2）里那几条地基：
//   · 同一任务最多一条 active（第二条要么报错，要么得先把上一批收掉）；
//   · 引用单向：批持有 requirements（有序），unit 不存 batch；
//   · 收批 = todo 全勾才允许，一次关掉还 open 的成员，然后这批 closed；
//   · 踢出 = 从 requirements 移走，那条回池子（unit 自己没被关）；
//   · **老数据不动**：`task_units` 的 plan / todos / batch 原样还在（这一版不迁数据）。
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

function seedUnits(store: Store, taskId: string, count: number): string[] {
    const ids: string[] = [];
    for (let index = 1; index <= count; index += 1) {
        const unit = store.saveUnit({ taskId, requirement: `需求 ${String(index)}`, status: 'open' });
        ids.push(unit.id);
    }
    return ids;
}

describe('当前工作包（task_batches）', () => {
    it('开批：发批号 1、requirements 保持给定顺序、状态 active', () => {
        const store = setup();
        const taskId = 'task:1';
        const [u1, u2] = seedUnits(store, taskId, 2);
        const batch = store.saveBatch({
            taskId,
            title: '表格重做',
            requirements: [u2!, u1!],
            plan: '改 TraceLedger.tsx',
            todos: [{ id: 'c1', text: '列做完', done: false, note: '' }],
            accept: '打开执行视图看一眼',
            invariant: '基座不认识插件',
            git: { worktree: '/tmp/wt', branch: 'unit-batch' },
        });
        expect(batch.id).toBe('1');
        expect(batch.status).toBe('active');
        // 顺序是信息：不是集合
        expect(batch.requirements).toEqual([u2, u1]);
        expect(batch.git).toEqual({ worktree: '/tmp/wt', branch: 'unit-batch', pr: '' });
        expect(store.activeBatchOf(taskId)?.id).toBe('1');
    });

    it('同一任务第二条 active 被拒（先收上一批）；收掉之后再开拿到批号 2', () => {
        const store = setup();
        const taskId = 'task:1';
        const [u1] = seedUnits(store, taskId, 1);
        store.saveBatch({ taskId, title: '第一批', requirements: [u1!], todos: [] });
        expect(() => store.saveBatch({ taskId, title: '第二批', requirements: [] })).toThrow(/已经有当前批次/);

        store.acceptBatch(taskId);
        expect(store.activeBatchOf(taskId)).toBeUndefined();
        const second = store.saveBatch({ taskId, title: '第二批', requirements: [] });
        expect(second.id).toBe('2');
    });

    it('requirements 引用不存在的 unit 直接报错（不落一条脏引用）', () => {
        const store = setup();
        expect(() => store.saveBatch({ taskId: 'task:1', requirements: ['u99'] })).toThrow(/不存在的需求/);
    });

    it('收批：todo 没勾完不许收；勾完一次关掉成员', () => {
        const store = setup();
        const taskId = 'task:1';
        const [u1, u2] = seedUnits(store, taskId, 2);
        store.saveBatch({
            taskId,
            title: '一批',
            requirements: [u1!, u2!],
            todos: [{ id: 'c1', text: '都做完', done: false, note: '' }],
        });
        expect(() => store.acceptBatch(taskId)).toThrow(/没勾完/);

        store.saveBatch({ taskId, id: '1', todos: [{ id: 'c1', text: '都做完', done: true, note: '' }] });
        const result = store.acceptBatch(taskId);
        expect(result.closed.sort()).toEqual([u1, u2].sort());
        expect(store.unitOf(taskId, u1!)?.status).toBe('closed');
        expect(store.unitOf(taskId, u2!)?.status).toBe('closed');
        expect(result.batch.status).toBe('closed');
        expect(result.batch.closedAt).not.toBeNull();
    });

    it('踢出：从 requirements 移走，那条回池子（unit 自己没被关）', () => {
        const store = setup();
        const taskId = 'task:1';
        const [u1, u2] = seedUnits(store, taskId, 2);
        store.saveBatch({ taskId, title: '一批', requirements: [u1!, u2!] });
        const after = store.dropBatchRequirement(taskId, u1!);
        expect(after.requirements).toEqual([u2]);
        expect(store.unitOf(taskId, u1!)?.status).toBe('open');
        expect(store.activeBatchOf(taskId)?.requirements).toEqual([u2]);
        expect(() => store.dropBatchRequirement(taskId, u1!)).toThrow(/不在批/);
    });

    it('老数据不动：task_units 的 plan / todos / batch 三列原样还在（这一版不迁数据）', () => {
        const store = setup();
        const taskId = 'task:1';
        const unit = store.saveUnit({
            taskId,
            requirement: '带老字段的一条',
            status: 'open',
            plan: '老计划',
            todos: [{ id: 'c1', text: '老勾', done: true, note: '' }],
            batch: 'ledger-ui',
        });
        // `units.raw` RPC 已退役（2026-12-13 档案概念下线）—— 这里直接查库看老列还在不在
        const raw = store.db.prepare('SELECT * FROM task_units WHERE task_id = ? AND id = ?').get(taskId, unit.id) as
            | Record<string, unknown>
            | undefined;
        expect(raw?.['plan']).toBe('老计划');
        expect(raw?.['batch']).toBe('ledger-ui');
        expect(String(raw?.['todos'])).toContain('老勾');
        // 新表跟它没有关系：这一条不在任何批里
        expect(store.activeBatchOf(taskId)).toBeUndefined();
    });
});
