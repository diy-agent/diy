import type { Migration } from './types.js';

/**
 * 「任务状态只有两态」落到库上：`tasks.status` 收紧成 `open` / `closed`（2026-12-06）。
 *
 * 为什么现在才做：三态（todo / doing / done）早就在 UI 侧降成两态了，但那只在**读取**
 * 时折一下（`LEGACY_STATUS`）—— 库里可以留着任意脏值而不报错，写进去以后就再也分不清
 * 「todo 折过来的」和「手写的乱码」。
 *
 * 三步，顺序不能反：
 *   1. 存量归一（与 `LEGACY_TASK_STATUS` 同一张映射：todo / doing → open，done → closed）
 *   2. 认不出来的脏值落 open 并**逐条念出来**（不静默）
 *   3. 用 CHECK 约束把新值钉死（SQLite 加不了列约束，只能重建表 —— 与 039 同一套做法）
 *
 * 为什么不写成 `converge: true` 每次启动都收敛：它是**结构变更**（重建表），一次性。
 * 「以后别再写脏值」由写入校验（`writeTask`）+ 自检（`verify-migrations`）负责，
 * 那两条才是每次都要跑的那一层。
 */
const LEGACY: Readonly<Record<string, 'open' | 'closed'>> = { todo: 'open', doing: 'open', done: 'closed' };

export const migration: Migration = {
    id: 'task-status-two-states',
    title: '任务状态只有两态：status 收紧成 open / closed（存量归一 + CHECK）',
    plan: {
        from: 'tasks.status（任意字符串；历史有 todo / doing / done）',
        to: "CHECK (status IN ('open','closed'))",
        note: 'todo/doing → open、done → closed；认不出的落 open 并打日志',
        rows: (rt): number => {
            if (!rt.hasTable('tasks')) return -1;
            const row = rt.db
                .prepare("SELECT COUNT(*) AS n FROM tasks WHERE status NOT IN ('open','closed')")
                .get() as { n: number };
            return Number(row.n);
        },
        detail: (rt): string => {
            if (!rt.hasTable('tasks')) return '这个库没有任务表';
            const total = rt.db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number };
            const odd = rt.db
                .prepare("SELECT COUNT(*) AS n FROM tasks WHERE status NOT IN ('open','closed')")
                .get() as { n: number };
            return Number(odd.n) === 0
                ? `${String(total.n)} 条任务的状态都已是两态（只需加约束）`
                : `共 ${String(total.n)} 条任务，其中 ${String(odd.n)} 条状态要归一 → open / closed`;
        },
    },
    /**
     * 判据 = 表上真有这条 CHECK。只看「记过账」不够：从旧备份恢复或手工建表都可能
     * 让约束又没了，而那种库不该被当成「已完成」。
     */
    done: (rt): boolean => {
        if (!rt.hasTable('tasks')) return false;
        const row = rt.db
            .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='tasks'")
            .get() as { sql: string } | undefined;
        return row !== undefined && /status\s+TEXT[^,]*CHECK/.test(row.sql);
    },
    up: (rt): void => {
        if (!rt.hasTable('tasks')) return; // 全新库由 createSchema 直接建成带 CHECK 的形状

        const odd = rt.db
            .prepare("SELECT id, title, status FROM tasks WHERE status NOT IN ('open','closed')")
            .all() as Array<{ id: string; title: string; status: string }>;
        const update = rt.db.prepare('UPDATE tasks SET status = ? WHERE id = ?');
        for (const row of odd) {
            const raw = String(row.status).trim().toLowerCase();
            const next = LEGACY[raw] ?? 'open';
            if (LEGACY[raw] === undefined) {
                // 认不出来：落 open，但必须留痕 —— 静默归一等于把数据问题做成常态
                rt.log(`任务 ${row.id}「${row.title}」的 status「${row.status}」认不出来 → open`);
            }
            update.run(next, row.id);
        }

        // 重建表加 CHECK（SQLite 不支持 ALTER ... ADD CONSTRAINT）
        rt.db.exec(`
            CREATE TABLE tasks_new (
                id TEXT PRIMARY KEY REFERENCES entities(id) ON DELETE CASCADE,
                number INTEGER NOT NULL UNIQUE,
                title TEXT NOT NULL,
                summary TEXT NOT NULL DEFAULT '',
                body TEXT NOT NULL DEFAULT '',
                project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                workspace TEXT,
                status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
                closed_at INTEGER,
                pinned_at INTEGER,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL DEFAULT 0
            );
            INSERT INTO tasks_new (id, number, title, summary, body, project_id, workspace, status,
                closed_at, pinned_at, created_at, updated_at)
                SELECT id, number, title, summary, body, project_id, workspace, status,
                    closed_at, pinned_at, created_at, updated_at FROM tasks;
            DROP TABLE tasks;
            ALTER TABLE tasks_new RENAME TO tasks;
            CREATE INDEX IF NOT EXISTS tasks_project ON tasks(project_id, status, id);
        `);
    },
};
