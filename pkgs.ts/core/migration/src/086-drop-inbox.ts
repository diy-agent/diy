import type { Migration } from './types.js';

/**
 * 删掉 `inbox` 表（2026-12-11，u242「精简架构」第 ① 刀）。
 *
 * ## 它是什么
 *
 * actor 时代（2026-11）的「待办投递队列」：`(id, actor, seq, mode, kind, payload, status, claimed_at)`，
 * 一行 = 一条等着被某个 actor 领走的消息。后来消息改走 `entity_items` + `deliveries`，
 * 这张表**代码里已经一处引用都没有了**（`rg inbox` 在 `pkgs.ts` / `apps/diy2` 里 0 命中），
 * `createSchema` 也早就不建它 —— 只剩老库里还躺着一张空表。
 *
 * ## 判据
 *
 * 生产副本实测 0 行；删它零风险。`diy-app` 里那个 `inbox.ts` 是**文件**（`$DIY_HOME/local/inbox.jsonl`），
 * 与本表无关，不受影响。
 */
export const migration: Migration = {
    id: 'drop-inbox',
    title: '删 inbox（actor 时代的投递队列，代码已无引用）',
    plan: {
        from: '老库里一张空的 `inbox` 表（代码里 0 处引用）',
        to: '表不存在',
        note: '只删表；`diy-app` 的 `local/inbox.jsonl` 是文件，不受影响',
        detail: (rt): string => {
            if (!rt.hasTable('inbox')) return '没有 inbox（新库或已删过）';
            const row = rt.db.prepare('SELECT COUNT(*) AS n FROM inbox').get() as { n: number };
            return `${String(row.n)} 行历史待办一起删掉`;
        },
    },
    done: (rt): boolean => !rt.hasTable('inbox'),
    up: (rt): void => {
        if (!rt.hasTable('inbox')) return;
        rt.transaction(() => {
            rt.db.exec('DROP TABLE inbox');
            rt.log('drop-inbox：inbox 已删（actor 时代的投递队列，代码无引用）');
        });
    },
};
