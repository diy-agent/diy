import type { Migration, MigrationRuntime } from './types.js';

/**
 * watch 收件箱 v0（lab 原型，Work #347 u1）：
 *
 *   · `watch_incidents` —— 状态式收件箱（一条 = 一个当前仍成立的问题）：
 *       fingerprint 主键（= kind:subject_kind:subject_id，**不含阈值**）、
 *       kind(stalled|ask_pending|ready)、subject_kind(chat|work)、subject_id、
 *       work_id / work_number / project_id / session_id（可点跳）、title、
 *       evidence_json、status(open|resolved|ignored)、ignore_reason、
 *       first_seen_at / last_seen_at / count / notified_at / resolved_at / ignored_at / updated_at。
 *   · `work_works.intent` —— 'active' | 'parked'（默认 'active'，老数据按 active 处理）：
 *       watch 只扫 open && intent='active' 的 Work；Work 界面可「搁置 / 恢复」。
 *
 * 幂等（IF NOT EXISTS / 列不在才加）；新库也跑这条（建表）。
 */
const INCIDENTS_DDL = `
    CREATE TABLE IF NOT EXISTS watch_incidents (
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
    CREATE INDEX IF NOT EXISTS watch_incidents_status ON watch_incidents(status, kind);
    CREATE INDEX IF NOT EXISTS watch_incidents_subject ON watch_incidents(subject_kind, subject_id);
`;

function hasIntentColumn(rt: MigrationRuntime): boolean {
    return rt.hasTable('work_works') && rt.columns('work_works').has('intent');
}

export const migration: Migration = {
    id: 'watch-inbox-v0',
    title: 'watch 收件箱 v0：watch_incidents 表 + work_works.intent（active / parked）',
    plan: {
        from: 'watch findings 只在内存 alerts 账本（TTL 2h）；Work 没有 intent 列',
        to: 'watch_incidents（状态式收件箱）+ work_works.intent（默认 active，老数据按 active）',
        note: '只建表 / 加列；幂等（IF NOT EXISTS / 列不在才 ALTER）；不动现有数据',
        rows: (rt: MigrationRuntime) =>
            rt.hasTable('watch_incidents')
                ? (rt.db.prepare('SELECT COUNT(*) AS n FROM watch_incidents').get() as { n?: unknown } | undefined)?.n as number
                : 0,
    },
    done: (rt) => rt.hasTable('watch_incidents') && (rt.hasTable('work_works') ? hasIntentColumn(rt) : true),
    up: (rt) => {
        rt.transaction(() => {
            rt.db.exec(INCIDENTS_DDL);
            if (rt.hasTable('work_works') && !hasIntentColumn(rt)) {
                rt.db.exec("ALTER TABLE work_works ADD COLUMN intent TEXT NOT NULL DEFAULT 'active'");
            }
            rt.log('watch-inbox-v0：watch_incidents 表就绪 + work_works.intent（默认 active）');
        });
    },
};
