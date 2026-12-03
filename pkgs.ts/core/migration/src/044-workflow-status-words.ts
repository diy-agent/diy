import type { Migration } from './types.js';

/**
 * 状态词对齐业界（2026-12-03）：`done → completed`、`aborted → cancelled`。
 *
 * Temporal 用 Completed / Cancelled，Airflow 用 success / failed —— 没有一家用 `done`，
 * 而 `aborted` 把「人取消」和「强制终止」混成一个词。
 */
export const migration: Migration = {
    id: 'workflow-status-words',
    title: 'workflow_runs / step_runs：done → completed、aborted → cancelled',
    plan: {
        from: "run: running/paused/blocked/done/aborted；step: queued/running/waiting/done/failed",
        to: 'run: running/paused/blocked/completed/cancelled；step: …/completed/…',
        note: '幂等：没有旧词就不动',
    },
    done: (rt) => {
        const run = rt.db.prepare("SELECT COUNT(*) AS n FROM workflow_runs WHERE status IN ('done','aborted')").get() as { n: number };
        const step = rt.db.prepare("SELECT COUNT(*) AS n FROM step_runs WHERE status = 'done'").get() as { n: number };
        return run.n === 0 && step.n === 0;
    },
    up: (rt) => {
        rt.db.exec("UPDATE workflow_runs SET status = 'completed' WHERE status = 'done'");
        rt.db.exec("UPDATE workflow_runs SET status = 'cancelled' WHERE status = 'aborted'");
        rt.db.exec("UPDATE step_runs SET status = 'completed' WHERE status = 'done'");
    },
};
