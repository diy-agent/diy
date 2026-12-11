// verify-migrations.ts —— 迁移跑完之后的**自检**：库真的是一致的样子吗？
//
// 为什么要它（2026-11-27）：迁移跑完只看「步骤都 done」是不够的 ——
// 步骤能 done 而数据仍可能留下对不上的行（孤儿引用、行数与身份表不符）。
// 那类问题以前要靠人读 SQL 才发现，而它们一旦被读路径撞上就是 500。
//
// 分成两级（为什么不一刀切全 fatal）：
//   · error：破了这条库就是错的，**必须报错**（启动 / 迁移都停）——
//     版本表不齐、域表没有身份行、任务指向不存在的项目、记录挂在不存在的东西上。
//   · warn：记录表的孤儿行（`entity_items` 没有外键，历史调试留下的行现实存在）。
//     它不影响读写正确性（没人读那段），报出来即可 —— 拿它拦启动 = 又一次「用户进不去」。
//
// 判据只读（SELECT COUNT），不修数据：**自检不是清洗**。要清就写一条迁移，别在这里偷偷改库。

import { missingMigrations } from '@diy-agent/migration';
import type { MigrationRuntime } from '@diy-agent/migration';

export type VerifyLevel = 'error' | 'warn';

/** 一条自检结论：哪一项、多严重、涉及多少行、一句话 */
export interface VerifyFinding {
    /** 稳定 id（日志 / 测试按它断言） */
    check: string;
    level: VerifyLevel;
    /** 命中多少行（0 = 该项通过，不会出现在结果里） */
    count: number;
    /** 给人看的一句话（含怎么修） */
    detail: string;
}

/** 一条自检的定义：跑一次 COUNT，0 就是健康 */
interface Check {
    id: string;
    level: VerifyLevel;
    /** 计数 SQL（返回 0 = 通过） */
    sql: string;
    detail: string;
    /**
     * 这条检查依赖的表；表已退役（被后来的迁移删了）就跳过。
     *
     * 为什么要这个字段：`room_members` 在 076 里删了，而它的两条自检仍留在清单里 ——
     * 不跳过就只能删检查（那样老库跑到一半就没人看着），或者把表名硬编码进 SQL 的容错
     * （`count()` 会把「表不存在」报成 error×0）—— 都不对。
     */
    table?: string;
}

