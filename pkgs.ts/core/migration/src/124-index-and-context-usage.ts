import type { Migration } from './types.js';

/**
 * 收尾命名（2026-12-17，#21）：
 *   · 三个 116 时代留下的旧索引名改新名（`chat_asks_entity` → `chat_asks_chat` 等）；
 *   · `agent_session_state.last_usage` → `context_usage` —— 它是**最后一步的上下文占用**
 *     （压缩水位用），不是 `agent_turns.usage`（整轮 token 合计），旧名容易让人误以为重复状态。
 *
 * 只改名字 / 重定义索引；`open_usage`（未闭合轮的运行期累加缓存）保持不动
 *（它不是轮结算的真源，真源在 `agent_turns.usage` + `agent_turn_requests`）。
 */
const INDEX_RENAMES: ReadonlyArray<readonly [from: string, to: string]> = [
    ['chat_asks_entity', 'chat_asks_chat'],
    ['agent_turns_entity', 'agent_turns_chat'],
    ['work_journal_bot_id', 'work_journal_chat'],
];

export const migration: Migration = {
    id: 'index-and-context-usage',
    title: '残留索引改名（chat_asks_chat / agent_turns_chat / work_journal_chat）+ last_usage→context_usage',
    plan: {
        from: '索引名 `chat_asks_entity` / `agent_turns_entity` / `work_journal_bot_id`；`agent_session_state.last_usage`',
        to: '索引名带 `_chat`；`agent_session_state.context_usage`（语义：最后一步上下文占用）',
        note: '只改索引名与一列列名；历史迁移与 createSchema 不动',
        rows: (rt): number => {
            if (!rt.hasTable('agent_session_state')) return 0;
            return (rt.db.prepare('SELECT COUNT(*) AS n FROM agent_session_state').get() as { n: number }).n;
        },
    },
    done: (rt): boolean => {
        const hasIndex = (name: string): boolean =>
            rt.db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'index' AND name = ?").get(name) !== undefined;
        const indexDone = INDEX_RENAMES.every(([from, to]) => !hasIndex(from) && hasIndex(to));
        if (!rt.hasTable('agent_session_state')) return indexDone;
        const cols = new Set(
            (rt.db.prepare('PRAGMA table_info(agent_session_state)').all() as Array<{ name: string }>).map(
                (row) => row.name,
            ),
        );
        return indexDone && cols.has('context_usage') && !cols.has('last_usage');
    },
    up: (rt): void => {
        const { db } = rt;
        rt.transaction(() => {
            if (rt.hasTable('agent_session_state')) {
                const cols = new Set(
                    (db.prepare('PRAGMA table_info(agent_session_state)').all() as Array<{ name: string }>).map(
                        (row) => row.name,
                    ),
                );
                if (cols.has('last_usage') && !cols.has('context_usage')) {
                    db.exec('ALTER TABLE agent_session_state RENAME COLUMN last_usage TO context_usage');
                }
            }
            for (const [from, to] of INDEX_RENAMES) {
                const row = db
                    .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?")
                    .get(from) as { sql?: string } | undefined;
                if (row?.sql === undefined) continue;
                db.exec(`DROP INDEX "${from}"`);
                const pattern = new RegExp(
                    `^(CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?)${from}(?=\\s|$)`,
                );
                db.exec(row.sql.replace(pattern, `$1${to}`));
            }
            rt.log('index-and-context-usage：3 个索引改名 + agent_session_state.last_usage→context_usage');
        });
    },
};
