// work-priority.test.ts —— WorkItem 优先级（2026-12-30 Work #278）。
//
// 口径：
//   · 优先级挂在 **WorkItem** 上（`work_items.priority`）：P0 最高 → P3 最低；null = 未设（没有默认值）；
//   · **Work 级优先级 = 它全部 WorkItems 的最大优先级投影**（只读、不落列，`priorityByWork`）；
//   · 写路径：显式给 → 覆盖；不给 → 沿用旧值（新建 = null）；null → 清除；非法值 → 拒。
import { describe, expect, it } from 'vitest';

import { TEST_PROJECT_ID, openTestStore } from './test-store';

function setup() {
    const store = openTestStore(':memory:');
    for (const id of ['w-p', 'w-none']) {
        store.saveWork({
            id,
            title: id,
            projectId: TEST_PROJECT_ID,
            dir: null,
            status: 'open',
            closedAt: null,
        });
    }
    return store;
}

describe('WorkItem priority（写 / 读 / Work 级投影）', () => {
    it('新建默认未设（null）；显式设 P0-P3；不给不改；null 清除；非法值被拒', () => {
        const store = setup();
        const a = store.saveWorkItem({ workId: 'w-p', workitem: '甲', status: 'open' });
        expect(a.priority).toBeNull();

        const set = store.saveWorkItem({ workId: 'w-p', id: a.id, workitem: '甲', status: 'open', priority: 'P2' });
        expect(set.priority).toBe('P2');
        expect(store.workItemOf('w-p', a.id)?.priority).toBe('P2');

        // 不给 priority 的更新不动它
        const moved = store.saveWorkItem({ workId: 'w-p', id: a.id, workitem: '甲改', status: 'done' });
        expect(moved.priority).toBe('P2');

        // 清除
        const cleared = store.saveWorkItem({
            workId: 'w-p',
            id: a.id,
            workitem: '甲改',
            status: 'done',
            priority: null,
        });
        expect(cleared.priority).toBeNull();

        // 非法枚举
        expect(() =>
            store.saveWorkItem({
                workId: 'w-p',
                id: a.id,
                workitem: '甲改',
                status: 'done',
                priority: 'P9' as never,
            }),
        ).toThrow(/优先级不合法/);
    });

    it('验收 / 打回不丢优先级（走同一份记录）', () => {
        const store = setup();
        const a = store.saveWorkItem({ workId: 'w-p', workitem: '甲', status: 'open', priority: 'P1' });
        store.saveWorkItem({ workId: 'w-p', id: a.id, workitem: '甲', status: 'done' });
        const accepted = store.acceptWorkItem('w-p', a.id);
        expect(accepted.status).toBe('closed');
        expect(accepted.priority).toBe('P1');
    });

    it('priorityByWork：Work 级 = 全部 WorkItems 的最大优先级（P0 最高）；未设 / 无条目不出键', () => {
        const store = setup();
        store.saveWorkItem({ workId: 'w-p', workitem: '甲', status: 'open', priority: 'P3' });
        store.saveWorkItem({ workId: 'w-p', workitem: '乙', status: 'closed', priority: 'P0' });
        store.saveWorkItem({ workId: 'w-p', workitem: '丙', status: 'open' });
        store.saveWorkItem({ workId: 'w-none', workitem: '丁', status: 'open' });

        const map = store.priorityByWork(['w-p', 'w-none', 'nope']);
        expect(map['w-p']).toBe('P0');
        expect(map['w-none']).toBeUndefined();
        expect(map['nope']).toBeUndefined();

        // 降级：把 P0 那条清掉，投影回到剩下的最大（P3）
        const p0 = store.listWorkItems('w-p').find((item) => item.priority === 'P0')!;
        store.saveWorkItem({ workId: 'w-p', id: p0.id, workitem: p0.workitem, status: p0.status, priority: null });
        expect(store.priorityByWork(['w-p'])['w-p']).toBe('P3');
        expect(store.priorityByWork([])).toEqual({});
    });
});