const CHECKS: Check[] = [
    {
        id: 'version-table',
        level: 'error',
        // 版本表里缺了代码里的迁移 —— 迁移器自己没跑完（正常路径不可能，所以它是硬错）
        sql: '', // 特殊：走 missingMigrations()，见 runChecks
        detail: '版本表缺少代码里的迁移记录（迁移没跑完）',
    },
    {
        id: 'orphan-tasks',
        level: 'error',
        sql: 'SELECT COUNT(*) AS n FROM tasks t LEFT JOIN entities e ON e.id = t.id WHERE e.id IS NULL',
        detail: 'tasks 有行没有对应的 entities 身份行（域表必须 1:1 挂在实体上）',
    },
    {
        id: 'orphan-projects',
        level: 'error',
        sql: 'SELECT COUNT(*) AS n FROM projects p LEFT JOIN entities e ON e.id = p.id WHERE e.id IS NULL',
        detail: 'projects 有行没有对应的 entities 身份行',
    },
    {
        id: 'dangling-project',
        level: 'error',
        sql: 'SELECT COUNT(*) AS n FROM tasks t LEFT JOIN projects p ON p.id = t.project_id WHERE t.project_id IS NOT NULL AND p.id IS NULL',
        detail: 'tasks.project_id 指向不存在的项目',
    },
    {
        // 2026-12-02：归属从「可缺省字段」改成硬约束。列已经 NOT NULL 了，这条对新建的库
        // 永远返回 0；它挡的是**别的途径**弄出来的空值（手工建表 / 从旧备份恢复 / 绕过
        // 建表语句写进来的行）—— 那种库不该静默启动。
        id: 'task-without-project',
        level: 'error',
        sql: 'SELECT COUNT(*) AS n FROM tasks WHERE project_id IS NULL OR length(project_id) = 0',
        detail: '任务没有所属项目（任务必须有归属：project_id NOT NULL，见 039-task-project-required）',
    },
    {
        id: 'orphan-task-units',
        level: 'error',
        sql: 'SELECT COUNT(*) AS n FROM task_units u LEFT JOIN tasks t ON t.id = u.task_id WHERE t.id IS NULL',
        detail: 'task_units 挂在不存在的任务上',
    },
    {
        id: 'orphan-room-members',
        level: 'error',
        table: 'room_members',
        sql: 'SELECT COUNT(*) AS n FROM room_members m LEFT JOIN entities e ON e.id = m.entity_id WHERE e.id IS NULL',
        detail: 'room_members 挂在不存在的实体上',
    },
    {
        /*
         * 2026-12-09：`bot_profiles` 删了，只剩 `bots` 一张身份表 ——
         * 这条 SQL 以前还 join `bot_profiles`（老库成员存的是 profile id），
         * 现在那张表不存在，join 会直接抛（`count()` 把它记成 error×0）。
         */
        id: 'orphan-room-members-bot',
        level: 'error',
        table: 'room_members',
        sql: `SELECT COUNT(*) AS n FROM room_members m
              LEFT JOIN bots b ON b.id = m.bot_id
              WHERE b.id IS NULL`,
        detail: 'room_members.bot_id 指向不存在的 bot（会渲染出空成员）',
    },
    {
        id: 'orphan-room-entries',
        level: 'error',
        table: 'room_entries',
        sql: 'SELECT COUNT(*) AS n FROM room_entries r LEFT JOIN entities e ON e.id = r.entity_id WHERE e.id IS NULL',
        detail: 'room_entries 挂在不存在的实体上',
    },
    {
        id: 'orphan-entity-items',
        level: 'warn',
        sql: 'SELECT COUNT(*) AS n FROM entity_items i LEFT JOIN entities e ON e.id = i.entity_id WHERE e.id IS NULL',
        detail: 'entity_items 挂在不存在的实体上（记录表无外键；历史调试行会留在这里）',
    },
    {
        // 不数「行数是否相等」：老库里可能先有 entities 行、任务表后建（迁移中途的形态），
        // 那是历史残留而不是错。真正会咬人的是**类型对不上** —— 域表行挂着的身份不是它该有的类型。
        id: 'type-tasks',
        level: 'error',
        sql: "SELECT COUNT(*) AS n FROM tasks t JOIN entities e ON e.id = t.id WHERE e.type <> 'task'",
        detail: 'tasks 的身份行类型不是 task',
    },
    {
        id: 'type-projects',
        level: 'error',
        sql: "SELECT COUNT(*) AS n FROM projects p JOIN entities e ON e.id = p.id WHERE e.type <> 'project'",
        detail: 'projects 的身份行类型不是 project',
    },
    {
        /*
         * 「领域就是 bot」那一行身份（2026-12-10，u235 步 E）：`bots.id` 是外键到 `entities` 的，
         * 新库靠约束就挡住了；这条护的是**绕过写入路径**弄出来的天然缺失（从备份恢复 / 手写 SQL），
         * 以及历史库升级前的状态 —— 一个没有身份的 bot，`events.subject` 挂不上它，
         * 会话也没法回答「我属于哪件事」。
         */
        id: 'bot-without-identity',
        level: 'error',
        sql: 'SELECT COUNT(*) AS n FROM bots b LEFT JOIN entities e ON e.id = b.id WHERE e.id IS NULL',
        detail: 'bot 没有 entities 身份行（领域就是 bot：每个 bot 必须有一行身份）',
    },
    {
        /*
         * u238（`bots.id` 换成领域 id）之后，`domain_id` 这一列没了 —— 归属就是 id 自己。
         * 原来那条「bot 的 domain_id 指向不存在的实体」改成两条更贴形状的：
         *   · 活 bot 的 id 必须能在实体表里找到（`bot-without-identity` 已管，这里管「软删但还挂着」）
         *   · 有领域的 bot（task / project / workflow）必须能在同名领域行里找到自己
         */
        id: 'bot-domain-mismatch',
        level: 'warn',
        sql: `SELECT COUNT(*) AS n FROM bots b
              WHERE b.deleted_at IS NULL AND b.type IN ('task','project','workflow')
                AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = b.id)
                AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.id = b.id)
                AND NOT EXISTS (SELECT 1 FROM flow_runs f WHERE f.id = b.id)`,
        detail: '活 bot 自称属于 task / project / workflow，但同 id 的领域行不存在',
    },
    {
        id: 'conclusion-without-item',
        level: 'warn',
        table: 'room_entries', // 085 之后这张表退役（改名 _v0）⇒ 这条自动跳过
        sql: `SELECT COUNT(*) AS n FROM room_entries re
              WHERE json_extract(re.entry,'$.kind') = 'conclusion'
                AND NOT EXISTS (
                  SELECT 1 FROM entity_items ei
                  WHERE ei.entity_id = re.entity_id
                    AND json_extract(ei.item,'$.id') =
                        'c-' || json_extract(re.entry,'$.turnId') || '-' || json_extract(re.entry,'$.botId')
                )`,
        detail: '结论在 entity_items 里没有对应 item（room_entries 将不再是可重建的派生表；跑 062-conclusion-items）',
    },
    {
        id: 'notify-not-on-item',
        level: 'warn',
        table: 'room_entries',
        sql: `SELECT COUNT(*) AS n FROM room_entries re
              WHERE json_extract(re.entry,'$.notify') IS NOT NULL
                AND json_extract(re.entry,'$.messageId') IS NOT NULL
                AND EXISTS (
                  SELECT 1 FROM entity_items ei
                  WHERE ei.entity_id = re.entity_id
                    AND json_extract(ei.item,'$.id') = json_extract(re.entry,'$.messageId')
                    AND json_extract(ei.item,'$.notify') IS NULL
                )`,
        detail: '机器事件（notify）没落到 item 上（模型会把它读成「用户说的话」；跑 063-notify-into-items）',
    },
    {
        // 2026-12-06：状态从「读取时归一」改成「写入时只认两态」。CHECK 已经在表上，
        // 这条对新建的库永远 0；它挡的是「旧备份恢复 / 手工建表 / 直连 SQL 写进来」的库
        // —— 那种库里留着 todo / doing，UI 一改状态就会把老值当成内容变化写回并被拒。
        id: 'task-status-legacy',
        level: 'error',
        sql: "SELECT COUNT(*) AS n FROM tasks WHERE status NOT IN ('open','closed')",
        detail: "任务状态不是 open / closed（历史三态见 040-task-status-two-states）",
    },
];

