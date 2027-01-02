// turn-requests.ts —— `agent_turn_requests` 的读口（2026-12-17，#17 后续）。
//
// 表是每模型请求一条账（117 建 + 119 补 duration/status/finish_reason）；执行视图的
// 「模型请求」行以这里的行作骨架 / 指标主源（花费统计不依赖 trace），trace span 只补
// 增量 / 正文构成等重详情。历史轮次（117 前）没有行，调用方按空数组回退 span。
import type { DbReader } from '@diy-agent/sqlite';

export interface TurnRequestRow {
    readonly id: number;
    readonly chatId: string;
    readonly botId: string;
    readonly turn: number;
    readonly turnId: string;
    readonly step: number;
    readonly kind: 'main' | 'vision' | 'summary';
    readonly modelKey: string | null;
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens: number | null;
    readonly cacheWriteTokens: number | null;
    readonly cost: number | null;
    readonly durationMs: number | null;
    readonly status: string | null;
    readonly finishReason: string | null;
    readonly at: number;
}

export interface TurnRequestsQuery {
    readonly chatId: string;
    /** 最多取最近多少行（缺省 500，上限 2000）—— 执行视图只展示最近一截，和 span 窗口同量级 */
    readonly limit?: number;
}

/** 读某个 chat 最近的模型请求行（按发生顺序 = id 升序返回） */
export function readTurnRequests(db: DbReader, query: TurnRequestsQuery): TurnRequestRow[] {
    const requested = query.limit ?? 500;
    const limit = Number.isFinite(requested) ? Math.max(1, Math.min(Math.floor(requested), 2000)) : 500;
    const rows = db
        .prepare(
            'SELECT id, chat_id, bot_id, turn, turn_id, step, kind, model_key, input_tokens, output_tokens, ' +
                'cache_read_tokens, cache_write_tokens, cost, duration_ms, status, finish_reason, at ' +
                'FROM agent_turn_requests WHERE chat_id = ? ORDER BY id DESC LIMIT ?',
        )
        .all(query.chatId, limit) as Array<Record<string, unknown>>;
    return rows
        .map((row): TurnRequestRow => ({
            id: Number(row['id']),
            chatId: String(row['chat_id']),
            botId: String(row['bot_id']),
            turn: Number(row['turn']),
            turnId: String(row['turn_id']),
            step: Number(row['step']),
            kind: row['kind'] === 'vision' ? 'vision' : row['kind'] === 'summary' ? 'summary' : 'main',
            modelKey: row['model_key'] === null ? null : String(row['model_key']),
            inputTokens: Number(row['input_tokens'] ?? 0),
            outputTokens: Number(row['output_tokens'] ?? 0),
            cacheReadTokens: row['cache_read_tokens'] === null ? null : Number(row['cache_read_tokens']),
            cacheWriteTokens: row['cache_write_tokens'] === null ? null : Number(row['cache_write_tokens']),
            cost: row['cost'] === null ? null : Number(row['cost']),
            durationMs: row['duration_ms'] === null ? null : Number(row['duration_ms']),
            status: row['status'] === null ? null : String(row['status']),
            finishReason: row['finish_reason'] === null ? null : String(row['finish_reason']),
            at: Number(row['at']),
        }))
        .reverse();
}
