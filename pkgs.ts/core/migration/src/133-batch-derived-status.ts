import type { Migration } from './types.js';

/**
 * 批次状态按内容派生（2026-12-20，批 10 / u33）。
 *
 * 旧模型把「批状态」当成了「验收槽位」：`prep` 可多条、`active` 同一任务最多一条
 * （部分唯一索引 `work_batches_one_active` 兜底），只有人验收 / 取消才释放。人验收是
 * 异步的 → 槽位被「已完成待验收」的批占住，下一批 start 不了，交错开发也只能在 prep 里干。
 * 用户裁（2026-12-20）：**状态按内容派生**，删 prep / active 二态。
 *
 * 这条迁移只做三件事（不删列：老代码 / 老迁移照常能跑）：
 *   1. `DROP INDEX work_batches_one_active` —— 「唯一进行中」槽位的最后一道闸；
 *   2. `status` 归并成 `closed` / `open`（closed 由 `closed_at` 决定；派生状态在 store 读层算：
 *      closed / awaiting_accept / in_progress / not_started）；
 *   3. 加 `updated_at` —— 「最近活动」的排序依据（聚焦点由它自动派生，不占状态）。
 */
export const migration: Migration = {
    id: 'batch-derived-status',
    title: '批次状态按内容派生：去 work_batches_one_active 唯一索引 + status 归并 open + updated_at',
    plan: {
        from: 'status = prep / active / closed；唯一索引 work_batches_one_active；无 updated_at',
        to: 'status = open / closed；无唯一索引；updated_at = 最后活动时刻（回填 closed_at ?? created_at）',
        note: '不删列；派生（待验收 / 进行中 / 未开始）在 store 读层算',
    },
    done: (rt): boolean => {
        if (!rt.hasTable('work_batches')) return true;
        if (!rt.columns('work_batches').has('updated_at')) return false;
        const index = rt.db
            .prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'index' AND name = 'work_batches_one_active'")
            .get();
        if (index !== undefined) return false;
        const legacy = rt.db.prepare("SELECT 1 AS x FROM work_batches WHERE status NOT IN ('open','closed') LIMIT 1").get();
        return legacy === undefined;
    },
    up: (rt): void => {
        rt.transaction(() => {
            if (!rt.hasTable('work_batches')) return;
            const cols = rt.columns('work_batches');
            if (!cols.has('updated_at')) {
                rt.db.exec('ALTER TABLE work_batches ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0');
            }
            rt.db.exec('DROP INDEX IF EXISTS work_batches_one_active');
            rt.db.exec("UPDATE work_batches SET status = 'open' WHERE status NOT IN ('closed','open')");
            rt.db.exec('UPDATE work_batches SET updated_at = COALESCE(closed_at, created_at) WHERE updated_at = 0');
            rt.log('batch-derived-status：去唯一索引、status 归并 open、updated_at 已回填');
        });
    },
};
