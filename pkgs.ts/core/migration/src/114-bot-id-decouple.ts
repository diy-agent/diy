import { randomBytes } from 'node:crypto';

import { checksumOf } from './checksums.js';
import type { Migration } from './types.js';

/**
 * Bot ID 脱钩：`bots.id` 与 Task / Project ID 解耦（2026-12-16，账本 #11）。
 *
 * ## 为什么
 *
 * 079 的 B 形态让 `bots.id` = 领域 id（共享主键）。后果：一房只能有一个 bot（两行撞主键）、
 * 生命周期绑死、`entity_id` 既指领域又指 bot。这一条把 bot 自己的 id 独立出来：
 * `bots.id` 换成新的 UUIDv7，`bots.domain_id` 指向所属领域。
 *
 * ## 用户 2026-12-16 定的三条
 *
 * 1. 新 id 形状：**裸 UUIDv7**（与 `entity-runtime/src/id.ts::newEntityId` 同形，无前缀）；
 * 2. 历史引用：**全量重写**；
 * 3. `bot-global` 与软删孤儿 bot：**全部换新 id**。
 *
 * ## 做什么
 *
 * 1. 映射：**所有** bots 行旧 id → 新 UUIDv7；`bots.domain_id` 记旧 id（`global` 行 NULL）。
 *    ⚠️ 旧 id 就是任务/项目的 id（如 `task-mwh80b5n`、`proj:diy`），所以**不能**像 079 那样
 *    用正则扫全文 —— 正文里提到任务号是正常内容，盲换会把消息改坏。只改**结构化字段**：
 *    `author.id`（role=bot）/ `source.botId` / `target.members[]` / `data.botId` / `origin.botId`。
 *    工具参数 / 结果里回显的旧 id 是历史原话，不动。
 * 2. 活状态列：`deliveries.bot_id`、`turns.bot_id`、`bot_messages.from_bot_id`（直接改）；
 *    `bot_messages.bot_id` / `bot_session_state.bot_id` / 会话文件 → `sessionStorage.renameBotId`
 *    （同一个接口 079 用过：行跟着搬 + 文件改名，正文不动）。
 * 3. `bots` 加 `domain_id` 列（回填 = 旧 id）+ 唯一索引 `bots_domain`（一房一 bot 的硬约束，
 *    部分索引 WHERE domain_id IS NOT NULL）+ `id` 换新。
 *
 * ## 换不掉的
 *
 * `deliveries.bot_id` / `turns.bot_id` / `bot_messages.bot_id` 里有一批**孤儿旧 id**
 * （`bot-<短名>` 旧式、下划线旧名 `proj_diy` / `task_t-001`），它们在 `bots` 里没有对应行
 * → 没有映射目标，原样保留，日志里报数。
 */
