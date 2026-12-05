import type { Migration } from './types.js';

/**
 * 节点能力集合（2026-12-03）：把模板里的 `kind` / `scope` 转成 `abilities`。
 *
 *   kind: 'plan'        → abilities.split      （拆）
 *   kind: 'hold'        → abilities.approval   （等审批）
 *   scope: 'unit'       → （删掉，改由 split 推导）
 *   scope: 'run' 且非 plan → abilities.join    （收拢：它读所有工件的结果）
 *
 * 为什么要转：`scope` 是结果（谁一次谁多次），拆合才是原因。留着旧字段会让
 * 没有 `join` 的 agg 被推导成「逐项」节点，被每个工件各执行一次。
 */
export const migration: Migration = {
    id: 'workflow-abilities',
    title: 'workflow_templates.steps：kind/scope → abilities',
    plan: {
        from: 'steps 里有 kind / scope',
        to: 'steps 只有 abilities（tools / split / join / approval）',
        note: '幂等：已经是新形态（没有 kind/scope）的模板不动',
    },
    done: (rt) => {
        /*
         * 表不在 = 已完成（2026-12-05 修）。
         *
         * `042` 处理的是**旧**工作流模板，而 `051` 把那张表整个删了。查询顺序并不
         * 保证 `051` 先跑：`plan` 会把**每一条**迁移的 `done()` 都调一遍来算哪些待跑，
         * 于是这条会对着一张不存在的表 prepare → 抛 `no such table: workflow_templates`，
         * 直接把启动闸门拦死（用户 2026-12-05 报的「读不到库」就是这个）。
         *
         * 语义上也没歧义：表都没了，就没有「带 kind/scope 的旧模板」要转。
         */
        if (!rt.hasTable('workflow_templates')) return true;
        const rows = rt.db
            .prepare("SELECT steps FROM workflow_templates WHERE steps LIKE '%\"scope\"%' OR steps LIKE '%\"kind\"%'")
            .all();
        return rows.length === 0;
    },
    up: (rt) => {
        const rows = rt.db.prepare('SELECT id, steps FROM workflow_templates').all() as Array<{ id: string; steps: string }>;
        const update = rt.db.prepare('UPDATE workflow_templates SET steps = ? WHERE id = ?');
        for (const row of rows) {
            let steps: unknown;
            try {
                steps = JSON.parse(row.steps);
            } catch {
                continue;
            }
            if (!Array.isArray(steps)) continue;
            const next = steps.map((step) => {
                if (typeof step !== 'object' || step === null) return step;
                const item = step as Record<string, unknown>;
                const abilities: Record<string, unknown> = {};
                if (item.kind === 'plan') abilities.split = true;
                if (item.kind === 'hold') abilities.approval = true;
                if (item.scope === 'run' && item.kind !== 'plan') abilities.join = true;
                const out: Record<string, unknown> = { id: item.id, instruction: item.instruction };
                const existing = item.abilities;
                if (typeof existing === 'object' && existing !== null) {
                    Object.assign(abilities, existing as Record<string, unknown>);
                }
                if (Object.keys(abilities).length > 0) out.abilities = abilities;
                return out;
            });
            update.run(JSON.stringify(next), row.id);
        }
    },
};
