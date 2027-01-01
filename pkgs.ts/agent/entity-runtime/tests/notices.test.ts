// notices.test.ts —— 统一 notice 记录（状态箱，Work #347 u2）：
//   · 同 id upsert；条件消失 open → resolved（系统轴 resolved_at）；一次性（condition_key=null）不参与 resolved；
//   · **两个独立轴**：人轴 ack（confirmed / ignored + reason）只打标不删行；
//     已读确认后条件仍在也不重开；条件消失自动 resolved 仍保留人轴标；自动 resolved 再出现 → 系统轴重开（人轴不动）；
//   · 条件选多 channel / kind / subjectKind 不互串。

import { describe, expect, it } from 'vitest';

import { openDb } from '@diy-agent/sqlite';

import { createNoticeStore, type NoticePresent } from '../src/notices';

const DDL = `
    CREATE TABLE notices (
        id TEXT PRIMARY KEY,
        channel TEXT NOT NULL DEFAULT 'watch',
        kind TEXT NOT NULL,
        condition_key TEXT,
        subject_kind TEXT,
        subject_id TEXT NOT NULL DEFAULT '',
        work_id TEXT,
        work_number INTEGER,
        project_id TEXT,
        session_id TEXT,
        title TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL DEFAULT '',
        level TEXT NOT NULL DEFAULT 'inbox',
        evidence_json TEXT,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        count INTEGER NOT NULL DEFAULT 1,
        notified_at INTEGER,
        resolved_at INTEGER,
        ack_at INTEGER,
        ack_kind TEXT,
        ack_reason TEXT,
        updated_at INTEGER NOT NULL
    );
`;

const present = (over: Partial<NoticePresent> = {}): NoticePresent => ({
    id: 'ask_pending:chat:chat-1',
    kind: 'ask_pending',
    subjectKind: 'chat',
    subjectId: 'chat-1',
    title: '房间「房间一」',
    level: 'os',
    evidence: { count: 1 },
    ...over,
});

function storeOf() {
    const db = openDb(':memory:');
    db.exec(DDL);
    return createNoticeStore(db);
}

