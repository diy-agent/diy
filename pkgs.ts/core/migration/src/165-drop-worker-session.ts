import type { Migration, MigrationRuntime } from './types.js';

/**
 * 合并 worker_session_id 到 worker_bot_id（2026-12-31 用户口径，Work #305 重做）。
 *
 * bot 是单 session 的 —— `agent_bots.domain_id` 就是该 bot 自己的 session/chat id（1:1，
 * createWorkerBot 里 sessionId 写在 domain_id 上）；`work_works.worker_session_id` 与
 * `worker_bot_id` 冗余。删这一列：读侧统一改由 botId 反查 session
 *（worker 通知 / stop / executorActivityOf / flow-loop-adapter / UI 都改由 bot 反查）。
 *
 * 数据不丢：session 仍能从 worker bot 行反查（agent_bots.domain_id）。
 * 不可逆（迁移前备份由迁移器统一做）；幂等（列不在就跳过）；done() = 列不在。
 * 历史 001–164 迁移文件与 checksum 不改。
 */
function hasColumn(rt: MigrationRuntime): boolean {
    return rt.hasTable('work_works') && rt.columns('work_works').has('worker_session_id');
}

function nonNullOf(rt: MigrationRuntime): number {
    if (!hasColumn(rt)) return 0;
    const row = rt.db.prepare('SELECT COUNT(*) AS n FROM work_works WHERE worker_session_id IS NOT NULL').get() as
        | { n?: unknown }
        | undefined;
    return Number(row?.n ?? 0);
}

/** 与 bot 对不上的行数（诊断用：session 的真源 = worker bot 的 domain_id，列里的是冗余快照） */
function mismatchOf(rt: MigrationRuntime): number {
    if (!hasColumn(rt) || !rt.hasTable('agent_bots')) return 0;
    const row = rt.db
        .prepare(
            'SELECT COUNT(*) AS n FROM work_works w ' +
                'LEFT JOIN agent_bots b ON b.id = w.worker_bot_id ' +
                'WHERE w.worker_session_id IS NOT NULL AND (b.id IS NULL OR b.domain_id IS NOT w.worker_session_id)',
        )
        .get() as { n?: unknown } | undefined;
    return Number(row?.n ?? 0);
}

export const migration: Migration = {
    id: 'drop-worker-session',
    title: '合并 worker_session_id：删 work_works.worker_session_id 列（session 由执行者 bot 反查）',
    plan: {
        from: 'work_works.worker_session_id 列（与 worker_bot_id 冗余；session = agent_bots.domain_id）',
        to: '该列不在（session 由 worker bot 反查；其余表、索引与数据不动）',
        note: '不可逆删列；数据不丢（worker bot 行仍带 domain_id = session）；迁移前备份（演练走副本）',
        rows: (rt) => nonNullOf(rt),
    },
    done: (rt) => !hasColumn(rt),
    up: (rt) => {
        rt.transaction(() => {
            if (!hasColumn(rt)) {
                rt.log('drop-worker-session：work_works.worker_session_id 已不在（无需清理）');
                return;
            }
            const count = nonNullOf(rt);
            const mismatch = mismatchOf(rt);
            rt.db.exec('ALTER TABLE work_works DROP COLUMN worker_session_id');
            rt.log(
                `drop-worker-session：删 work_works.worker_session_id（${String(count)} 非空` +
                    (mismatch > 0 ? `；其中 ${String(mismatch)} 行与 bot.domain_id 不一致（以 bot 为准）` : '') +
                    '）',
            );
        });
    },
};
