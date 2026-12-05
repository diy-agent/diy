import type { Migration } from './types.js';

/**
 * 内置 unit-split 的 agg 补 `approval`（2026-12-03）。
 *
 * 「汇总完成后要人验收」之前是用 run 状态 `paused` 顶的；现在 approval 是节点能力，
 * 汇总节点自己带它就停在 waiting。老库里那条模板要补上，否则跑完直接继续。
 */
export const migration: Migration = {
    id: 'builtin-approval',
    title: '内置 unit-split 的 agg 加 approval',
    plan: {
        from: 'agg 只有 join（汇总完直接结束）',
        to: 'agg 有 join + approval（汇总完等人审批）',
        note: '幂等：已经是 approval 的不动；用户自己改过的模板会被覆盖（内置模板以代码为准）',
    },
    done: (rt) => {
        // 表已被 051 删掉时 = 没有要补的模板（`plan` 会调每条 done()，不管 051 排没排到）
        if (!rt.hasTable('workflow_templates')) return true;
        const row = rt.db.prepare("SELECT steps FROM workflow_templates WHERE id = 'unit-split'").get() as
            | { steps: string }
            | undefined;
        return row === undefined || row.steps.includes('"approval"');
    },
    up: (rt) => {
        if (!rt.hasTable('workflow_templates')) return;
        const row = rt.db.prepare("SELECT steps FROM workflow_templates WHERE id = 'unit-split'").get() as
            | { steps: string }
            | undefined;
        if (row === undefined) return;
        try {
            const steps = JSON.parse(row.steps) as Array<Record<string, unknown>>;
            const next = steps.map((step) => {
                if (step.id !== 'agg') return step;
                const abilities = { ...(step.abilities as Record<string, unknown> | undefined), join: true, approval: true };
                return { ...step, abilities };
            });
            rt.db.prepare('UPDATE workflow_templates SET steps = ? WHERE id = ?').run(JSON.stringify(next), 'unit-split');
        } catch {
            // 坏 JSON 不动它（用户手改过的模板不该被迁移弄坏）
        }
    },
};
