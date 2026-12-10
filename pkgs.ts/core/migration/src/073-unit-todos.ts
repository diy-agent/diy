import type { Migration } from './types.js';

/**
 * `checks` → `todos`：逐条列表从「验收条件」变成 **todo 清单**（2026-12-10 用户裁）。
 *
 * 人原话：「验收的列表形式改为前面带个完成的打勾项，类似 todo 列表形式，去掉 BOT、人。
 * 都是 bot 来做算 bot 项」+「把等你验收和关闭合并为 2 个按钮：完成、取消」。
 *
 * 语义变化（不是改个名）：
 * - 原来一条 = 一条**验收条件**，两个勾（bot 做完了 / 人验收了）；
 * - 现在一条 = 一件**要做的事**，一个勾（bot 勾「做完了」）；「验收」这个动作收缩成人
 *   在卡片上点一次（完成 / 取消）。
 *
 * 为什么必须改名而不是留着：留着 `checks` / `botDone` 与它现在的意思不符，后来人会按
 * 旧语义写回去（这仓已经栽过一次：`humanDone` 全库 0 条，闸却按它判）。
 *
 * ## 只做数据搬迁，不丢信息
 *
 * - 列 `checks` → `todos`（`ALTER TABLE … RENAME COLUMN`，SQLite 3.25+ 原生支持，不重建表）；
 * - 每个条目 `{id, text, botDone, humanDone, note}` → `{id, text, done, note}`：
 *   `done` 取 `botDone`（bot 真的核对过的），`humanDone` 丢掉 —— 全库它都是 false，
 *   留着只会让人以为「人还能逐条勾」。
 *
 * 幂等：列已经是 `todos` 且条目里没有 `botDone` 键 = 已迁完。
 */
const TARGET_COLUMN = 'todos';
const LEGACY_COLUMN = 'checks';

/** 条目里还剩旧键（`botDone` / `humanDone`）= 还没搬 */
function pendingCount(db: { prepare: (sql: string) => { get: (...p: unknown[]) => unknown } }, col: string): number {
    const row = db
        .prepare(
            `SELECT COUNT(*) AS n FROM task_units u, json_each(u.${col}) c
             WHERE json_type(c.value) = 'object'
               AND (json_extract(c.value, '$.botDone') IS NOT NULL OR json_extract(c.value, '$.humanDone') IS NOT NULL)`,
        )
        .get() as { n: number };
    return row.n;
}

export const migration: Migration = {
    id: 'unit-todos',
    title: 'checks 改名 todos：一条 = 一件要做的事，只有一个勾',
    plan: {
        from: 'checks[{id,text,botDone,humanDone,note}]',
        to: 'todos[{id,text,done,note}]',
        note: '列改名的同时把每条的 botDone 搬成 done、humanDone 丢掉（它全库都是 false）',
        rows: (rt) => {
            if (!rt.hasTable('task_units')) return -1;
            const cols = rt.columns('task_units');
            if (cols.has(TARGET_COLUMN)) return pendingCount(rt.db as never, TARGET_COLUMN);
            if (cols.has(LEGACY_COLUMN)) return pendingCount(rt.db as never, LEGACY_COLUMN);
            return -1;
        },
    },
    done: (rt) => {
        if (!rt.hasTable('task_units')) return true;
        const cols = rt.columns('task_units');
        if (!cols.has(TARGET_COLUMN)) {
            // 老库：只有 checks 列 ⇒ 还没迁
            return !cols.has(LEGACY_COLUMN);
        }
        return pendingCount(rt.db as never, TARGET_COLUMN) === 0;
    },
    up: (rt) => {
        if (!rt.hasTable('task_units')) return;
        const cols = rt.columns('task_units');
        if (!cols.has(TARGET_COLUMN) && cols.has(LEGACY_COLUMN)) {
            rt.db.prepare(`ALTER TABLE task_units RENAME COLUMN ${LEGACY_COLUMN} TO ${TARGET_COLUMN}`).run();
            rt.log(`checks → todos：列改名完成`);
        }
        if (!rt.columns('task_units').has(TARGET_COLUMN)) return;

        const rows = rt.db
            .prepare(`SELECT id, task_id, ${TARGET_COLUMN} AS raw FROM task_units WHERE ${TARGET_COLUMN} <> ''`)
            .all() as { id: string; task_id: string; raw: string }[];
        let changed = 0;
        const update = rt.db.prepare(`UPDATE task_units SET ${TARGET_COLUMN} = ? WHERE task_id = ? AND id = ?`);
        for (const row of rows) {
            let parsed: unknown;
            try {
                parsed = JSON.parse(row.raw);
            } catch {
                continue; // 坏 JSON 原样留着：迁移不负责猜
            }
            if (!Array.isArray(parsed)) continue;
            let dirty = false;
            const next = parsed.map((item) => {
                if (typeof item !== 'object' || item === null) return item;
                const obj = item as Record<string, unknown>;
                if (!('botDone' in obj) && !('humanDone' in obj)) return obj;
                dirty = true;
                return {
                    id: typeof obj['id'] === 'string' ? obj['id'] : '',
                    text: typeof obj['text'] === 'string' ? obj['text'] : '',
                    done: obj['botDone'] === true,
                    note: typeof obj['note'] === 'string' ? obj['note'] : '',
                };
            });
            if (!dirty) continue;
            update.run(JSON.stringify(next), row.task_id, row.id);
            changed += 1;
        }
        rt.log(`checks → todos：${String(changed)} 行的条目搬成 {done}`);
    },
};
