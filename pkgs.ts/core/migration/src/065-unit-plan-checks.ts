import type { Migration } from './types.js';

/**
 * `task_units.plan` / `task_units.checks` —— 计划与验收各自成字段（2026-12-09）。
 *
 * ## 为什么要这两列
 *
 * 用户诊断（原话）：「对当前 bot 好像把需求当成记事本，啥都写，**可能是没有给 bot 专门的
 * 自己做计划、做工作步骤的字段**导致」。代码层面确认了：`LEDGER_SHAPE` 只定义了
 * 「要什么」与「journal」，没说「怎么做」该放哪 —— 于是 `body` 成了垃圾桶（最长 1500+ 字，
 * 里面混着 `##` 标题和编号列表）。
 *
 * 于是三件事一次定下来（用户 2026-12-09 裁）：
 *   · `title` = **要成什么**（一句话，可验收）
 *   · `plan`  = **怎么做**（步骤，可推翻重写）—— 本迁移新增，承接原 `body`
 *   · `checks`= **怎么算完**（逐条，bot 勾 / 人勾分开）—— 本迁移新增，承接原 `accept`
 *
 * ## 为什么保留 `body` / `accept` 两列
 *
 * 不删列，只停止读写：老分支 / 老导出脚本读 `body` 时不至于拿到空串，
 * 而新代码一律以 `plan` / `checks` 为准。等二期（卡片 UI + 迁移脚本都验过）再谈删列。
 *
 * ## 回填口径
 *
 * · `plan` 空且 `body` 非空 → `plan = body`（话不丢；语义混着的部分让人 / bot 自己整理）
 * · `checks` 为空且 `accept` 非空 → `checks = [{ id: 'c1', text: <accept 原文>, botDone: 0, humanDone: 0 }]`
 *   —— 旧的一整句验收变成**第一条**，一个字不改
 *
 * 幂等：列存在就跳过；回填只碰 `plan = ''` / `checks = '[]'` 的行。
 */
export const migration: Migration = {
    id: 'unit-plan-checks',
    title: 'task_units.plan / checks（计划成字段、验收变逐条两个勾）',
    plan: {
        from: 'body 一个自由文本兼任背景与步骤；accept 是一整句字符串，一个勾都没有',
        to: 'plan = 怎么做；checks = 逐条验收（botDone / humanDone 分开）',
        note: 'body / accept 列保留不删（只停止读写）；plan 空则回落 body，checks 空则从 accept 造第一条',
    },
    done: (rt) => {
        const columns = rt.columns('task_units');
        return columns.has('plan') && columns.has('checks');
    },
    up: (rt) => {
        const columns = rt.columns('task_units');
        if (!columns.has('plan')) {
            rt.db.exec("ALTER TABLE task_units ADD COLUMN plan TEXT NOT NULL DEFAULT ''");
        }
        if (!columns.has('checks')) {
            rt.db.exec("ALTER TABLE task_units ADD COLUMN checks TEXT NOT NULL DEFAULT '[]'");
        }
        // body → plan：老内容原地搬过去，不做任何改写。
        // 新库（078 之后）里 task_units 没有 body 列了 —— 那时 plan 本来就是唯一真源，没有可搬的。
        if (columns.has('body')) {
            rt.db.exec("UPDATE task_units SET plan = body WHERE plan = '' AND body <> ''");
        }
        // accept → checks 第一条：两个勾都是未勾（迁移前没人勾过，不能替人签收）
        rt.db.exec(
            "UPDATE task_units SET checks = json_array(json_object(" +
                "'id', 'c1', 'text', accept, 'botDone', json('false'), 'humanDone', json('false'), 'note', '')) " +
                "WHERE accept <> '' AND (checks = '[]' OR checks = '')",
        );
    },
};
