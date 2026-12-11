import type { Migration, MigrationRuntime } from './types.js';

/**
 * 把「有 item、但从没进过公共日志」的早期条目**标成只留档**（2026-12-11，u240）。
 *
 * ## 为什么
 *
 * `room_entries` 要降级成 `entity_items` 的派生视图（一份日志、两种投影）。派生的判据是
 * 「`u-*` / `c-*` 的 chat item 就是日志」，但生产库里有一批**极早期**的 `u-*` item
 * （2026-11-13~14 那两天，55 条：`proj:diy` 52 + 三个调试房各 1）**从来没有 public 条目**——
 * 那时这个房还没有 `room_entries`。派生若把它们算进来，4 个房的 seq 会整体后移
 * （52/1/1/1），而会话水位 `logSeqs` / `hasInContext(room, seq)` 按原 seq 比 ⇒ 重复进上下文。
 *
 * 所以按 0 差异走：这 55 条本来就是「只留档、不在公共日志里」，用现有词表里的 `scope: 'trace'`
 * 记下来（`trace` = 没人读得到，只留档）。它们仍然在 `entity_items` 里、界面上照旧看得到
 * （时间线的结论判据是「chat + 没有 author」，不是 scope）。
 *
 * ## 判据
 *
 * 孤儿 = `type='chat'` 且 `id like 'u-%'`，且**没有任何 `room_entries` 行的 `messageId` 认领它**。
 * 前提是 `messageId` 已经补齐（迁移 083）—— 有 entry 的 say 条目 100% 带着它。
 * 幂等：已经标过的不会再命中。
 *
 * ## 为什么用 JS 判定而不是一条 `NOT EXISTS`（2026-12-11 性能改造）
 *
 * 原写法是「全表扫 `entity_items` + 每行一个相关子查询去 `room_entries` 比
 * `json_extract(entry,'$.messageId')`」。生产库实测（97,732 行 items / 6,509 行 entries）：
 * `detail` 4.4s、`done` 4.5s —— 同一句 SQL 跑两遍，而迁移页**从来不用 `done`**。
 * 改成「一次读出认领集合，再逐行判定」后：**4.28s → 0.79s，结果完全一致（717 条）**。
 * 代价是内存里多一个 Set（几千个字符串），对 321MB 的库可以忽略。
 */
const CANDIDATE_SQL = `SELECT i.rowid AS rid, i.item AS item FROM entity_items i
    WHERE json_extract(i.item,'$.type')='chat'
      AND json_extract(i.item,'$.id') LIKE 'u-%'
      AND (json_extract(i.item,'$.scope') IS NULL OR json_extract(i.item,'$.scope') <> 'trace')`;

/** 一条候选：`entity_items` 的行号 + 原始 JSON + 它的 id */
interface Candidate {
    rid: number;
    item: string;
    id: string;
}

/** 候选行（还没判「有没有公共日志条目认领」） */
function candidates(rt: MigrationRuntime): Candidate[] {
    if (!rt.hasTable('entity_items')) return [];
    const rows = rt.db.prepare(CANDIDATE_SQL).all() as Array<{ rid: number; item: string }>;
    const out: Candidate[] = [];
    for (const row of rows) {
        const parsed = JSON.parse(row.item) as { id?: unknown };
        if (typeof parsed.id === 'string') out.push({ rid: row.rid, item: row.item, id: parsed.id });
    }
    return out;
}

/** `room_entries` 里被认领的 messageId 集合（一次读完，不再逐行相关子查询） */
function claimedIds(rt: MigrationRuntime): Set<string> {
    if (!rt.hasTable('room_entries')) return new Set();
    const rows = rt.db.prepare(`SELECT json_extract(entry,'$.messageId') AS id FROM room_entries`).all() as Array<{
        id: string | null;
    }>;
    const out = new Set<string>();
    for (const row of rows) {
        if (typeof row.id === 'string') out.add(row.id);
    }
    return out;
}

/** 真正的孤儿：候选里没有任何公共日志条目认领的那些 */
function orphans(rt: MigrationRuntime): Candidate[] {
    const claimed = claimedIds(rt);
    return candidates(rt).filter((candidate) => !claimed.has(candidate.id));
}

export const migration: Migration = {
    id: 'entry-not-logged',
    title: '早期没进过公共日志的条目记成只留档（room_entries 可派生）',
    plan: {
        from: '55 条 `u-*` chat item 有正文、却没有任何公共日志条目（2026-11-13~14 那批）',
        to: '它们带 `scope: trace` —— 只留档、不进派生出来的公共日志',
        note: '只动这 55 条的 scope，不改正文、不删数据；派生与现表因此逐条相等',
        // rows 与 detail 来自同一次判定，走 inspect 只算一遍（见 types.ts 的说明）
        inspect: (rt): { rows: number; detail: string } => {
            if (!rt.hasTable('entity_items')) return { rows: -1, detail: '没有 entity_items' };
            if (!rt.hasTable('room_entries')) return { rows: -1, detail: '没有 room_entries —— 无从判断，跳过' };
            const found = orphans(rt).length;
            return { rows: found, detail: `${String(found)} 条 chat 条目没有公共日志条目` };
        },
    },
    done: (rt): boolean => {
        if (!rt.hasTable('entity_items') || !rt.hasTable('room_entries')) return true;
        return orphans(rt).length === 0;
    },
    up: (rt): void => {
        if (!rt.hasTable('entity_items') || !rt.hasTable('room_entries')) return;
        const rows = orphans(rt);
        rt.transaction(() => {
            /*
             * 按 **rowid** 更新（2026-12-10 的教训：`seq` 不是全表唯一，
             * `entity_items.seq` 虽是全局自增但用它当键没好处，rowid 永远安全）。
             */
            const update = rt.db.prepare('UPDATE entity_items SET item = ? WHERE rowid = ?');
            let marked = 0;
            for (const row of rows) {
                const parsed = JSON.parse(row.item) as Record<string, unknown>;
                update.run(JSON.stringify({ ...parsed, scope: 'trace' }), row.rid);
                marked += 1;
            }
            rt.log(`entry-not-logged：${String(marked)} 条早期条目记成只留档（scope: trace）`);
        });
    },
};
