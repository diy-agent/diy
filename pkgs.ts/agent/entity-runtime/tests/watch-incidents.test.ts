// watch-incidents.test.ts —— 状态式收件箱 store（Work #347 u1）：
//   · 同 fingerprint upsert；条件消失 open → resolved；
//   · 手动「已处理」（resolved + ignore_reason='handled'）条件仍在也不重开（不再被下轮扫回 open）；
//   · 自动 resolved（条件消失）后再出现 → 重开；ignored 不重开、不再通知。

import { describe, expect, it } from 'vitest';

import { openDb } from '@diy-agent/sqlite';

import { createWatchIncidentStore, type WatchIncidentPresent } from '../src/watch-incidents';

const DDL = `
    CREATE TABLE watch_incidents (
        fingerprint TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        subject_kind TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        work_id TEXT,
        work_number INTEGER,
        project_id TEXT,
        session_id TEXT,
        title TEXT NOT NULL DEFAULT '',
        evidence_json TEXT,
        status TEXT NOT NULL DEFAULT 'open',
        ignore_reason TEXT,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        count INTEGER NOT NULL DEFAULT 1,
        notified_at INTEGER,
        resolved_at INTEGER,
        ignored_at INTEGER,
        updated_at INTEGER NOT NULL
    );
`;

const present = (over: Partial<WatchIncidentPresent> = {}): WatchIncidentPresent => ({
    fingerprint: 'ask_pending:chat:chat-1',
    kind: 'ask_pending',
    subjectKind: 'chat',
    subjectId: 'chat-1',
    title: '房间「房间一」',
    evidence: { count: 1 },
    ...over,
});

function storeOf() {
    const db = openDb(':memory:');
    db.exec(DDL);
    return createWatchIncidentStore(db);
}

describe('createWatchIncidentStore', () => {
    it('upsert / 条件消失自动 resolved / 自动 resolved 再出现重开', () => {
        const store = storeOf();
        let res = store.applyWatchIncidents({ at: 1000, kinds: ['ask_pending'], subjectKinds: ['chat'], present: [present()] });
        expect(res.newFingerprints).toEqual(['ask_pending:chat:chat-1']);
        expect(res.notifyAskFingerprints).toEqual(['ask_pending:chat:chat-1']);
        expect(store.listWatchIncidents({ status: 'open' })).toHaveLength(1);

        res = store.applyWatchIncidents({ at: 2000, kinds: ['ask_pending'], subjectKinds: ['chat'], present: [present()] });
        expect(res.newFingerprints).toEqual([]);
        expect(store.watchIncidentOf('ask_pending:chat:chat-1')?.count).toBe(2);

        // 条件消失 → resolved
        res = store.applyWatchIncidents({ at: 3000, kinds: ['ask_pending'], subjectKinds: ['chat'], present: [] });
        expect(res.resolvedFingerprints).toEqual(['ask_pending:chat:chat-1']);
        expect(store.watchIncidentOf('ask_pending:chat:chat-1')?.status).toBe('resolved');

        // 自动 resolved 后再出现 → 重开 + 重新通知
        res = store.applyWatchIncidents({ at: 4000, kinds: ['ask_pending'], subjectKinds: ['chat'], present: [present()] });
        expect(res.reopenedFingerprints).toEqual(['ask_pending:chat:chat-1']);
        expect(res.notifyAskFingerprints).toEqual(['ask_pending:chat:chat-1']);
        expect(store.watchIncidentOf('ask_pending:chat:chat-1')?.status).toBe('open');
    });

    it('手动「已处理」：条件仍在也不重开（不被下轮扫回 open）；恢复后重新 open', () => {
        const store = storeOf();
        store.applyWatchIncidents({ at: 1000, kinds: ['ask_pending'], subjectKinds: ['chat'], present: [present()] });
        store.setWatchIncidentStatus({ fingerprint: 'ask_pending:chat:chat-1', status: 'resolved', at: 1500 });
        const resolved = store.watchIncidentOf('ask_pending:chat:chat-1');
        expect(resolved?.status).toBe('resolved');
        expect(resolved?.ignoreReason).toBe('handled');

        // 下一轮扫描：条件仍在 → 仍 resolved（不重开、不重新通知）
        const res = store.applyWatchIncidents({ at: 2000, kinds: ['ask_pending'], subjectKinds: ['chat'], present: [present()] });
        expect(res.reopenedFingerprints).toEqual([]);
        expect(res.notifyAskFingerprints).toEqual([]);
        expect(store.watchIncidentOf('ask_pending:chat:chat-1')?.status).toBe('resolved');

        // 恢复 → open
        store.setWatchIncidentStatus({ fingerprint: 'ask_pending:chat:chat-1', status: 'open', at: 2500 });
        expect(store.watchIncidentOf('ask_pending:chat:chat-1')?.status).toBe('open');
    });

    it('ignored 不重开、不再通知；条件消失也不改状态', () => {
        const store = storeOf();
        store.applyWatchIncidents({ at: 1000, kinds: ['ask_pending'], subjectKinds: ['chat'], present: [present()] });
        store.setWatchIncidentStatus({
            fingerprint: 'ask_pending:chat:chat-1',
            status: 'ignored',
            reason: 'deferred',
            at: 1500,
        });
        const res = store.applyWatchIncidents({ at: 2000, kinds: ['ask_pending'], subjectKinds: ['chat'], present: [present()] });
        expect(res.reopenedFingerprints).toEqual([]);
        expect(res.notifyAskFingerprints).toEqual([]);
        expect(store.watchIncidentOf('ask_pending:chat:chat-1')?.status).toBe('ignored');
        expect(store.watchIncidentOf('ask_pending:chat:chat-1')?.ignoreReason).toBe('deferred');

        store.applyWatchIncidents({ at: 3000, kinds: ['ask_pending'], subjectKinds: ['chat'], present: [] });
        expect(store.watchIncidentOf('ask_pending:chat:chat-1')?.status).toBe('ignored');
    });
});
