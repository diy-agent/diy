import type { Migration } from './types.js';

/**
 * 会话与投递改用**实例** bot id（`bot-<领域 id>`），2026-11-29。
 *
 * 028 建了 `bots` 表之后，`botId` 的语义要从「profile id」换成「bots.id」：
 * 一个任务一个 bot 才真正生效。但两个方向的存量必须一起改，否则一半新一半旧：
 *
 *   · **会话文件名**：`sessions/<room>__<profile>.jsonl` → `<room>__bot-<domain>.jsonl`
 *     只改库不改文件 = 新 bot 读不到旧会话（bot 失忆）
 *   · **`deliveries.bot_id`**：存的是收件人。留在 profile id 上 = 切完之后投递找不到人
 *
 * **历史消息一个字不改**：`entity_items` 的 `author.id` 记的是当时那个 bot，
 * 历史上是谁就是谁。UI 侧由 `profileOfBot()` 统一反查，两种 id 都能解析。
 *
 * 幂等：新文件已存在就跳过（保留 turn 大的那份，见 `renameSessionJournalInRoom`）；
 * `deliveries` 用 UPDATE 条件命中，跑第二遍不会重复改。
 *
 * ## ⚠️ 这次踩的坑（上线后生产库进不去，由 opencode 修，2026-11-29）
 *
 * 本迁移把 `botId` 从「profile id」换成了「实例 id」，但当时**只改了「派生成员」那一侧**，
 * 其余「拿 botId 去查 profile」的地方全漏了。生产库上的实际后果：
 *
 *   · **房间身份表**仍只按 profile 解析 → `members()` 全空 → 发消息直接报 `room has no bot`
 *   · **`bots.rows` / UI 的 bots 表**按 profile id 建 → 名字退化成裸 id、@ 补全漏人
 *   · **迁移自检**仍拿 `room_members.bot_id` 去查 `bot_profiles` → 51 个实例成员被判孤儿，
 *     重启被 `migration/verify-failed` 拦下 —— **库根本进不去**
 *
 * 更阴的是：**单测全绿**。因为测试里「派生成员」和「解析侧」用的是同一套夹具，
 * 两侧恰好一致，看不出撕裂；真库上存量数据才是分裂的。
 *
 * ## 记下来的经验（下次做语义切换类迁移照这个走）
 *
 * 1. **先列全解析点，再动手**：`rg "=== *botId|profileOf|botOfProfile|botProfiles\.find"`
 *    把所有「拿 id 查实体」的地方找出来 —— 服务端身份表 / UI 投射 / 自检 / 投递 / 会话路径，
 *    一个都不能凭印象说「那儿不用改」
 * 2. **老库必须能兜底**：解析函数（这里就是 `profileOfBot` / `botOfInstance`）两种 id 都认，
 *    否则迁移只跑一半就是全站不可用
 * 3. **验证要过真库副本**：`迁移 → 起服务 → 进房间 → 发消息 → 看自检`，五步缺一不可；
 *    单测证明不了存量数据能解析
 * 4. **自检的判据要跟着语义一起改**：`verify-migrations` 里按 profile 查的孤儿判定，
 *    在语义切换后必须改成「profile ∪ bots」—— 否则迁移成功反而把库锁死
 */
export const migration: Migration = {
    id: 'bot-id-semantics',
    title: '会话与投递改用实例 bot id',
    plan: {
        from: '会话键 / 投递 bot_id = profile id（一个 profile 服务多个房间）',
        to: '会话键 / 投递 bot_id = bot-<领域 id>（一个领域一个）',
        note: '历史消息 author 不动；UI 用 profileOfBot 反查',
        rows: (rt) => {
            if (!rt.hasTable('bots')) return -1;
            // 079 之后没有这两列（bot id 就是领域 id），这条统计无从查起
            if (!rt.columns('bots').has('domain_type')) return -1;
            const row = rt.db
                .prepare("SELECT COUNT(*) AS n FROM bots WHERE domain_type IN ('task','project') AND domain_id IS NOT NULL")
                .get() as { n: number };
            return row.n;
        },
    },
    done: (rt) => {
        if (!rt.hasTable('bots') || !rt.hasTable('deliveries')) return true;
        /*
         * 2026-12-09：`profile_id` 列被 064 删掉了 —— 那之后这条判据无从查起，
         * 而且**语义上已经完成**（没有 profile 就没有「投递仍写 profile id」这回事）。
         * 不判列在不在的话，每次启动调一遍 done() 都会抛 `no such column: b.profile_id`。
         */
        if (!rt.columns('bots').has('profile_id')) return true;
        // 还有「投递收件人仍写着 profile id」的就说明没改完
        const row = rt.db
            .prepare(
                `SELECT COUNT(*) AS n FROM deliveries d
                 JOIN bots b ON b.domain_id = d.entity_id
                 WHERE b.domain_type IN ('task','project') AND d.bot_id = b.profile_id`,
            )
            .get() as { n: number };
        return row.n === 0;
    },
    up: (rt) => {
        if (!rt.hasTable('bots')) return;
        if (!rt.columns('bots').has('profile_id')) return; // 064 之后没有这一列，也就没什么可搬的
        const bots = rt.db
            .prepare(
                `SELECT id, profile_id, domain_id FROM bots
                 WHERE domain_type IN ('task','project') AND domain_id IS NOT NULL`,
            )
            .all() as Array<{ id: string; profile_id: string; domain_id: string }>;

        let renamed = 0;
        let retargeted = 0;
        const updateDeliveries = rt.db.prepare(
            'UPDATE deliveries SET bot_id = ? WHERE entity_id = ? AND bot_id = ?',
        );
        for (const bot of bots) {
            // 1) 会话文件：按房间改（一个 profile 服务多间房，每间的新 id 各不相同）
            const moved = rt.sessionStorage.renameBotKeyInRoom(bot.domain_id, bot.profile_id, bot.id);
            renamed += moved.renamed;
            // 2) 投递：同一房间内，收件人从 profile id 换成实例 id
            const changed = updateDeliveries.run(bot.id, bot.domain_id, bot.profile_id);
            retargeted += Number(changed.changes);
        }
        rt.log(`bot-id：会话文件改名 ${String(renamed)} 个、投递改收件人 ${String(retargeted)} 行`);
    },
};
