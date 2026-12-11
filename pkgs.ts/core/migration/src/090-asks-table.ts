import type { Migration } from './types.js';

/**
 * 提问从事件流改回**状态表**（2026-12-11，u242「不重放」口径的第一刀）。
 *
 * ## 为什么反悔
 *
 * 2026-12-09（u233）把提问合进 `ask.*` 事件流，理由是「少一张表」。在「所有事件可回放」
 * 那条路子下这理由成立；但用户 2026-12-11 定了新口径：**只存 UI 要的，页面要的是状态**。
 * 提问卡要回答的只有一句「这张卡现在怎么样」（pending / answered / expired / cancelled），
 * 一次 SELECT 就该得到 —— 折事件只是把状态重新算一遍。
 *
 * ## 这条迁移做什么
 *
 * 1. 建 `asks` 表（形状与 2026-11 那版一致：`ask_id` 主键）
 * 2. 把历史 `ask.*` 事件按 `deriveAsks` 的老规则折回表（asked → pending；answered /
 *    cancelled → 终态 + `settled_at`；`data.state` 必须读，否则「过期」会变成「撤回」）
 * 3. **删掉 `ask.*` 事件** —— 它们的内容已经全在表里，留着只是同一件事的第二份
 *
 * 判据：`asks` 表里每个房间的提问与「折叠结果」逐条相等（迁移里就是按折叠结果写的）；
 * 迁移后 `events` 里没有 `ask.*`。
 */
export const migration: Migration = {
    id: 'asks-table',
    title: '提问改回状态表（ask.* 事件折回 asks，然后删掉事件）',
    plan: {
        from: '`ask.*` 事件（asked / answered / cancelled），读端现折',
        to: '`asks` 表（一行一条提问，`state` 就是状态）；事件不再写',
        note: '折叠规则与 deriveAsks 一致：`data.state` 区分 expired / cancelled；删事件前先折进表',
        detail: (rt): string => {
            if (!rt.hasTable('events')) return '没有 events';
            const row = rt.db.prepare("SELECT COUNT(*) AS n FROM events WHERE event LIKE 'ask.%'").get() as {
                n: number;
            };
            return `${String(row.n)} 条 ask.* 事件要折回表并删除`;
        },
    },
    done: (rt): boolean => {
        if (!rt.hasTable('events')) return rt.hasTable('asks');
        const row = rt.db.prepare("SELECT COUNT(*) AS n FROM events WHERE event LIKE 'ask.%'").get() as { n: number };
        return rt.hasTable('asks') && Number(row.n) === 0;
    },
    up: (rt): void => {
        if (!rt.hasTable('events')) return;
        rt.transaction(() => {
            rt.db.exec(`
                CREATE TABLE IF NOT EXISTS asks (
                    ask_id     TEXT PRIMARY KEY,
                    entity_id  TEXT NOT NULL,
                    at         INTEGER NOT NULL,
                    request    TEXT NOT NULL,
                    state      TEXT NOT NULL,
                    answer     TEXT,
                    reason     TEXT,
                    settled_at INTEGER
                );
                CREATE INDEX IF NOT EXISTS asks_entity ON asks(entity_id, at);
            `);
            const rows = rt.db
                .prepare("SELECT subject, at, event, data FROM events WHERE event LIKE 'ask.%' ORDER BY seq ASC")
                .all() as Array<{ subject: string; at: number; event: string; data: string }>;

            interface Row {
                askId: string;
                entityId: string;
                at: number;
                request: unknown;
                state: string;
                answer?: unknown;
                reason?: string;
                settledAt?: number;
            }
            const folded = new Map<string, Row>();
            for (const row of rows) {
                let data: Record<string, unknown>;
                try {
                    data = JSON.parse(row.data) as Record<string, unknown>;
                } catch {
                    continue; // 坏 data 跳过（与 deriveAsks 同策）
                }
                const askId = typeof data['askId'] === 'string' ? data['askId'] : undefined;
                if (askId === undefined) continue;
                if (row.event === 'ask.asked') {
                    folded.set(askId, {
                        askId,
                        entityId: row.subject,
                        at: Number(row.at),
                        request: data['request'],
                        state: 'pending',
                    });
                    continue;
                }
                const base: Row = folded.get(askId) ?? {
                    askId,
                    entityId: row.subject,
                    at: Number(row.at),
                    request: { askId, questions: [] },
                    state: 'pending',
                };
                if (row.event === 'ask.answered') {
                    folded.set(askId, {
                        ...base,
                        state: 'answered',
                        ...(data['answer'] === undefined ? {} : { answer: data['answer'] }),
                        settledAt: Number(row.at),
                    });
                } else {
                    const state = typeof data['state'] === 'string' ? data['state'] : 'cancelled';
                    folded.set(askId, {
                        ...base,
                        state,
                        ...(typeof data['reason'] === 'string' ? { reason: data['reason'] } : {}),
                        settledAt: Number(row.at),
                    });
                }
            }
            const insert = rt.db.prepare(
                `INSERT INTO asks (ask_id, entity_id, at, request, state, answer, reason, settled_at)
                 VALUES (?,?,?,?,?,?,?,?)
                 ON CONFLICT(ask_id) DO UPDATE SET
                     state=excluded.state, answer=COALESCE(excluded.answer, asks.answer),
                     reason=COALESCE(excluded.reason, asks.reason),
                     settled_at=COALESCE(excluded.settled_at, asks.settled_at)`,
            );
            for (const row of folded.values()) {
                insert.run(
                    row.askId,
                    row.entityId,
                    row.at,
                    JSON.stringify(row.request),
                    row.state,
                    row.answer === undefined ? null : JSON.stringify(row.answer),
                    row.reason ?? null,
                    row.settledAt ?? null,
                );
            }
            const deleted = rt.db.prepare("DELETE FROM events WHERE event LIKE 'ask.%'").run();
            rt.log(
                `asks-table：折回 ${String(folded.size)} 条提问，删掉 ${String(deleted.changes)} 条 ask.* 事件`,
            );
        });
    },
};
