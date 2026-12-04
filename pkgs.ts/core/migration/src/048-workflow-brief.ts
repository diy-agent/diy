import type { Migration } from './types.js';

/**
 * 工作流的**需求边界**（2026-12-04 需求批次模型）。
 *
 * 用户口径：启动一个 run = 明确界定要满足什么需求、达到什么目的、什么验收条件。
 * 所以 run 自带 `brief = { objective, requirements[] }`，审（bot 的 review）与验（人）
 * 都对着它 —— 工作项只是实现它的零件（`work_set` 里的 `covers` 引用需求 id）。
 *
 * 老数据：`brief` 为空，只读（没有需求边界可对照）；新 run 必填。
 */
export const migration: Migration = {
    id: 'workflow-brief',
    title: 'workflow_runs.brief（目的 + 需求清单）',
    plan: {
        from: 'run 只有一段 speech，需求边界在人的脑子里',
        to: 'run 自带结构化需求清单；评审与验收都对照它',
        note: '幂等：列存在就跳过',
    },
    done: (rt) => {
        const columns = rt.db.prepare("PRAGMA table_info('workflow_runs')").all() as { name: string }[];
        return columns.some((column) => column.name === 'brief');
    },
    up: (rt) => {
        rt.db.exec('ALTER TABLE workflow_runs ADD COLUMN brief TEXT');
    },
};
