import type { Migration } from './types.js';

/**
 * 单元级工作流（2026-12-02）：WorkSet（拆分集合）+ StepRun（执行记录）。
 *
 * 口径来自用户 2026-12-02 的简化模型（~/.diy2/docs-archive/plans/2026-12-01-workflow-domain.md §1）：
 *   · **一条主流程**：`workflow_runs` 仍管游标（run 级节点）；
 *   · **WorkSet**：一个 plan 节点产出的「这一批工作单元」——存成 `workflow_runs.work_set`
 *     JSON（`{ status: 'open'|'sealed', items: [{ id, title, instruction }] }`）；
 *   · **StepRun**：某个节点对某个单元（或不带单元的 run 级节点）的**一次执行**，
 *     执行状态的唯一权威（status / attempts / output）。WorkUnit 不存状态，由 StepRun 轨迹归纳。
 *
 * 为什么 WorkSet 不单列一张表：一个 run 只有一个 WorkSet（用户定：只按一次拆分处理），
 * 放 JSON 列比再开一张带外键的表少一层 join，也少一处「两边不同步」。
 *
 * 为什么 StepRun 要独立表：它是**执行事实**（谁、第几次、什么结局、花了多少），
 * 会随重试/打回累积多行；塞进 JSON 列会让「按单元查历史」变成全表解析。
 */
export const migration: Migration = {
    id: 'workflow-units',
    title: 'workflow_runs 加 work_set + 建 step_runs 表',
    plan: {
        from: 'workflow_runs 只有游标（cursor/round）',
        to: 'work_set（JSON：{status, items}）+ step_runs（每次节点执行）',
        note: '幂等：列已存在就不加；表已存在就跳过',
    },
    done: (rt) => rt.hasTable('step_runs'),
    up: (rt) => {
        const columns = rt.columns('workflow_runs');
        if (!columns.has('work_set')) {
            rt.db.exec('ALTER TABLE workflow_runs ADD COLUMN work_set TEXT');
        }
        rt.db.exec(`
            -- 一次节点执行：run 级节点不带 unit_id，unit 级节点带
            CREATE TABLE IF NOT EXISTS step_runs (
                id         TEXT PRIMARY KEY,
                run_id     TEXT NOT NULL,
                node_id    TEXT NOT NULL,
                unit_id    TEXT,
                status     TEXT NOT NULL DEFAULT 'queued',
                attempts   TEXT NOT NULL DEFAULT '[]',
                output     TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS step_runs_run ON step_runs(run_id, node_id);
            CREATE INDEX IF NOT EXISTS step_runs_unit ON step_runs(run_id, unit_id);
        `);
    },
};