/**
 * 跑一条计数 SQL。
 *
 * **查不了 ≠ 通过**（2026-12-06 改）：这里以前 catch 掉返回 0，注释写的是「表还不存在 →
 * 这一项不适用」。可这个函数只在 `applyMigrations` **之后**被调用 —— 那时表一定在，
 * 能抛错的只剩「SQL 写错 / 表被误删 / 库损坏」，而 0 会把它们全部报成「没问题」。
 * 自检的意义就是不信「应该没事」，它自己吞错等于没有自检。
 *
 * 所以改成把错误**抛回去**，由 `verifyDatabase` 记成一条 error（`count` 记 0、原因写 detail）。
 */
function count(db: MigrationRuntime['db'], sql: string): number | { failed: string } {
    try {
        return (db.prepare(sql).get() as { n: number }).n;
    } catch (error) {
        return { failed: (error as Error).message };
    }
}

/**
 * 跑一遍自检，返回**没通过**的项（通过的不返回）。
 *
 * 只读：不修、不清、不加锁。调用方决定是「报错停下」还是「只记一条警告」。
 */
export function verifyDatabase(runtime: MigrationRuntime): VerifyFinding[] {
    const findings: VerifyFinding[] = [];
    /** 表在不在 —— 直接问 sqlite_master，不依赖 `runtime.hasTable`（自检只要求有 db） */
    const tableExists = (name: string): boolean =>
        runtime.db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;
    for (const check of CHECKS) {
        // 表已退役（后来的迁移删了它）⇒ 这条检查不再有意义，跳过而不是报错
        if (check.table !== undefined && !tableExists(check.table)) continue;
        const n = check.id === 'version-table' ? missingMigrations(runtime.db).length : count(runtime.db, check.sql);
        if (typeof n !== 'number') {
            // 自检自己没跑成：按 error 报，别让它悄悄通过（理由见 `count` 的注释）
            findings.push({ check: check.id, level: 'error', count: 0, detail: `${check.detail}（自检查询失败：${n.failed}）` });
            continue;
        }
        if (n > 0) findings.push({ check: check.id, level: check.level, count: n, detail: check.detail });
    }
    return findings;
}

/** 自检结论压成一行（日志 / 迁移事件都只放得下一行） */
export function describeFindings(findings: VerifyFinding[]): string {
    return findings.map((item) => `${item.check}×${String(item.count)}`).join('、');
}
