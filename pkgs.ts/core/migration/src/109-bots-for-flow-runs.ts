import type { Migration, MigrationRuntime } from './types.js';

/**
 * 给每个 flow run 补一行 `bots`（2026-12-14，u268）。
 *
 * ## 为什么
 *
 * `bots` 是领域父类型表（2026-12-12 裁：Bot = 领域父类型，task / project / flow run 是
 * 它的子类型、同 id）。task（95 行）与 project（7 行）早就有行，**flow run 一直缺**：
 * 14 个 run 一个自己的 bots 行都没有 —— 它们的对话借的是 owner bot 的 bot_id。
 *
 * 身份上这是硬违反：`readEntity(runId)` 读不到 bot，「这个 run 是谁」只能靠 owner 反推。
 * 补行的代价已量过（2026-12-12 克隆实验）：**纯身份动作**（14 行 + 外键），没有历史会话
 * 可切（`bot_messages.from_bot_id` 指向 run 的 0 行），所以补完不会改变任何现有行为。
 *
 * ## 类型取值
 *
 * `type = 'flow-run'`：与 `flow-stage`（阶段 bot，已废）区分。`Chat.type` 是开放字符串
 * （protocol 明说不做枚举），`bot-defaults.ts` 的出厂词表里没有它 → 走兜底（灰标 / 空
 * instructions），这是有意的 —— 工作流冻结期不设计 run 自己的人格。
 *
 * ## 幂等
 *
 * `WHERE id NOT IN (SELECT id FROM bots)`：已存在的行跳过（软删行也算「有行」）。
 */
function runCount(rt: MigrationRuntime): number {
    if (!rt.hasTable('flow_runs')) return 0;
    return (rt.db.prepare('SELECT COUNT(*) AS n FROM flow_runs').get() as { n: number }).n;
}

function missingCount(rt: MigrationRuntime): number {
    if (!rt.hasTable('flow_runs') || !rt.hasTable('bots')) return 0;
    return (
        rt.db
            .prepare('SELECT COUNT(*) AS n FROM flow_runs WHERE id NOT IN (SELECT id FROM bots)')
            .get() as { n: number }
    ).n;
}

export const migration: Migration = {
    id: 'bots-for-flow-runs',
    title: '给每个 flow run 补一行 bots（14 行，身份补齐）',
    plan: {
        from: '`flow_runs` 里没有对应 `bots` 行的 run（生产 14 个）',
        to: '每个 run 一行 `bots`（type = flow-run，id = run id）',
        note: '纯身份补行：14 行 + 外键，没有历史会话可切；幂等（已存在的跳过）',
        rows: (rt) => missingCount(rt),
    },
    done: (rt) => missingCount(rt) === 0,
    up: (rt): void => {
        if (runCount(rt) === 0) return;
        rt.transaction(() => {
            rt.db
                .prepare(
                    `INSERT INTO bots (id, type, state)
                     SELECT id, 'flow-run', 'active' FROM flow_runs
                     WHERE id NOT IN (SELECT id FROM bots)`,
                )
                .run();
        });
    },
};
