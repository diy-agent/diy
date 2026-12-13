import type { Migration } from './types.js';

/**
 * 删掉 `unit_events`（2026-12-13 用户裁：「去掉档案需求这个概念」）。
 *
 * ## 它原来是什么
 *
 * 2026-12-12（u253）把「账本变更档案」从事件流搬进这张子表：每一次 `unit_add` /
 * `unit_update` / `unit_drop` 落一行，读端只有 `unit_history` 工具与条目详情的「决策 / 日志」。
 *
 * ## 为什么删
 *
 * 用户 2026-12-13：需求只需要「要什么」，不要「它改过什么」这本档案 ——
 * 账本不是审计系统，查历史去会话时间线（消息与工具调用都在），不必再维护第二份。
 * 于是 `unit_history` 工具、`units.raw` 与详情里的档案块一起退役；`unit_drop` 的
 * reason 改记 journal（那是给人看的过程记录，且已有它自己的入口）。
 *
 * 幂等：表不存在就跳过。
 */
export const migration: Migration = {
    id: 'drop-unit-events',
    title: '删表：unit_events（账本变更档案退役）',
    plan: {
        from: 'unit_events 记着每条需求的新增 / 改动 / 删除',
        to: '账本只留「要什么」；历史看会话时间线，删除原因进 journal',
        note: '账本不是审计系统 —— 档案的第二份真源没有读端了',
        rows: (rt) => (rt.hasTable('unit_events') ? (rt.db.prepare('SELECT COUNT(*) AS n FROM unit_events').get() as { n: number }).n : 0),
    },
    done: (rt) => !rt.hasTable('unit_events'),
    up: (rt) => {
        if (rt.hasTable('unit_events')) rt.db.exec('DROP TABLE unit_events');
    },
};
