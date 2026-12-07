import type { Migration } from './types.js';

/**
 * 工作流状态收敛成 5 个（2026-12-05 用户定的口径）。
 *
 * 旧值 → 新值：
 *   running   → running
 *   waiting   → pending(reason=human_stage)   走到人阶段 / 等人点下一步
 *   paused    → pending(reason=manual)        人接管（手动挡）
 *   blocked   → pending(reason=failed)        5 分钟判死
 *   completed → completed
 *   cancelled → cancelled
 *
 * 新增列：
 *   reason  搁置原因（not_started / human_stage / manual / no_report / failed / interrupted / stopped）
 *   gear    自动挡 / 手动挡（auto | manual）—— 不是状态，是「bot 干完能不能推」的开关
 *
 * 为什么要收：`done` / `held` / `blocked` / `waiting` 这些名字各自只覆盖一种来源，
 * 实际行为都是「等人动」。合成 pending + reason 之后，状态机只有三条边（推进 / 搁置⇄恢复 / 取消）。
 */
export const migration: Migration = {
    id: 'flow-state',
    title: 'flow_runs：状态收成 5 个 + reason / gear',
    plan: {
        from: '6 个状态（running/waiting/blocked/paused/completed/cancelled）',
        to: '5 个状态（queued/running/pending/completed/cancelled）+ reason + gear',
        note: '旧值按语义映射，不丢数据',
    },
    done: (rt) => {
        const cols = rt.db.prepare('PRAGMA table_info(flow_runs)').all() as { name: string }[];
        return cols.some((col) => col.name === 'reason') && cols.some((col) => col.name === 'gear');
    },
    up: (rt) => {
        rt.db.exec(`
            ALTER TABLE flow_runs ADD COLUMN reason TEXT;
            ALTER TABLE flow_runs ADD COLUMN gear TEXT NOT NULL DEFAULT 'auto';
        `);
        rt.db.exec(`
            UPDATE flow_runs SET status = 'pending', reason = 'human_stage' WHERE status = 'waiting';
            UPDATE flow_runs SET status = 'pending', reason = 'manual'      WHERE status = 'paused';
            UPDATE flow_runs SET status = 'pending', reason = 'failed'      WHERE status = 'blocked';
            UPDATE flow_runs SET reason = 'not_started' WHERE status = 'queued' AND reason IS NULL;
        `);
    },
};
