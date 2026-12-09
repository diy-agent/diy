import type { Migration } from './types.js';

/**
 * `task_units.requirement` —— 把「用户需求」从 `title` 里分出来（2026-12-09）。
 *
 * ## 为什么要这一列
 *
 * 用户 2026-12-09 给的形状：
 *
 * ```yaml
 * user: { requirement: 用户需求, checks: 验收项 }
 * bot:  { plan: 怎么做的 }
 * ```
 *
 * `title` 一直是「一句话标题」—— 列表里要截断、要能扫。而 `requirement` 是**人写的需求原文**：
 * 可以两行、可以带引用原话与决策，卡片展开就看得到。两者分工：
 *
 * · `title`       —— 短名，列表/指代/工具输出用（缺省取 requirement 首行前 60 字）
 * · `requirement` —— 用户需求全文（卡片正面两行，展开看全）
 *
 * ## 回填
 *
 * 存量 890 行只有 `title`，直接复制过去（一个字不改）；`title` 不动，老界面照旧能读。
 */
export const migration: Migration = {
    id: 'unit-requirement',
    title: 'task_units.requirement（用户需求与短标题分开）',
    plan: {
        from: 'title 一个字段兼任「列表短名」与「用户需求原文」',
        to: 'requirement = 用户需求全文（卡片正面两行、展开看全）；title = 短名',
        note: '幂等：列存在就跳过；回填只碰 requirement = \'\' 的行',
    },
    done: (rt) => rt.columns('task_units').has('requirement'),
    up: (rt) => {
        if (!rt.columns('task_units').has('requirement')) {
            rt.db.exec("ALTER TABLE task_units ADD COLUMN requirement TEXT NOT NULL DEFAULT ''");
        }
        rt.db.exec("UPDATE task_units SET requirement = title WHERE requirement = '' AND title <> ''");
    },
};
