import type { DbReader, DbWriter } from '@diy-agent/sqlite';

/**
 * 存量「无归属任务」的收容项目 —— 升级时才用，不是日常兜底。
 *
 * 为什么要有这个东西：2026-12-02 起 `tasks.project_id` 是 `NOT NULL` + 外键（见
 * `039-task-project-required`），可升级前的老库/老数据里已经躺着 project_id 为空、
 * 或指向一个早就删掉的项目的任务。迁移不能把它们丢掉，也不能继续留空（留空正是要
 * 消灭的状态），所以统一挂到这里：**有归属、可筛选、等人认领**。
 *
 * 名字刻意叫「未归属（待认领）」而不是「默认项目」：它不是归宿，是迁移期一次性的
 * 落脚点。认领完就该删掉这个项目 —— 删它会连带删掉仍留在里面的任务，这是有意的：
 * 还在里面 = 还没人认领。
 *
 * 两个调用方（store 的老库搬家 `migrateLegacyRooms`、迁移 039）必须用**同一个 id**，
 * 否则一次升级会造出两个收容项目。所以常量放在这里，谁都不许自己拼字符串。
 */
export const REHOUSE_PROJECT = { id: 'proj:unsorted', name: '未归属（待认领）' } as const;

/**
 * 纯 SQL 版（迁移用）：迁移不许 import 宿主。已存在则什么都不做。
 *
 * 不写 `INSERT OR REPLACE`：重新覆盖会把 `created_at` 刷成今天，而这个项目可能已经
 * 被人改过名字（认领了一部分）—— 迁移只该补它缺的那一行。
 */
function hasTable(db: DbReader, name: string): boolean {
    return db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

export function ensureRehouseProject(db: DbWriter, now: number = Date.now()): string {
    db.prepare('INSERT INTO entities (id, type, created_at) VALUES (?,?,?) ON CONFLICT(id) DO NOTHING').run(
        REHOUSE_PROJECT.id,
        'project',
        now,
    );
    // 2026-12-16 表名迁移：迁移途中还叫 `projects`（迁移 116 之后叫 `work_projects`）
    const table = hasTable(db, 'work_projects') ? 'work_projects' : 'projects';
    db.prepare(
        `INSERT INTO ${table} (id, name, workspace, created_at) VALUES (?,?,?,?) ON CONFLICT(id) DO NOTHING`,
    ).run(REHOUSE_PROJECT.id, REHOUSE_PROJECT.name, null, now);
    return REHOUSE_PROJECT.id;
}
