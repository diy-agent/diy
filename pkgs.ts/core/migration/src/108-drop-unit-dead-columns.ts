import type { Migration } from './types.js';

/**
 * 清 `task_units` 的 8 个退役列（2026-12-13，u14）。
 *
 * ## 为什么删
 *
 * 这些列对应的能力都已经搬到别处（批次 / 批次 notes / 一级账本），代码一行都不读：
 *   · `plan` / `todos` / `accept` → `task_batches`（2026-12-12「批次是容器」）
 *   · `review_notes` → `task_batches.notes`（2026-12-13「意见归批次」）
 *   · `owner` → 2026-12-13 用户裁「暂时删掉」
 *   · `batch`（标签）→ 批次升级成独立实体，引用改成单向
 *   · `parent_id` / `kind` → 2026-12-09 一级账本（没有父子、没有节点种类）
 *
 * 留着只会让人以为还能用 —— 但也**不能直接 DROP**：里面有真数据
 * （2026-12-13 实测：lab `plan` 639 / `todos` 681 行；生产 `plan` 706 / `todos` 745 行）。
 *
 * ## 怎么做
 *
 * 先建 `task_units_legacy` 留档（只读，产品代码不读），把这些列**非空**的行原样拷进去，
 * 再 DROP。老库（没跑过 `101-unit-batch` 的生产）没有 `batch` 列，按实际列来处理。
 */
const DEAD: ReadonlyArray<{ column: string; archive: string }> = [
    { column: 'parent_id', archive: 'parent_id' },
    { column: 'kind', archive: 'kind' },
    { column: 'accept', archive: 'accept' },
    { column: 'plan', archive: 'plan' },
    { column: 'todos', archive: 'todos' },
    { column: 'review_notes', archive: 'review_notes' },
    { column: 'owner', archive: 'owner' },
    { column: 'batch', archive: 'batch' },
];

/**
 * 「有内容」只看这几列 —— `kind` 不算：它每行都是默认值 `'need'`，
 * 拿它当触发条件等于「全部留档」，留档表就成了一份全量拷贝（没意义，还占空间）。
 * 但 `kind` 仍然会被拷进留档表（降级排查时可能要它）。
 */
const CONTENT = ['parent_id', 'accept', 'plan', 'todos', 'review_notes', 'owner', 'batch'];

/** 非空判断（JSON 列的空形态是 `'[]'`；文本列是 `''`） */
const NON_EMPTY = (column: string): string => `COALESCE(${column}, '') NOT IN ('', '[]', '{}', 'null')`;

export const migration: Migration = {
    id: 'drop-unit-dead-columns',
    title: '清 task_units 的 8 个退役列（先留档到 task_units_legacy）',
    plan: {
        from: 'unit 上还挂着 plan / todos / accept / review_notes / owner / batch / parent_id / kind 八列',
        to: '只有 requirement / status / source / seq / 时间戳；老内容在 task_units_legacy 留一份',
        note: '先拷有内容的行再删列 —— 这八列里有真数据（lab plan 639 / todos 681 行）',
        rows: (rt) => {
            if (!rt.hasTable('task_units')) return 0;
            const cols = rt.columns('task_units');
            const content = CONTENT.filter((column) => cols.has(column));
            if (content.length === 0) return 0;
            const where = content.map(NON_EMPTY).join(' OR ');
            return Number((rt.db.prepare(`SELECT COUNT(*) AS n FROM task_units WHERE ${where}`).get() as { n: number }).n);
        },
    },
    done: (rt) => {
        if (!rt.hasTable('task_units')) return true;
        const cols = rt.columns('task_units');
        return DEAD.every((item) => !cols.has(item.column));
    },
    up: (rt) => {
        if (!rt.hasTable('task_units')) return;
        const cols = rt.columns('task_units');
        const present = DEAD.map((item) => item.column).filter((column) => cols.has(column));
        if (present.length === 0) return;
        // 留档只挑「有内容」的行（kind 那条默认值不算），见 CONTENT 的注释
        const content = CONTENT.filter((column) => cols.has(column));
        const where = content.length === 0 ? '' : content.map(NON_EMPTY).join(' OR ');

        // ① 留档表：结构 = 身份列 + 这一批退役列（老库可能连 number / requirement 都没有 —— 按实有列来）
        const identity = ['task_id', 'id', 'number', 'requirement', 'status'].filter((column) => cols.has(column));
        const legacyCols = [...identity, ...present];
        rt.db.exec(
            `CREATE TABLE IF NOT EXISTS task_units_legacy (${legacyCols
                .map((column) => (column === 'number' ? 'number INTEGER' : `${column} TEXT`))
                .join(', ')})`,
        );
        if (where !== '') {
            rt.db.exec(
                `INSERT INTO task_units_legacy (${legacyCols.join(', ')}) ` +
                    `SELECT ${legacyCols.join(', ')} FROM task_units WHERE ${where}`,
            );
        }

        // ② 删列（SQLite 3.35+ 原生 DROP COLUMN）
        for (const column of present) rt.db.exec(`ALTER TABLE task_units DROP COLUMN ${column}`);
    },
};