export const migration: Migration = {
    id: 'bot-id-decouple',
    title: 'bots.id 与领域 id 脱钩：bot 拿自己的 UUIDv7，domain_id 指回任务/项目',
    plan: {
        from: '`bots.id` = 领域 id（`tasks.id` / `projects.id` 共享主键）',
        to: '`bots.id` = 裸 UUIDv7；`bots.domain_id` = 所属任务/项目 id（global 为 NULL）',
        note: '全量重写 bot 引用（活状态列 + entity_items 结构化字段 + 会话文件改名）；孤儿旧 id 保留并报数',
        detail: (rt): string => {
            if (!rt.hasTable('bots')) return '这个库没有 bots';
            if (rt.columns('bots').has('domain_id')) return '已经做过（bots 有 domain_id 列）';
            const total = rt.db.prepare('SELECT COUNT(*) AS n FROM bots').get() as { n: number };
            const items = rt.hasTable('entity_items')
                ? (rt.db.prepare('SELECT COUNT(*) AS n FROM entity_items').get() as { n: number }).n
                : 0;
            return `${String(total.n)} 个 bot 要换新 id；entity_items 逐行检查 ${String(items)} 行（只改结构化字段）`;
        },
    },
    done: (rt): boolean => {
        if (!rt.hasTable('bots')) return true;
        // 新形状：有 domain_id 列
        return rt.columns('bots').has('domain_id');
    },
    up: (rt): void => {
        const { db } = rt;
        if (!rt.hasTable('bots')) return;

        /** 裸 UUIDv7（RFC 9562）：时间放前 48 位，同形于 entity-runtime 的 newEntityId */
        const uuidv7 = (): string => {
            const bytes = randomBytes(16);
            bytes.writeUIntBE(Date.now(), 0, 6);
            bytes[6] = 0x70 | (bytes[6]! & 0x0f); // version 7
            bytes[8] = 0x80 | (bytes[8]! & 0x3f); // variant 10xx
            const hex = bytes.toString('hex');
            return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
        };

        rt.transaction(() => {
            // ── 1. 映射：所有 bots 行旧 id → 新 UUIDv7 ────────────────────────────
            const rows = db.prepare('SELECT id, type FROM bots').all() as Array<{ id: string; type: string }>;
            const rename = new Map<string, string>();
            const domainOf = new Map<string, string | null>();
            const taken = new Set<string>(rows.map((row) => row.id));
            const freshId = (): string => {
                for (;;) {
                    const candidate = uuidv7();
                    if (!taken.has(candidate)) {
                        taken.add(candidate);
                        return candidate;
                    }
                }
            };
            for (const row of rows) {
                rename.set(row.id, freshId());
                domainOf.set(row.id, row.type === 'global' ? null : row.id);
            }

            // ── 2. 活状态列：deliveries / turns / bot_messages.from_bot_id ────────
            let deliveriesChanged = 0;
            if (rt.hasTable('deliveries')) {
                const update = db.prepare('UPDATE deliveries SET bot_id = ? WHERE bot_id = ?');
                for (const [from, to] of rename) deliveriesChanged += Number(update.run(to, from).changes);
            }
            let turnsChanged = 0;
            if (rt.hasTable('turns')) {
                const update = db.prepare('UPDATE turns SET bot_id = ? WHERE bot_id = ?');
                for (const [from, to] of rename) turnsChanged += Number(update.run(to, from).changes);
            }
            let fromBotChanged = 0;
            if (rt.hasTable('bot_messages') && rt.columns('bot_messages').has('from_bot_id')) {
                const update = db.prepare('UPDATE bot_messages SET from_bot_id = ? WHERE from_bot_id = ?');
                for (const [from, to] of rename) fromBotChanged += Number(update.run(to, from).changes);
            }

            // ── 3. entity_items：只改结构化字段（旧 id = 领域 id，不能盲扫正文）────
            let itemsChanged = 0;
            if (rt.hasTable('entity_items')) {
                /** 文本里有没有任何一个旧 bot id（快速预筛：绝大多数行不含） */
                const mayHit = (text: string): boolean => {
                    for (const from of rename.keys()) if (text.includes(from)) return true;
                    return false;
                };
                const update = db.prepare('UPDATE entity_items SET item = ? WHERE seq = ?');
                const items = db.prepare('SELECT seq, item FROM entity_items').all() as Array<{
                    seq: number;
                    item: string;
                }>;
                for (const row of items) {
                    if (!mayHit(row.item)) continue;
                    const next = rewriteItem(row.item, rename);
                    if (next === undefined || next === row.item) continue;
                    update.run(next, row.seq);
                    itemsChanged += 1;
                }
            }

            // ── 4. bots：加 domain_id、建唯一索引、id 换新 ────────────────────────
            db.exec('ALTER TABLE bots ADD COLUMN domain_id TEXT');
            db.exec('CREATE UNIQUE INDEX IF NOT EXISTS bots_domain ON bots(domain_id) WHERE domain_id IS NOT NULL');
            const updateBot = db.prepare('UPDATE bots SET domain_id = ?, id = ? WHERE id = ?');
            for (const [oldId, newId] of rename) {
                updateBot.run(domainOf.get(oldId) ?? null, newId, oldId);
            }

            // ── 5. bot 上下文行（bot_messages.bot_id / bot_session_state）与会话文件 ──
            // 同一个接口（079 用过）：行跟着搬 + `sessions/<id>.jsonl` 改名；正文不改
            let filesRenamed = 0;
            for (const [from, to] of rename) {
                const stats = rt.sessionStorage.renameBotId?.(from, to);
                if (stats !== undefined) filesRenamed += stats.renamed;
            }

            /*
             * 顺手对齐 077 的记账指纹：同一批里只改了 077 的**只读 detail**（`domain_id` 列
             * 在 114 里又回来了，它的旧守卫会去查已删的 `entities` 表）—— `up()` 没变，
             * 但不更新的话已记账的库上会报「跑过之后被改过」的假警。
             */
            const newChecksum = checksumOf('bot-identity');
            if (newChecksum !== undefined) {
                db.prepare("UPDATE schema_migrations SET checksum = ? WHERE id = 'bot-identity' AND checksum IS NOT NULL").run(
                    newChecksum,
                );
            }

            rt.log(
                `bot-id-decouple：换 ${String(rename.size)} 个 bot 的新 id；重写 投递 ${String(deliveriesChanged)} 行 / ` +
                    `轮次 ${String(turnsChanged)} 行 / from_bot_id ${String(fromBotChanged)} 行 / 条目 ${String(itemsChanged)} 行；` +
                    `会话文件改名 ${String(filesRenamed)} 个`,
            );
        });
    },
};

/**
 * 把一条 `entity_items.item` 里的 **bot id 引用** 换成新 id。
 *
 * 只动**协议里含义就是 bot id** 的字段（见文件头）；其余文本（正文 / 工具参数 / 工具结果 / 标题）
 * 一概不碰 —— 旧 id 与任务 id 同形，盲换会改坏历史消息。返回 undefined = 没变。
 */
function rewriteItem(raw: string, rename: Map<string, string>): string | undefined {
    let item: unknown;
    try {
        item = JSON.parse(raw);
    } catch {
        return undefined;
    }
    if (item === null || typeof item !== 'object') return undefined;
    const record = item as Record<string, unknown>;
    let changed = false;
    const map = (value: unknown): unknown => {
        if (typeof value !== 'string') return value;
        const next = rename.get(value);
        if (next === undefined) return value;
        changed = true;
        return next;
    };

    const author = record['author'];
    if (author !== null && typeof author === 'object') {
        const a = author as Record<string, unknown>;
        if (a['role'] === 'bot') a['id'] = map(a['id']);
    }
    const source = record['source'];
    if (source !== null && typeof source === 'object') {
        const s = source as Record<string, unknown>;
        if ((s['kind'] === 'bot' || s['kind'] === 'job') && s['botId'] !== undefined) s['botId'] = map(s['botId']);
    }
    const target = record['target'];
    if (target !== null && typeof target === 'object') {
        const t = target as Record<string, unknown>;
        if (Array.isArray(t['members'])) t['members'] = t['members'].map(map);
    }
    const data = record['data'];
    if (data !== null && typeof data === 'object') {
        const d = data as Record<string, unknown>;
        if (d['botId'] !== undefined) d['botId'] = map(d['botId']);
    }
    const origin = record['origin'];
    if (origin !== null && typeof origin === 'object') {
        const o = origin as Record<string, unknown>;
        if (o['botId'] !== undefined) o['botId'] = map(o['botId']);
    }
    return changed ? JSON.stringify(item) : undefined;
}
