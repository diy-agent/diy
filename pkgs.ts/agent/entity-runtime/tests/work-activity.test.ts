// work-activity.test.ts —— u81：Work 最后活动时间（只记录 / 只读展示，不做门禁）。
//
// 口径：一个 Work 的「最后活动时刻」= 它自己（work_works.updated_at）/ WorkItem / journal /
// 产物 / flow 事件 / worker 租约 里最晚的那个时刻；缺省（没有任何活动）不出 key。
import { describe, expect, it } from 'vitest';

import { defaultFlowCatalog } from '@diy-agent/protocol';

import { TEST_PROJECT_ID, openTestStore, seedBot } from './test-store';

function setup() {
    const store = openTestStore(':memory:');
    store.saveWork({
        id: 'w-act',
        title: '活动时间',
        projectId: TEST_PROJECT_ID,
        dir: null,
        status: 'open',
        closedAt: null,
        pinnedAt: null,
        flowId: 'dev',
        flowCurrent: 'dev',
    });
    return store;
}

describe('lastActivityAtByWork（Work 最后活动时间）', () => {
    it('空库：任务自己的 updated_at 就是活动时间；不存在的 Work 不出 key', () => {
        const store = setup();
        const map = store.lastActivityAtByWork(['w-act', 'nope']);
        expect(map['w-act']).toBe(store.workOf('w-act')?.updatedAt);
        expect(map['nope']).toBeUndefined();
    });

    it('六类来源取最晚：WorkItem / journal / 产物 / flow 事件 / 租约', () => {
        const store = setup();
        const base = Date.now();
        // WorkItem 的活动
        store.saveWorkItem({
            workId: 'w-act',
            workitem: '条目',
            status: 'open',
            updatedAt: base + 1000,
        });
        // journal（显式时刻）
        store.appendJournal('w-act', { kind: 'decision', text: '记一条', at: base + 2000 });
        expect(store.workActivityAt('w-act')).toBe(base + 2000);
        // 产物
        store.attachArtifact('w-act', { url: 'docs/plans/x.md' });
        const afterArtifact = store.workActivityAt('w-act') ?? 0;
        expect(afterArtifact).toBeGreaterThanOrEqual(base);
        // flow 事件（moveWorkFlow 会写事件）
        store.moveWorkFlow('w-act', 'advance', { by: 'bot' }, { catalog: defaultFlowCatalog() });
        expect(store.workActivityAt('w-act')).toBeGreaterThanOrEqual(afterArtifact);
        // 租约：建租约后 updated_at 进活动时间
        seedBot(store, { id: 'owner-act', type: 'project', domainId: 'w-act' });
        store.db.prepare("UPDATE work_works SET owner_bot_id = 'owner-act' WHERE id = 'w-act'").run();
        const lease = store.acquireWorkerLease({ workId: 'w-act', parentBotId: 'owner-act' });
        const withLease = store.workActivityAt('w-act') ?? 0;
        expect(withLease).toBeGreaterThanOrEqual(lease.updatedAt);
        expect(store.lastActivityAtByWork(['w-act'])['w-act']).toBe(withLease);
    });
});
