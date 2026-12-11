import type { Migration } from './types.js';

/**
 * `bots.id` 改成**领域 id**（共享主键）+ 引用全量重写（2026-12-10，u238）。
 *
 * ## 为什么
 *
 * 用户裁「走 B」：bots 是各领域类型的**父表**，子表主键与父表**同值**（class-table inheritance
 * 的标准形态，JPA `@Inheritance(JOINED)` 那一路）。判据一句话：**被引用的那个 id 本来就是领域 id**
 * —— 于是 `bots.id = 领域 id` 之后，`tasks` / `projects` / `flow_runs` 用同值主键直接 JOIN，
 * 系统里不再有第二种身份。
 *
 * 走 A（另加一列 `bot_id` 指针）也能跑，但那又多一份要同步的真源 —— 正是 `room_members` 那类 bug 的来源。
 *
 * ## 做什么（六步，顺序不能变）
 *
 * 1. 算出映射：`bot-<...>` → 领域 id（生产 83 个里 82 个恰好是 `bot-<domain_id>`；没有 domain 的
 *    软删 bot 不映射、原地保留）
 * 2. **全量重写引用**（用户 2026-12-10：「全量重写」）：
 *    `entity_items.item`（95k 行，`author.id` 88195 处、`source.botId` 38060 处）、
 *    `events.data`（`botId` 3611 处、`ask.request.owner` 477 处）、
 *    `deliveries.bot_id`（3414 行）、`flow_runs.bots`（12 行）
 * 3. 重建 `bots`：`id` 换领域 id、`domain_type` → `type`、删 `domain_id`
 * 4. `entities` 里 type=bot 的行合进领域身份行（同一 id 一行，`type` 取领域类型）
 * 5. 会话文件改名（`bot-<old>.jsonl` → `<new>.jsonl`）
 * 6. 自检改写见 `verify-migrations.ts`
 *
 * ## 为什么不重写会话正文
 *
 * 会话 `.jsonl` 里 bot id 只出现在**对话正文**（工具输出、旧结论）里 —— 那是当年的原话，
 * 改了就是改写历史文本。文件名是**引用**（按 botId 索引），所以改名；正文不动。
 */