describe('createNoticeStore（统一 notice / 双轴）', () => {
    it('upsert / 条件消失自动 resolved（系统轴）/ 自动 resolved 再出现 → 系统轴重开', () => {
        const store = storeOf();
        let res = store.applyNotices({ at: 1000, channel: 'watch', kinds: ['ask_pending'], subjectKinds: ['chat'], present: [present()] });
        expect(res.newIds).toEqual(['ask_pending:chat:chat-1']);
        expect(res.notifyAskIds).toEqual(['ask_pending:chat:chat-1']);
        expect(store.listNotices({ view: 'pending' })).toHaveLength(1);

        res = store.applyNotices({ at: 2000, channel: 'watch', kinds: ['ask_pending'], subjectKinds: ['chat'], present: [present()] });
        expect(res.newIds).toEqual([]);
        expect(store.noticeOf('ask_pending:chat:chat-1')?.count).toBe(2);

        res = store.applyNotices({ at: 3000, channel: 'watch', kinds: ['ask_pending'], subjectKinds: ['chat'], present: [] });
        expect(res.resolvedIds).toEqual(['ask_pending:chat:chat-1']);
        expect(store.noticeOf('ask_pending:chat:chat-1')?.resolvedAt).toBe(3000);

        res = store.applyNotices({ at: 4000, channel: 'watch', kinds: ['ask_pending'], subjectKinds: ['chat'], present: [present()] });
        expect(res.reopenedIds).toEqual(['ask_pending:chat:chat-1']);
        expect(res.notifyAskIds).toEqual(['ask_pending:chat:chat-1']);
        expect(store.noticeOf('ask_pending:chat:chat-1')?.resolvedAt).toBeNull();
    });

    it('人轴：已读确认（confirmed）条件仍在也不回待处理 / 不重开；自动 resolved 后仍保留 ack；unack 恢复', () => {
        const store = storeOf();
        store.applyNotices({ at: 1000, channel: 'watch', kinds: ['ask_pending'], subjectKinds: ['chat'], present: [present()] });
        store.markNoticeNotified('ask_pending:chat:chat-1', 1000);
        store.ackNotice({ id: 'ask_pending:chat:chat-1', kind: 'confirmed', at: 1500 });
        let row = store.noticeOf('ask_pending:chat:chat-1');
        expect(row?.ackAt).toBe(1500);
        expect(row?.ackKind).toBe('confirmed');
        expect(row?.resolvedAt).toBeNull();
        expect(store.listNotices({ view: 'pending' })).toHaveLength(0);
        expect(store.listNotices({ view: 'acked' })).toHaveLength(1);

        // 下一轮扫描：条件仍在 → 系统轴仍 null；人轴保留（进 acked 不重开、不重新通知）
        const res = store.applyNotices({ at: 2000, channel: 'watch', kinds: ['ask_pending'], subjectKinds: ['chat'], present: [present()] });
        expect(res.reopenedIds).toEqual([]);
        expect(res.notifyAskIds).toEqual([]);
        expect(store.noticeOf('ask_pending:chat:chat-1')?.resolvedAt).toBeNull();
        expect(store.noticeOf('ask_pending:chat:chat-1')?.ackKind).toBe('confirmed');

        // 条件消失 → 系统轴 resolved_at 填上（人轴 ack 保留 → 进 resolved 历史）
        store.applyNotices({ at: 3000, channel: 'watch', kinds: ['ask_pending'], subjectKinds: ['chat'], present: [] });
        row = store.noticeOf('ask_pending:chat:chat-1');
        expect(row?.resolvedAt).toBe(3000);
        expect(row?.ackKind).toBe('confirmed');

        // 条件再出现 → 系统轴重开（仍带人轴 confirmed → 不回待处理）
        const reopened = store.applyNotices({ at: 4000, channel: 'watch', kinds: ['ask_pending'], subjectKinds: ['chat'], present: [present()] });
        expect(reopened.reopenedIds).toEqual(['ask_pending:chat:chat-1']);
        expect(store.noticeOf('ask_pending:chat:chat-1')?.resolvedAt).toBeNull();
        expect(store.noticeOf('ask_pending:chat:chat-1')?.ackKind).toBe('confirmed');

        // 取消人轴标记 → 回待处理
        store.unackNotice({ id: 'ask_pending:chat:chat-1', at: 5000 });
        expect(store.listNotices({ view: 'pending' })).toHaveLength(1);
        expect(store.listNotices({ view: 'acked' })).toHaveLength(0);
    });

    it('忽略带 reason 只打标；条件消失仍由系统轴 resolved（两轴独立）；ignored 不再重新通知', () => {
        const store = storeOf();
        store.applyNotices({ at: 1000, channel: 'watch', kinds: ['ask_pending'], subjectKinds: ['chat'], present: [present()] });
        store.markNoticeNotified('ask_pending:chat:chat-1', 1000);
        store.ackNotice({ id: 'ask_pending:chat:chat-1', kind: 'ignored', reason: 'deferred', at: 1500 });
        let row = store.noticeOf('ask_pending:chat:chat-1');
        expect(row?.ackKind).toBe('ignored');
        expect(row?.ackReason).toBe('deferred');

        const res = store.applyNotices({ at: 2000, channel: 'watch', kinds: ['ask_pending'], subjectKinds: ['chat'], present: [present()] });
        expect(res.notifyAskIds).toEqual([]);
        expect(store.noticeOf('ask_pending:chat:chat-1')?.ackKind).toBe('ignored');

        store.applyNotices({ at: 3000, channel: 'watch', kinds: ['ask_pending'], subjectKinds: ['chat'], present: [] });
        row = store.noticeOf('ask_pending:chat:chat-1');
        expect(row?.resolvedAt).toBe(3000);
        expect(row?.ackKind).toBe('ignored');
        expect(store.listNotices({ view: 'resolved' })).toHaveLength(1);
    });

    it('一次性事件（condition_key=null）：不参与 resolved；只能 ack / 留历史', () => {
        const store = storeOf();
        store.createNotice({
            id: 'sim:once-1',
            channel: 'cost',
            kind: 'cost-event',
            conditionKey: null,
            title: '模拟：一笔 $12 花费',
            body: '一次性事件',
            level: 'inbox',
            evidence: { amount: 12, currency: 'USD' },
            at: 1000,
        });
        const res = store.applyNotices({
            at: 2000,
            channel: 'cost',
            kinds: ['cost-event'],
            present: [],
        });
        expect(res.resolvedIds).toEqual([]);
        expect(store.noticeOf('sim:once-1')?.resolvedAt).toBeNull();
        // 只能 ack：确认后进已确认；仍不在 resolved
        store.ackNotice({ id: 'sim:once-1', kind: 'confirmed', at: 2500 });
        expect(store.listNotices({ view: 'acked' }).map((n) => n.id)).toEqual(['sim:once-1']);
        expect(store.listNotices({ view: 'resolved' })).toEqual([]);
    });

    it('到期 sweep（evidence.expiresAt <= now）把状态式 notice 自动 resolved（一次性不动）', () => {
        const store = storeOf();
        store.createNotice({
            id: 'sim:stateful-1',
            channel: 'sim',
            kind: 'sim-condition',
            conditionKey: 'sim:stateful-1',
            title: '模拟：状态式',
            level: 'inbox',
            evidence: { stateful: true, expiresAt: 5000 },
            at: 1000,
        });
        store.createNotice({
            id: 'sim:once-2',
            channel: 'sim',
            kind: 'sim-event',
            conditionKey: null,
            title: '一次性',
            level: 'inbox',
            evidence: { expiresAt: 5000 },
            at: 1000,
        });
        expect(store.sweepDueNotices(4000)).toEqual([]);
        expect(store.sweepDueNotices(5000)).toEqual(['sim:stateful-1']);
        expect(store.noticeOf('sim:stateful-1')?.resolvedAt).toBe(5000);
        expect(store.noticeOf('sim:once-2')?.resolvedAt).toBeNull();
        // resolveNotice 对一次性无效
        store.resolveNotice('sim:once-2', 6000);
        expect(store.noticeOf('sim:once-2')?.resolvedAt).toBeNull();
    });

    it('多 channel / kind 互不串：cost 的 resolve 不碰 watch；可按 channel 过滤', () => {
        const store = storeOf();
        store.createNotice({
            id: 'cost:threshold',
            channel: 'cost',
            kind: 'cost-threshold',
            conditionKey: 'cost:threshold',
            title: '模拟：今日花费 $123 超阈值 $20',
            level: 'inbox',
            evidence: { todayCost: 123, threshold: 20 },
            at: 1000,
        });
        store.applyNotices({ at: 2000, channel: 'watch', kinds: ['stalled'], present: [] });
        expect(store.noticeOf('cost:threshold')?.resolvedAt).toBeNull();
        expect(store.listNotices({ channel: 'cost' }).map((n) => n.id)).toEqual(['cost:threshold']);
        expect(store.listNotices({ channel: 'watch' })).toEqual([]);
    });

    it('搜索 q / level 过滤 / limit+offset 分页 / noticeStats（静默不计 pendingVisible）', () => {
        const store = storeOf();
        store.createNotice({
            id: 'sim:a',
            channel: 'sim',
            kind: 'sim-condition',
            conditionKey: 'sim:a',
            title: '模拟：状态式通知',
            body: '条件成立',
            level: 'inbox',
            at: 1000,
        });
        store.createNotice({
            id: 'sim:b',
            channel: 'cost',
            kind: 'cost-threshold',
            conditionKey: 'sim:b',
            title: '模拟：今日花费 $123 超阈值 $20',
            body: '监控值',
            level: 'silent',
            evidence: { todayCost: 123, threshold: 20 },
            at: 2000,
        });
        store.createNotice({
            id: 'sim:c',
            channel: 'system',
            kind: 'sim-level',
            conditionKey: null,
            title: '模拟：OS通知',
            body: '一次性',
            level: 'os',
            at: 3000,
        });
        expect(store.listNotices({ q: '花费', limit: 20 }).map((n) => n.id)).toEqual(['sim:b']);
        expect(store.listNotices({ q: 'todayCost', limit: 20 }).map((n) => n.id)).toEqual(['sim:b']);
        expect(store.listNotices({ level: 'os', limit: 20 }).map((n) => n.id)).toEqual(['sim:c']);
        expect(store.listNotices({ limit: 1, offset: 0 })).toHaveLength(1);
        expect(store.listNotices({ limit: 1, offset: 1 })).toHaveLength(1);
        expect(store.countNotices({ view: 'pending' })).toBe(3);
        expect(store.countNotices({ view: 'pending', q: '花费' })).toBe(1);
        const stats = store.noticeStats();
        expect(stats.pending).toBe(3);
        expect(stats.pendingVisible).toBe(2); // silent 不计
        expect(stats.byChannel['cost']).toEqual({ pending: 1, acked: 0, resolved: 0 });
    });
});
