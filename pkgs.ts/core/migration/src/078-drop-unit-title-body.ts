import type { Migration } from './types.js';

/**
 * `task_units` 的 `title` / `body` 两列删掉（2026-12-10 用户裁：「都删除了吧，不用兼容」）。
 *
 * ## 为什么现在能删
 *
 * 这两列是 2026-12-09「一平方账本」之前的形状：
 *  - `title` 是短名 —— 被 `requirement`（需求全文）取代，需要短形态时现截；
 *  - `body` 是垃圾桶式正文 —— 被 `plan`（怎么做）取代，写入端一直在镜像 plan。
 *
 * 生产库实测（2026-12-10）：524 条里 413 条 `body` 非空，**413 条的 body 与 plan 逐字节相同**
 * （不同的 0 条、body 有内容而 plan 为空的 0 条）；`title` 428 条有值，其中 272 条与
 * requirement 相同、156 条是老短名（requirement 已是后写的全文）、只靠 title 撑着的 0 条。
 * 也就是说删列**不丢任何话**。
 *
 * ## 为什么要真删（而不是继续留死列）
 *
 * 「SQLite 删列要重建表」是 3.35 之前的事；现在 `ALTER TABLE … DROP COLUMN` 原生可用（bun 自带
 * 的 SQLite 远高于 3.35）。留着死列的实际代价是**源码视图里同一段话出现两次**：人打开「源码」
 * 看见 `body:` 铺满一屏，却找不到它在界面哪儿显示 —— 那就是 2026-12-10 用户报的问题。
 *
 * 判据：列还在 = 没做完（不需要行数，删列本身与内容无关）。
 */
export const migration: Migration = {
    id: 'drop-unit-title-body',
    title: 'task_units 删掉 title / body 两列（死列清掉）',
    plan: {
        from: 'task_units.title / task_units.body（代码已不读写，body 是 plan 的镜像）',
        to: '两列不存在；requirement = 唯一的名字，plan = 怎么做',
        note: '值不搬（body 与 plan 逐字节相同、title 已被 requirement 覆盖）；SQLite 3.35+ 原生 DROP COLUMN',
        rows: (rt) => {
            if (!rt.hasTable('task_units')) return -1;
            const cols = rt.columns('task_units');
            if (!cols.has('body') && !cols.has('title')) return 0;
            return (rt.db.prepare('SELECT COUNT(*) AS n FROM task_units').get() as { n: number }).n;
        },
        detail: (rt) => {
            if (!rt.hasTable('task_units')) return '这个库里没有账本表';
            const cols = rt.columns('task_units');
            const drop = ['title', 'body'].filter((col) => cols.has(col));
            return drop.length === 0 ? '两列都已经不在了' : `要删的列：${drop.join(' / ')}`;
        },
    },
    done: (rt) => {
        if (!rt.hasTable('task_units')) return true;
        const cols = rt.columns('task_units');
        return !cols.has('body') && !cols.has('title');
    },
    up: (rt) => {
        if (!rt.hasTable('task_units')) return;
        const cols = rt.columns('task_units');
        for (const column of ['body', 'title']) {
            if (!cols.has(column)) continue;
            // 列名是常量（上面写死的两个），不拼外部输入 —— 迁移里的 SQL 只这一处用模板串
            rt.db.exec(`ALTER TABLE task_units DROP COLUMN ${column}`);
            rt.log(`删列 task_units.${column}`);
        }
    },
};