export const migration: Migration = {
    id: 'bot-parent',
    title: 'bots.id 换成领域 id（共享主键）+ 引用全量重写',
    plan: {
        from: '`bots.id` 是 `bot-<uuid>`，与领域 id 两套；归属靠 `domain_type + domain_id` 这一对来查',
        to: '`bots.id` **就是领域 id**（一个 id 贯穿身份 / bot / 领域）；`tasks` / `projects` 主键同值外键回 `bots`',
        note: '引用全量重写（items / events / deliveries / flow_runs.bots）+ 会话文件改名；会话正文不改',
        detail: (rt): string => {
            if (!rt.hasTable('bots')) return '这个库没有 bots';
            if (!rt.columns('bots').has('domain_id')) return '已经做过（bots.id 就是领域 id）';
            const total = rt.db.prepare('SELECT COUNT(*) AS n FROM bots').get() as { n: number };
            const renamable = rt.db
                .prepare('SELECT COUNT(*) AS n FROM bots WHERE domain_id IS NOT NULL AND id = ? || domain_id')
                .get('bot-') as { n: number };
            const items = rt.hasTable('entity_items')
                ? (rt.db.prepare('SELECT COUNT(*) AS n FROM entity_items').get() as { n: number }).n
                : 0;
            return `${String(total.n)} 个 bot（${String(renamable.n)} 个可机械换名）；要重写的条目 ${String(items)} 行`;
        },
    },
    done: (rt): boolean => {
        if (!rt.hasTable('bots')) return true;
        const row = rt.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='bots'").get() as
            | { sql: string | null }
            | undefined;
        const sql = row?.sql ?? '';
        // 新形状：没有 domain_type / domain_id，且有 type 列
        return !sql.includes('domain_id') && !sql.includes('domain_type') && sql.includes('type');
    },
    up: (rt): void => {
        const { db } = rt;
        if (!rt.hasTable('bots')) return;

        /*
         * bot id 的形状固定 `bot-<uuid>`（生产 82/83 是 `bot-<domain_id>`，剩下 1 个是旧遗留）。
         * 用一条正则扫文本，而不是 83 轮 `split/join` —— 后者在 95k 行条目上要跑几十秒。
         */
        const BOT_ID = /bot-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

        rt.transaction(() => {
            // ── 1. 映射 ──────────────────────────────────────────────────────────
            const rows = db.prepare('SELECT id, domain_type, domain_id FROM bots').all() as Array<{
                id: string;
                domain_type: string;
                domain_id: string | null;
            }>;
            const rename = new Map<string, string>();
            for (const row of rows) {
                const domain = row.domain_id;
                if (typeof domain === 'string' && domain !== '' && domain !== row.id) rename.set(row.id, domain);
            }
            const rewrite = (text: string): string =>
                rename.size === 0
                    ? text
                    : text.replace(BOT_ID, (found) => rename.get(found) ?? found);

            // ── 2. 全量重写引用 ─────────────────────────────────────────────────
            let itemsChanged = 0;
            if (rt.hasTable('entity_items')) {
                const items = db.prepare('SELECT seq, item FROM entity_items').all() as Array<{
                    seq: number;
                    item: string;
                }>;
                const update = db.prepare('UPDATE entity_items SET item = ? WHERE seq = ?');
                for (const row of items) {
                    const next = rewrite(row.item);
                    if (next === row.item) continue;
                    update.run(next, row.seq);
                    itemsChanged += 1;
                }
            }
            let eventsChanged = 0;
            {
                const events = db.prepare('SELECT seq, data FROM events').all() as Array<{ seq: number; data: string }>;
                const update = db.prepare('UPDATE events SET data = ? WHERE seq = ?');
                for (const row of events) {
                    const next = rewrite(row.data);
                    if (next === row.data) continue;
                    update.run(next, row.seq);
                    eventsChanged += 1;
                }
            }
            let deliveriesChanged = 0;
            if (rt.hasTable('deliveries')) {
                const update = db.prepare('UPDATE deliveries SET bot_id = ? WHERE bot_id = ?');
                for (const [from, to] of rename) deliveriesChanged += Number(update.run(to, from).changes);
            }
            let flowsChanged = 0;
            if (rt.hasTable('flow_runs')) {
                const flows = db.prepare('SELECT id, bots FROM flow_runs').all() as Array<{
                    id: string;
                    bots: string;
                }>;
                const update = db.prepare('UPDATE flow_runs SET bots = ? WHERE id = ?');
                for (const row of flows) {
                    const next = rewrite(row.bots);
                    if (next === row.bots) continue;
                    update.run(next, row.id);
                    flowsChanged += 1;
                }
            }

            /*
             * 1b. 换名后的 bot **必须有身份行**：`bots.id REFERENCES entities(id)`。
             *
             * 领域行（task / project）本来就有一行身份，`INSERT OR IGNORE` 不会动它；
             * 工作流阶段 bot（id = `<runId>:<stage>`）与没有领域的 bot 没有身份行，这里补。
             */
            const insertIdentity = db.prepare('INSERT OR IGNORE INTO entities (id, type, created_at) VALUES (?,?,?)');
            for (const row of rows) {
                const newId = rename.get(row.id) ?? row.id;
                if (newId === row.id) continue;
                // 身份行的 type 取领域类型（与 `ensureBot` 同口径）——领域行已有的不会被覆盖
                insertIdentity.run(newId, row.domain_type, Date.now());
            }

            // ── 3. 重建 bots：id 换领域 id，`domain_type` → `type`，删 `domain_id` ──
            db.exec(`
                CREATE TABLE bots_new (
                    id               TEXT PRIMARY KEY REFERENCES entities(id) ON DELETE CASCADE,
                    type             TEXT NOT NULL,
                    created_at       INTEGER NOT NULL,
                    model_key        TEXT,
                    deleted_at       INTEGER,
                    color            TEXT,
                    instructions     TEXT,
                    reasoning_effort TEXT
                );
            `);
            const insertBot = db.prepare(
                'INSERT OR REPLACE INTO bots_new (id, type, created_at, model_key, deleted_at, color, instructions, reasoning_effort) ' +
                    'VALUES (?,?,?,?,?,?,?,?)',
            );
            const full = db
                .prepare(
                    'SELECT id, domain_type, domain_id, created_at, model_key, deleted_at, color, instructions, reasoning_effort FROM bots',
                )
                .all() as Array<Record<string, unknown>>;
            /*
             * 同一领域两条 bot 行（老库里可能存在：一个是 `bot-<domain>`、一个是随机 id）——
             * `INSERT OR IGNORE` 保留**先插进来的**那条；冲突信息记进日志，不静默吞。
             */
            let merged = 0;
            let dropped = 0;
            for (const row of full) {
                const oldId = String(row['id']);
                const newId = rename.get(oldId) ?? oldId;
                const stats = insertBot.run(
                    newId,
                    String(row['domain_type']),
                    Number(row['created_at']),
                    row['model_key'] === null || row['model_key'] === undefined ? null : String(row['model_key']),
                    row['deleted_at'] === null || row['deleted_at'] === undefined ? null : Number(row['deleted_at']),
                    row['color'] === null || row['color'] === undefined ? null : String(row['color']),
                    row['instructions'] === null || row['instructions'] === undefined
                        ? null
                        : String(row['instructions']),
                    row['reasoning_effort'] === null || row['reasoning_effort'] === undefined
                        ? null
                        : String(row['reasoning_effort']),
                );
                if (Number(stats.changes) === 0) dropped += 1;
                else merged += 1;
            }
            db.exec('DROP TABLE bots; ALTER TABLE bots_new RENAME TO bots;');

            // ── 4. entities：bot 身份行合进领域身份行 ────────────────────────────
            const removedEntities = db
                .prepare(
                    "DELETE FROM entities WHERE type = 'bot' AND NOT EXISTS (SELECT 1 FROM bots b WHERE b.id = entities.id)",
                )
                .run();

            /*
             * ── 5.（不做）tasks / projects 的父指针 ──────────────────────────────
             *
             * 原计划把它们的外键从 `entities(id)` 改成 `bots(id)`。**实测放弃**：
             * SQLite 的 DROP TABLE 父表会按 `ON DELETE CASCADE` **立刻清掉子表行**，
             * 而迁移器把整个 up() 包在事务里 —— 事务内 `PRAGMA foreign_keys=OFF` 是空操作，
             * 关不掉（第一次跑就把 72 个任务清空了，靠生产副本才发现）。
             *
             * 而且这一步本来就不是 B 的要点：**同值**已经成立（`bots.id` 就是领域 id），
             * 外键指向 `entities` 还是 `bots` 只影响「谁保证存在性」—— 两者同 id、同一张身份表在，
             * 收益是零，风险是把库清空。将来真需要收紧，单独开一条能关外键的迁移再做。
             */

            // ── 6. 会话文件改名（引用改，正文不改）──────────────────────────────
            let renamedFiles = 0;
            for (const [from, to] of rename) {
                const stats = rt.sessionStorage.renameBotId?.(from, to);
                if (stats !== undefined) renamedFiles += stats.renamed;
            }

            rt.log(
                `bot-parent：换名 ${String(rename.size)} 个 bot；重写 条目 ${String(itemsChanged)} 行 / 事件 ${String(eventsChanged)} 行 / ` +
                    `投递 ${String(deliveriesChanged)} 行 / 工作流 ${String(flowsChanged)} 行；合并身份 ${String(merged)} 行、清掉 ${String(removedEntities.changes)} 行旧 bot 身份；` +
                    `会话文件改名 ${String(renamedFiles)} 个` + (dropped === 0 ? '' : `；同领域重复的 bot 行并掉了 ${String(dropped)} 条`),
            );
        });
    },
};
