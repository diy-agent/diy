import type { Migration } from './types.js';
import { REHOUSE_PROJECT, ensureRehouseProject } from './rehouse.js';

/**
 * 任务必须有归属：`tasks.project_id` 收紧成 `NOT NULL` + 外键（2026-12-02）。
 *
 * 为什么改：这一列以前是可空的「普通字段」，写入路径（`writeTask`）直接
 * `projectId ?? null` 落库 —— 于是没带项目 id 的写入（老库搬家、seed、测试脚本）
 * 都能造出无归属任务，侧栏只能拿「未归属」分组兜底显示。兜底一存在，「缺归属」
 * 就不再是错误，只是安静地换个分组出现。
 *
 * 现在的判据：**没有项目就不成一个任务**。三条腿一起上：
 *   · 建表      `project_id TEXT NOT NULL REFERENCES projects(id)`
 *   · 写入      `writeTask` 先校验（缺失 / 指向不存在的项目都抛）
 *   · 迁移      本文件：存量孤儿先挂到收容项目，再重建表把约束真正落到老库上
 *
 * 为什么必须重建表：SQLite 没有 `ALTER COLUMN ... NOT NULL`，改约束只能走
 * 「建新表 → 拷数据 → 删旧表 → 改名」。库和表都小（任务是百量级），一次做完比
 * 留个半吊子的 CHECK 触发干净。
 *
 * 收容项目（`proj:unsorted`「未归属（待认领）」）只在**这次升级**里出现：老数据
 * 不能丢、也不能继续留空，只能先有个家。它不是一个长期兜底 —— 认领完删掉它，
 * 仍留在里面的任务跟着被删，这是有意的（还在里面 = 还没人认领）。
 */
export const migration: Migration = {
    id: 'task-project-required',
    title: '任务必须有归属：tasks.project_id 加 NOT NULL + 外键（存量归到收容项目）',
    plan: {
        from: 'tasks.project_id（可空，无外键）',
        to: 'NOT NULL REFERENCES projects(id) ON DELETE CASCADE',
        note: '无归属的存量任务先挂到「未归属（待认领）」项目，再重建表',
        rows: (rt): number => {
            if (!rt.hasTable('tasks')) return -1;
            const row = rt.db
                .prepare(
                    'SELECT COUNT(*) AS n FROM tasks WHERE project_id IS NULL OR length(project_id) = 0 ' +
                        'OR project_id NOT IN (SELECT id FROM projects)',
                )
                .get() as { n: number };
            return Number(row.n);
        },
        detail: (rt): string => {
            if (!rt.hasTable('tasks')) return '这个库没有任务表';
            const total = rt.db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number };
            const orphans = rt.db
                .prepare(
                    'SELECT COUNT(*) AS n FROM tasks WHERE project_id IS NULL OR length(project_id) = 0 ' +
                        'OR project_id NOT IN (SELECT id FROM projects)',
                )
                .get() as { n: number };
            return Number(orphans.n) === 0
                ? `${String(total.n)} 条任务都会带上归属（无需收容）`
                : `共 ${String(total.n)} 条任务，其中 ${String(orphans.n)} 条没有有效归属 → 收容项目`;
        },
    },
    /**
     * 判据 = 列真的 NOT NULL 了。只看「记过账」不够：老库里这条迁移跑过之后，
     * 若有人手工建过表（或从备份恢复了一份旧库），这条约束可能又没了。
     */
    done: (rt): boolean => {
        if (!rt.hasTable('tasks')) return false;
        const column = (rt.db.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string; notnull: number }>)
            .find((item) => item.name === 'project_id');
        return column !== undefined && Number(column.notnull) === 1;
    },
    up: (rt): void => {
        if (!rt.hasTable('tasks')) return; // 全新库由 createSchema 直接建成新形状

        const orphans = rt.db
            .prepare(
                'SELECT id, title FROM tasks WHERE project_id IS NULL OR length(project_id) = 0 ' +
                    'OR project_id NOT IN (SELECT id FROM projects)',
            )
            .all() as Array<{ id: string; title: string }>;

        if (orphans.length > 0) {
            ensureRehouseProject(rt.db);
            rt.db
                .prepare(
                    'UPDATE tasks SET project_id = ? WHERE project_id IS NULL OR length(project_id) = 0 ' +
                        'OR project_id NOT IN (SELECT id FROM projects)',
                )
                .run(REHOUSE_PROJECT.id);
            // 逐条念出来：迁移是**人**看得到的界面，收容了什么必须写清（否则以后没人知道
            // 那些任务为什么突然出现在一个陌生项目下）
            for (const task of orphans) rt.log(`任务 ${task.id}「${task.title}」没有归属 → ${REHOUSE_PROJECT.name}`);
        }

        rt.db.exec(`
            CREATE TABLE tasks_new (
                id TEXT PRIMARY KEY REFERENCES entities(id) ON DELETE CASCADE,
                number INTEGER NOT NULL UNIQUE,
                title TEXT NOT NULL,
                summary TEXT NOT NULL DEFAULT '',
                body TEXT NOT NULL DEFAULT '',
                project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                workspace TEXT,
                status TEXT NOT NULL DEFAULT 'open',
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
