import type { Migration, MigrationRuntime } from './types.js';

/**
 * notice 模型合并（Work #347 u2）：「watch 收件箱」→ 统一「状态箱」。
 *
 *   · 新表 `notices`（泛化 watch_incidents）：
 *       id 主键 / channel（watch / cost / system / sim …）/ kind /
 *       condition_key（可空：有 = 状态式，扫描条件还在不在；NULL = 一次性事件，不参与 resolved）/
 *       subject_kind / subject_id / work_id / work_number / project_id / session_id /
 *       title / body / level(silent|inbox|os) / evidence_json /
 *       first_seen_at / last_seen_at / count / notified_at /
 *       resolved_at（系统轴：条件变假自动填）/
 *       ack_at / ack_kind(confirmed|ignored) / ack_reason（人轴：已读/确认只打标，不删行）/
 *       updated_at。
 *   · 迁移旧 `watch_incidents` 全部行（channel='watch'；condition_key=fingerprint）：
 *       status=ignored → ack_kind=ignored（ack_at=ignored_at、ack_reason）
 *       status=resolved + ignore_reason='handled' → ack_kind=confirmed（旧「手动已处理」= 人轴已确认）
 *       status=resolved（其余）→ resolved_at（系统轴）
 *     旧表改名 `watch_incidents_v0` 留档。
 *
 * 幂等（IF NOT EXISTS / 旧表不在就跳过）；done = notices 在且旧表已不在。
 */
const NOTICES_DDL = `
    CREATE TABLE IF NOT EXISTS notices (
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
    CREATE INDEX IF NOT EXISTS notices_channel ON notices(channel);
    CREATE INDEX IF NOT EXISTS notices_axes ON notices(resolved_at, ack_at);
    CREATE INDEX IF NOT EXISTS notices_condition ON notices(condition_key);
`;

const strOrNull = (value: unknown): string | null =>
    value === null || value === undefined || value === '' ? null : String(value);

export const migration: Migration = {
    id: 'notices-merge',
    title: 'notice 模型合并：watch_incidents → notices（channel + condition_key + 系统轴 resolved + 人轴 ack）',
    plan: {
        from: 'watch_incidents（单表状态式收件箱：status/ignore_reason/ignored_at）',
        to: 'notices（统一 notice：channel、condition_key 可空、resolved_at + ack_at/ack_kind/ack_reason 双轴、level/body）',
        note: '旧行全部搬入 channel=watch（ignored→人轴 ignored、handled→人轴 confirmed、其余 resolved→系统轴）；旧表改名 watch_incidents_v0 留档',
        rows: (rt: MigrationRuntime) =>
            rt.hasTable('watch_incidents')
                ? Number(
                      (rt.db.prepare('SELECT COUNT(*) AS n FROM watch_incidents').get() as { n?: unknown } | undefined)?.n ??
                          0,
                  )
                : 0,
    },
    done: (rt) => rt.hasTable('notices') && !rt.hasTable('watch_incidents'),
    up: (rt) => {
        rt.transaction(() => {
            rt.db.exec(NOTICES_DDL);
            if (!rt.hasTable('watch_incidents')) {
                rt.log('notices-merge：notices 表就绪（旧 watch_incidents 不在）');
                return;
            }
            const rows = rt.db.prepare('SELECT * FROM watch_incidents').all() as Array<Record<string, unknown>>;
            const insert = rt.db.prepare(
                'INSERT OR IGNORE INTO notices (id, channel, kind, condition_key, subject_kind, subject_id, work_id, work_number, project_id, session_id, title, body, level, evidence_json, first_seen_at, last_seen_at, count, notified_at, resolved_at, ack_at, ack_kind, ack_reason, updated_at) ' +
                    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            );
            let migrated = 0;
            for (const row of rows) {
                const id = String(row['fingerprint'] ?? row['id'] ?? '');
                if (id === '') continue;
                const kind = String(row['kind'] ?? 'stalled');
                const status = String(row['status'] ?? 'open');
                const ignoreReason = strOrNull(row['ignore_reason']);
                const updatedAt = Number(row['updated_at'] ?? row['last_seen_at'] ?? Date.now());
                let resolvedAt: number | null = null;
                let ackAt: number | null = null;
                let ackKind: string | null = null;
                let ackReason: string | null = null;
                if (status === 'ignored') {
                    ackAt = Number(row['ignored_at'] ?? updatedAt);
                    ackKind = 'ignored';
                    ackReason = ignoreReason;
                } else if (status === 'resolved' && ignoreReason === 'handled') {
                    ackAt = Number(row['resolved_at'] ?? updatedAt);
                    ackKind = 'confirmed';
                } else if (status === 'resolved') {
                    resolvedAt = Number(row['resolved_at'] ?? updatedAt);
                }
                insert.run(
                    id,
                    'watch',
                    kind,
                    id, // condition_key = 指纹（状态式）
                    strOrNull(row['subject_kind']),
                    String(row['subject_id'] ?? ''),
                    strOrNull(row['work_id']),
                    row['work_number'] === null || row['work_number'] === undefined ? null : Number(row['work_number']),
                    strOrNull(row['project_id']),
                    strOrNull(row['session_id']),
                    String(row['title'] ?? ''),
                    '',
                    kind === 'ask_pending' ? 'os' : 'inbox',
                    strOrNull(row['evidence_json']) ?? '{}',
                    Number(row['first_seen_at'] ?? updatedAt),
                    Number(row['last_seen_at'] ?? updatedAt),
                    Number(row['count'] ?? 1),
                    row['notified_at'] === null || row['notified_at'] === undefined
                        ? null
                        : Number(row['notified_at']),
                    resolvedAt,
                    ackAt,
                    ackKind,
                    ackReason,
                    updatedAt,
                );
                migrated += 1;
            }
            rt.renameToBackup('watch_incidents');
            rt.log(`notices-merge：notices 表就绪 + 搬入 ${String(migrated)} 条 watch 通知（旧表改名留档）`);
        });
    },
};
