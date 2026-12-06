import type { Migration } from './types.js';

/**
 * 清掉旧工作流的表（2026-12-04 用户：**旧数据表清除，不需要迁移和兼容**）。
 *
 * 旧模型是「工作项 × 节点」的矩阵（workflow_runs / step_runs / workflow_templates），
 * 新模型是「一个 run = 一个单元 + 模板定义的阶段序列」（flow_runs / flow_step_runs）。
 * 用户明确不要兼容层：旧表直接删，旧 run 不再可读。
 *
 * 注意顺序：先删子表（step_runs 引用 run_id），再删主表。
 */
export const migration: Migration = {
    id: 'drop-old-workflow',
    title: '删除旧工作流表（workflow_runs / step_runs / workflow_templates）',
    plan: {
        from: '新旧两套并存（旧 run 只读留档）',
        to: '只剩新版 flow_runs / flow_step_runs',
        note: '不可逆：旧 run 的数据随表一起删',
    },
    done: (rt) => {
        const rows = rt.db
            .prepare(
                "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('workflow_runs','step_runs','workflow_templates')",
            )
            .all() as { name: string }[];
        return rows.length === 0;
    },
    up: (rt) => {
        rt.db.exec(`
            DROP TABLE IF EXISTS step_runs;
            DROP TABLE IF EXISTS workflow_runs;
            DROP TABLE IF EXISTS workflow_templates;
        `);
    },
};
