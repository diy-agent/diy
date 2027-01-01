import type { Migration, MigrationRuntime } from './types.js';

/**
 * 项目短编号（2027-01-01，Work #274 u8）：`work_projects.number`。
 *
 * 背景：项目页 URL 是 `/project/<id>`，而迁移 135 之后的项目 id 是 UUIDv7（36 字符）——
 * 肉眼难分辨、复制出来又长。URL 只是本机暂存链接，不需要跨机稳定：给每个项目一个
 * 本机实例内唯一的短号（1, 2, 3…），地址写 `/project/<number>`，旧的长 id 链接仍能解析并
 * 被前端重定向到短号地址。
 *
 * 口径：
 *   · 存量项目按 `created_at, rowid` 升序补 1..N；新项目从游标 `work_counters` 取号（scope
 *     `'project-number'`，永不回收 —— 删项目也不复用它，避免旧链接指到别的项目）；
 *   · 唯一约束：`UNIQUE` 索引 `work_projects_number`；只加列 + 回填，不改其它列。
 */
function hasColumn(rt: MigrationRuntime, table: string, column: string): boolean {
    return rt.hasTable(table) && rt.columns(table).has(column);
}

export const migration: Migration = {
    id: 'project-number',
    title: 'work_projects +number（实体页 URL 短编号；唯一、不回收）',
    plan: {
        from: 'work_projects 无短编号（/project/<长 UUID>）',
        to: 'work_projects.number INTEGER（1..N 回填；新号走 project-number 游标）',
        note: '只加列并回填编号；可逆性：drop column（本轮不删）',
    },
    done: (rt) => !rt.hasTable('work_projects') || hasColumn(rt, 'work_projects', 'number'),
    up: (rt) => {
        rt.transaction(() => {
            if (!rt.hasTable('work_projects')) {
                rt.log('project-number：work_projects 不存在（跳过）');
                return;
            }
            if (!hasColumn(rt, 'work_projects', 'number')) {
                rt.db.exec('ALTER TABLE work_projects ADD COLUMN number INTEGER');
            }
            rt.db.exec('CREATE TABLE IF NOT EXISTS work_counters (scope TEXT PRIMARY KEY, next INTEGER NOT NULL)');
            const rows = rt.db
                .prepare('SELECT id, number FROM work_projects ORDER BY created_at ASC, rowid ASC')
                .all() as Array<{ id?: unknown; number?: unknown }>;
            let next = 0;
            for (const row of rows) {
                const n = Number(row.number);
                if (Number.isFinite(n) && n > next) next = Math.floor(n);
            }
            const missing = rows.filter((row) => !(Number.isFinite(Number(row.number)) && Number(row.number) > 0));
            if (missing.length > 0) {
                const update = rt.db.prepare('UPDATE work_projects SET number = ? WHERE id = ?');
                for (const row of missing) {
                    next += 1;
                    update.run(next, String(row.id));
                }
                rt.log(`project-number：回填 ${String(missing.length)} 个项目编号（1..${String(next)}）`);
            }
            rt.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS work_projects_number ON work_projects(number)');
            if (rt.hasTable('work_counters')) {
                rt.db
                    .prepare(
                        "INSERT INTO work_counters (scope, next) VALUES ('project-number', ?) " +
                            'ON CONFLICT(scope) DO UPDATE SET next = MAX(work_counters.next, excluded.next)',
                    )
                    .run(next + 1);
            }
            rt.log('project-number：work_projects.number 已加 / 已回填');
        });
    },
};
