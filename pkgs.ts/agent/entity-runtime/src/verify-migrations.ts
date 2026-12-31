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
    /**
     * 全表扫描级（成本随历史表体积线性增长，不是 O(1) 索引查询）。
     *
     * 2026-12-20 实测（生产库 2.1GB：`chat_entries` 674MB / `agent_session_messages` 425MB /
     * 两套 FTS 影子表 ~890MB）：FTS 行数对齐两条 COUNT 全扫 ~570ms（热缓存），`orphan-entity-items`
     * 全扫 `chat_entries` ~90ms；冷缓存 + IO 争抢时整组自检把启动拖到 12.3s（`openStore` = 12.3s，
     * 见 `~/.diy/log/app/2026-12-20.log`）。所以没跑迁移的普通启动只跑廉价项，
     * 这类标了 `expensive` 的留给「真有迁移跑过」的那次启动（见 `verifyDatabase` 的 `fullScan`）。
     */
    expensive?: boolean;
}

const CHECKS: Check[] = [
    {
        id: 'version-table',
        level: 'error',
        // 版本表里缺了代码里的迁移 —— 迁移器自己没跑完（正常路径不可能，所以它是硬错）
        sql: '', // 特殊：走 missingMigrations()，见 runChecks
        detail: '版本表缺少代码里的迁移记录（迁移没跑完）',
    },
    /*
     * 原来这里还有 `orphan-tasks` / `orphan-projects`：域表行必须在 `entities` 里有身份行。
     * 2026-12-11（u249）身份表删掉了 —— **域表行就是身份本身**，「没有对应身份」这件事
     * 不再存在，所以两条检查一起退场（不是不查了，是它问的那个东西没有了）。
     */
    {
        id: 'dangling-project',
        level: 'error',
        sql: 'SELECT COUNT(*) AS n FROM work_works t LEFT JOIN work_projects p ON p.id = t.project_id WHERE t.project_id IS NOT NULL AND p.id IS NULL',
        detail: 'work_works.project_id 指向不存在的项目',
    },
    {
        // 2026-12-02：归属从「可缺省字段」改成硬约束。列已经 NOT NULL 了，这条对新建的库
        // 永远返回 0；它挡的是**别的途径**弄出来的空值（手工建表 / 从旧备份恢复 / 绕过
        // 建表语句写进来的行）—— 那种库不该静默启动。
        id: 'work-without-project',
        level: 'error',
        sql: 'SELECT COUNT(*) AS n FROM work_works WHERE project_id IS NULL OR length(project_id) = 0',
        detail: '任务没有所属项目（任务必须有归属：project_id NOT NULL，见 039-task-project-required）',
    },
    {
        id: 'orphan-work-workItems',
        level: 'error',
        sql: 'SELECT COUNT(*) AS n FROM work_items u LEFT JOIN work_works t ON t.id = u.work_id WHERE t.id IS NULL',
        detail: 'work_items 挂在不存在的任务上',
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
              LEFT JOIN agent_bots b ON b.id = m.bot_id
              WHERE b.id IS NULL`,
        detail: 'room_members.bot_id 指向不存在的 bot（会渲染出空成员）',
    },
    {
        id: 'orphan-entity-items',
        level: 'warn',
        expensive: true,
        /*
         * 「这个房存在吗」由**域表**回答（2026-12-11，u249：`entities` 身份表已删）：
         * 任务 / 项目 / 工作流 run 三处都认不出 ⇒ 这批 items 挂在一个已经没有入口的房上。
         * 历史调试行会留在这里（记录表本来就没有外键）。
         */
        sql: `SELECT COUNT(*) AS n FROM chat_entries i
              WHERE NOT EXISTS (SELECT 1 FROM work_works t WHERE t.id = i.chat_id)
                AND NOT EXISTS (SELECT 1 FROM work_projects p WHERE p.id = i.chat_id)`,
        detail: 'entity_items 挂在不存在的房上（记录表无外键；历史调试行会留在这里）',
    },
    {
        id: 'orphan-artifacts',
        level: 'warn',
        sql: `SELECT COUNT(*) AS n FROM work_artifacts a
              WHERE NOT EXISTS (SELECT 1 FROM work_works t WHERE t.id = a.chat_id)
                AND NOT EXISTS (SELECT 1 FROM work_projects p WHERE p.id = a.chat_id)`,
        detail: 'work_artifacts 挂在不存在的工作室（任务 / 项目）上（记录表无外键；历史调试行会留在这里）',
    },
    {
        /*
         * 2026-12-16（#11）：bot id 与领域 id 脱钩 —— 归属看 `bots.domain_id`（不再是同值 id）。
         * 活 bot（task / project）必须有一个能对上的领域行；`domain_id` 空也算不匹配。
         */
        id: 'bot-domain-mismatch',
        level: 'warn',
        sql: `SELECT COUNT(*) AS n FROM agent_bots b
              WHERE b.deleted_at IS NULL AND b.type IN ('task','project')
                AND (b.domain_id IS NULL
                     OR (NOT EXISTS (SELECT 1 FROM work_works t WHERE t.id = b.domain_id)
                         AND NOT EXISTS (SELECT 1 FROM work_projects p WHERE p.id = b.domain_id)))`,
        detail: '活 bot 自称属于 task / project，但 domain_id 指不到对应的领域行（或 domain_id 为空）',
    },
    {
        /*
         * 脱钩的另一半：`bots.id` 不应该再与任何领域 id 同值（旧形态 B 的痕迹）。
         * 新 bot 拿自己的 UUIDv7，撞上任务/项目 id 说明有路径还在拿领域 id 当 bot id 用。
         */
        id: 'bot-id-collides-domain',
        level: 'warn',
        sql: `SELECT COUNT(*) AS n FROM agent_bots b
              WHERE EXISTS (SELECT 1 FROM work_works t WHERE t.id = b.id)
                 OR EXISTS (SELECT 1 FROM work_projects p WHERE p.id = b.id)`,
        detail: 'bots.id 与 task / project 的 id 同值（脱钩之后不该再出现；有代码还在拿领域 id 当 bot id）',
    },
    {
        // 迁移 156（Work #256 u3）：project bot 必须绑定目录（root_dir 非空）
        id: 'project-bot-no-root-dir',
        level: 'error',
        table: 'agent_bots',
        sql: "SELECT COUNT(*) AS n FROM agent_bots WHERE type = 'project' AND (root_dir IS NULL OR length(trim(root_dir)) = 0)",
        detail: 'project bot 没有绑定目录（root_dir 必须非空；project bot 必须绑定目录，迁移 156）',
    },
    {
        // 迁移 162（Work #281）：当前执行者 1:1 —— work_works.worker_bot_id 必须指一个 type='worker' 的 bot
        id: 'worker-bot-invalid',
        level: 'error',
        table: 'work_works',
        sql: `SELECT COUNT(*) AS n FROM work_works w
                LEFT JOIN agent_bots b ON b.id = w.worker_bot_id
               WHERE w.worker_bot_id IS NOT NULL AND (b.id IS NULL OR b.type <> 'worker')`,
        detail: 'Work 当前执行者的 worker_bot_id 缺失或不是 worker type（worker bot 与 Work 执行者 1:1）',
    },
    {
        id: 'worker-bot-without-work',
        level: 'warn',
        table: 'work_works',
        sql: `SELECT COUNT(*) AS n FROM agent_bots b
               WHERE b.type = 'worker'
                 AND NOT EXISTS (SELECT 1 FROM work_works w WHERE w.worker_bot_id = b.id)
                 AND NOT EXISTS (
                   SELECT 1 FROM work_events e
                   WHERE (e.kind = 'worker_assigned' AND json_extract(e.data, '$.workerBotId') = b.id)
                      OR (e.kind = 'executor_changed' AND json_extract(e.data, '$.to') = b.id)
                 )`,
        detail: 'worker bot 没有对应的 Work 执行记录（当前执行者列 / work_events 都查不到；历史遗留 / 手工改库）',
    },
    {
        id: 'conclusion-without-item',
        level: 'warn',
        table: 'room_entries', // 085 之后这张表退役（改名 _v0）⇒ 这条自动跳过
        sql: `SELECT COUNT(*) AS n FROM room_entries re
              WHERE json_extract(re.entry,'$.kind') = 'conclusion'
                AND NOT EXISTS (
                  SELECT 1 FROM chat_entries ei
                  WHERE ei.chat_id = re.entity_id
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
                  SELECT 1 FROM chat_entries ei
                  WHERE ei.chat_id = re.entity_id
                    AND json_extract(ei.item,'$.id') = json_extract(re.entry,'$.messageId')
                    AND json_extract(ei.item,'$.notify') IS NULL
                )`,
        detail: '机器事件（notify）没落到 item 上（模型会把它读成「用户说的话」；跑 063-notify-into-items）',
    },
    {
        // 2026-12-06：状态从「读取时归一」改成「写入时只认两态」。CHECK 已经在表上，
        // 这条对新建的库永远 0；它挡的是「旧备份恢复 / 手工建表 / 直连 SQL 写进来」的库
        // —— 那种库里留着 todo / doing，UI 一改状态就会把老值当成内容变化写回并被拒。
        id: 'work-status-legacy',
        level: 'error',
        sql: "SELECT COUNT(*) AS n FROM work_works WHERE status NOT IN ('open','closed')",
        detail: "任务状态不是 open / closed（历史三态见 040-task-status-two-states）",
    },
    {
        /*
         * 2026-12-20（批 21 u37）：历史检索索引（128/129）的迁移后自检 —— 「步骤 done」不等于数据填了。
         *
         * 128 当年只建 schema，`search_text` 的回填被推给启动后台（自检没有对应项 —— 这就是
         * 「schema 到了、数据没填，照样记 done」的假 done 漏网模式）；后台回填已删（130），
         * 写入路径自带 `search_text`。这三条挡住 NULL 行（漏填 / 绕过写入路径直插）。
         *
         * 查询走 129 的 `WHERE search_text IS NULL` 部分索引（空索引）—— O(1)，不会变成全表扫。
         */
        id: 'history-search-text-missing-chat',
        level: 'error',
        table: 'chat_entries',
        sql: 'SELECT COUNT(*) AS n FROM chat_entries WHERE search_text IS NULL',
        detail: 'chat_entries.search_text 有 NULL 行（历史检索索引没填：回填已删，写入路径该现算）',
    },
    {
        id: 'history-search-text-missing-session',
        level: 'error',
        table: 'agent_session_messages',
        sql: 'SELECT COUNT(*) AS n FROM agent_session_messages WHERE search_text IS NULL',
        detail: 'agent_session_messages.search_text 有 NULL 行（历史检索索引没填）',
    },
    {
        id: 'history-search-text-missing-journal',
        level: 'error',
        table: 'work_journal',
        sql: 'SELECT COUNT(*) AS n FROM work_journal WHERE search_text IS NULL',
        detail: 'work_journal.search_text 有 NULL 行（历史检索索引没填）',
    },
    {
        /* FTS 虚表 ↔ 源表对齐：触发器同步（INSERT / UPDATE search_text / DELETE）失步时行数对不上 */
        id: 'history-fts-count-mismatch-chat',
        level: 'error',
        expensive: true,
        table: 'chat_entries_fts',
        sql: 'SELECT ABS((SELECT COUNT(*) FROM chat_entries) - (SELECT COUNT(*) FROM chat_entries_fts)) AS n',
        detail: 'chat_entries 与 chat_entries_fts 行数不一致（FTS 触发器没同步：缺行或孤儿行）',
    },
    {
        id: 'history-fts-count-mismatch-session',
        level: 'error',
        expensive: true,
        table: 'agent_session_messages_fts',
        sql: 'SELECT ABS((SELECT COUNT(*) FROM agent_session_messages) - (SELECT COUNT(*) FROM agent_session_messages_fts)) AS n',
        detail: 'agent_session_messages 与 agent_session_messages_fts 行数不一致（FTS 触发器没同步）',
    },
    {
        id: 'history-fts-count-mismatch-journal',
        level: 'error',
        expensive: true,
        table: 'work_journal_fts',
        sql: 'SELECT ABS((SELECT COUNT(*) FROM work_journal) - (SELECT COUNT(*) FROM work_journal_fts)) AS n',
        detail: 'work_journal 与 work_journal_fts 行数不一致（FTS 触发器没同步）',
    },
    {
        id: 'history-index-state-stale',
        level: 'error',
        table: 'agent_history_index_state',
        sql: "SELECT COUNT(*) AS n FROM agent_history_index_state WHERE state <> 'indexed'",
        detail: 'agent_history_index_state 还有 pending / partial / failed 行（回填已删（130），状态该全为 indexed）',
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

/** 自检的口径：`fullScan` 缺省 true（迁移后自检要全量）；普通启动可传 false 跳过 `expensive` 项 */
export interface VerifyOptions {
    /** false = 只跑走索引的廉价项，跳过全表扫描项（2026-12-20：大库普通启动 12s 的根因） */
    fullScan?: boolean;
}

/**
 * 跑一遍自检，返回**没通过**的项（通过的不返回）。
 *
 * 只读：不修、不清、不加锁。调用方决定是「报错停下」还是「只记一条警告」。
 */
export function verifyDatabase(runtime: MigrationRuntime, options: VerifyOptions = {}): VerifyFinding[] {
    const findings: VerifyFinding[] = [];
    const fullScan = options.fullScan !== false;
    /** 表在不在 —— 直接问 sqlite_master，不依赖 `runtime.hasTable`（自检只要求有 db） */
    const tableExists = (name: string): boolean =>
        runtime.db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;
    for (const check of CHECKS) {
        // 全表扫描项：只在全量口径（迁移后）跑 —— 普通启动读 1~2GB 不值当
        if (check.expensive === true && !fullScan) continue;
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
