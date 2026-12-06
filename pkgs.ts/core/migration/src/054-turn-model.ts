import type { Migration } from './types.js';

/**
 * `turn_settlements.model_key`：**每一轮实际用的模型**（2026-12-05 用户要求）。
 *
 * 为什么要独立一列（而不是从 `pricing` 里读 `modelId`）：
 *
 *   `pricing` 只在「拿到 usage + 模型在目录里有价目」时才写（`session.ts` 的
 *   `turnCostOf` 第一行就是 `if (usage === undefined) return undefined`）。
 *   而报错 / 被用户中断的轮次**恰好两者都没有** —— 于是模型名跟着丢，
 *   最该查「它用的什么模型」的那批轮次反而查不到。
 *
 * 2026-12-05 实测：一次工作流跑出 98 个 LLM 请求，`turn_settlements` 里
 * `usage / cost / pricing` 全是 NULL，一个模型名都没留下，只能去 grep 进程日志。
 * 而用户刚踩过「换了模型没生效」，正是最需要事后对账的时候。
 *
 * 语义：值为 `Session.modelKey`（例 `gh@commandcode/meta/muse-spark-1.3-contributor`），
 * 即**实际生效**的那个（每步可能被 `getModelKey` 换掉，写的是收尾时生效值）。
 * `NULL` = 迁移前的历史轮次（那时候没记），**不要用 defaultModel 回填**：那一轮可能不是它。
 */
export const migration: Migration = {
    id: 'turn-model',
    title: 'turn_settlements.model_key（每轮实际生效的模型）',
    plan: {
        from: '结算表只有 usage / cost / pricing；没有 usage 的轮次连模型名都没有',
        to: '每轮一行记下实际生效的 modelKey，与有没有 usage 无关',
        note: '幂等：列存在就跳过；老行留 NULL（不猜）',
    },
    done: (rt) => {
        const columns = rt.db.prepare("PRAGMA table_info('turn_settlements')").all() as { name: string }[];
        return columns.some((column) => column.name === 'model_key');
    },
    up: (rt) => {
        rt.db.exec('ALTER TABLE turn_settlements ADD COLUMN model_key TEXT');
    },
};
