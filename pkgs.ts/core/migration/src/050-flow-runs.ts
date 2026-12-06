import type { Migration } from './types.js';

/**
 * 新版工作流：**一个 run = 一个任务单元 + 模板定义的阶段序列**（2026-12-04 第三轮简化）。
 *
 * 为什么新开两张表而不是改 `workflow_runs`：
 *   · 旧模型的形状是「工作项 × 节点」矩阵（items / brief / work_set），新模型只有一个单元；
 *     硬塞进同一张表会让每个字段都得写「新版是什么、旧版是什么」。
 *   · 存量 run 还要能看（历史），两套并存期间旧表只读 —— 等新版跑顺了再决定是否迁数据。
 *
 * `stages` 是**启动那一刻的模板快照**（改模板不动已跑的 run），每个阶段：
 *   `{ id, name, actor: 'bot'|'human'|'action', advance: 'auto'|'human', instruction? }`
 *
 * `acceptance` 是验收项清单（`[{ id, text, botDone, humanDone, note }]`），
 * `doc` 是需求正文（markdown 文本，bot 与人共编）。
 */
export const migration: Migration = {
    id: 'flow-runs',
    title: 'flow_runs / flow_step_runs（单单元 + 阶段序列）',
    plan: {
        from: '工作流 = 工作项 × 节点的矩阵（items / brief / work_set）',
        to: '工作流 = 一个单元 + 模板定义的阶段序列 + 需求文档 + 验收清单',
        note: '新表并存；旧表只读，不迁数据',
    },
    done: (rt) => {
        const rows = rt.db
            .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('flow_runs','flow_step_runs')")
            .all() as { name: string }[];
        return rows.length === 2;
    },
    up: (rt) => {
        rt.db.exec(`
            CREATE TABLE IF NOT EXISTS flow_runs (
                id TEXT PRIMARY KEY,
                task_id TEXT NOT NULL,
                title TEXT NOT NULL,
                template_id TEXT NOT NULL,
                stages TEXT NOT NULL,
                current_stage TEXT,
                status TEXT NOT NULL DEFAULT 'running',
                doc TEXT NOT NULL DEFAULT '',
                acceptance TEXT NOT NULL DEFAULT '[]',
                history TEXT NOT NULL DEFAULT '[]',
                room_id TEXT,
                bots TEXT NOT NULL DEFAULT '{}',
                round INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS flow_runs_task ON flow_runs(task_id, updated_at DESC);

            CREATE TABLE IF NOT EXISTS flow_step_runs (
                id TEXT PRIMARY KEY,
                run_id TEXT NOT NULL,
                stage TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'queued',
                output TEXT,
                input TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                finished_at INTEGER
            );
            CREATE INDEX IF NOT EXISTS flow_step_runs_run ON flow_step_runs(run_id, created_at);
        `);
    },
};
