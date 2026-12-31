import type { Migration, MigrationRuntime } from './types.js';

/**
 * 存量收口（2026-12-30，Work #310 u1）：评审态 `abandoned` 的遗留 open Work 归档。
 *
 * 用户看到的冲突：`#195` 同时是 `status=open` + `review_state=abandoned`，界面上像「已放弃
 * 还在进行中列表里」。`abandoned` 是**评审态**（评审没收口就结束），不是 Work 生命周期；
 * 这类已经死掉的遗留 open Work 收口归档（`status=closed` + 执行者回 owner + 补 settled 事件）。
 *
 * 评审态保持 `abandoned` 原样（历史事实不擦）；WorkItem 状态也不动（不伪造验收）。
 * 幂等：再跑一次没有可归档的行 → 无变化。
 */
function countOpenAbandoned(rt: MigrationRuntime): number {
    if (!rt.hasTable('work_works') || !rt.columns('work_works').has('review_state')) return 0;
    const row = rt.db
        .prepare("SELECT COUNT(*) AS n FROM work_works WHERE status != 'closed' AND review_state = 'abandoned'")
        .get() as { n?: unknown } | undefined;
    return Number(row?.n ?? 0);
}

export const migration: Migration = {
    id: 'work-archive-abandoned',
    title: '存量收口：评审态 abandoned 的遗留 open Work 归档（status=closed + 回 owner + settled 事件）',
    plan: {
        from: "work_works.status != 'closed' AND review_state = 'abandoned'（如 #195）",
        to: "status='closed' · closed_at 落时刻 · 执行者回 owner · 补一条 settled 事件（评审态保持 abandoned）",
        note: '只收口生命周期，不改 WorkItem 状态、不伪造验收；幂等（无这类行 = 无变化）',
        rows: countOpenAbandoned,
    },
    done: (rt) => countOpenAbandoned(rt) === 0,
    up: (rt) => {
        rt.transaction(() => {
            if (!rt.hasTable('work_works')) return;
            const cols = rt.columns('work_works');
            if (!cols.has('review_state')) return;
            const rows = rt.db
                .prepare(
                    "SELECT id, fencing_token FROM work_works WHERE status != 'closed' AND review_state = 'abandoned'",
                )
                .all() as Array<{ id: string; fencing_token?: number }>;
            if (rows.length === 0) {
                rt.log('work-archive-abandoned：没有遗留的 open + abandoned Work');
                return;
            }
            const now = Date.now();
            const hasWorkerCols = cols.has('worker_bot_id') && cols.has('worker_session_id');
            const hasFencing = cols.has('fencing_token');
            const update = rt.db.prepare(
                "UPDATE work_works SET status = 'closed', closed_at = ?, updated_at = ?" +
                    (hasWorkerCols ? ', worker_bot_id = NULL, worker_session_id = NULL' : '') +
                    (hasFencing ? ', fencing_token = fencing_token + 1' : '') +
                    ' WHERE id = ?',
            );
            const insertEvent = rt.hasTable('work_events')
                ? rt.db.prepare(
                      'INSERT OR IGNORE INTO work_events ' +
                          '(event_id, work_id, kind, actor, attempt, at, data) VALUES (?,?,?,?,?,?,?)',
                  )
                : undefined;
            for (const row of rows) {
                update.run(now, now, row.id);
                if (insertEvent !== undefined) {
                    insertEvent.run(
                        `migration:work-archive-abandoned:${row.id}`,
                        row.id,
                        'settled',
                        'system',
                        0,
                        now,
                        JSON.stringify({
                            by: 'system',
                            note: '迁移收口：评审未结论（abandoned）的遗留 open Work 归档',
                        }),
                    );
                }
            }
            rt.log(`work-archive-abandoned：归档 ${String(rows.length)} 个遗留 open + abandoned Work`);
        });
    },
};
