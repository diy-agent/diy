// execution-retention.ts —— 业务存储里「执行内容」的清理策略（#15，2026-12-17）。
//
// ## 清理什么（用户 2026-12-16 定，2026-12-17 补两条保护）
//
//   1. **reasoning**：归档的 chat 清 `chat_entries` 的 reasoning 行；会话上下文里
//      **只清退休历史**（`agent_session_messages.retired_at IS NOT NULL`）的 reasoning part。
//      ⚠️ **绝不碰 `retired_at IS NULL` 的当前会话** —— 即使任务已 closed：任务关掉后可能
//      又被转回来继续聊，当前 context 的 reasoning 一动就破坏 prompt 缓存 / 让模型重放对不上。
//      防御测试见 `tests/execution-retention.test.ts`。
//   2. **tool 调用**：会话完成（closed 或空闲归档）后再保留 `toolKeepDays`（缺省 30 天），
//      到期删 `chat_entries` 里该 chat 的 `type='tool'` 行；盘上的 `runs/tool/<日>/<chat>/`
//      与历史 `toolout/` 文件由宿主侧同一份 sweep 一并清（见 `apps/diy2/server/retention.ts`）。
//
// ## 归档判据（用户 2026-12-17 定：closed-or-idle）
//
//   · task `status = 'closed'` ⇒ 归档；完成时刻取 `closed_at` 与最后活动时刻的较大值；
//   · 无活动 `archiveIdleDays` 天 ⇒ 归档；完成时刻 = 最后活动时刻。
//
// 本函数只动 DB（同步）；文件清理在调用方（server retention.ts）按返回的
// `toolPurgedChatIds` 做 —— 盘上删文件要走异步 IO（server 的 check-sync-io 护栏）。

import type { DatabaseSync } from 'node:sqlite';

export interface ExecutionRetentionOptions {
    /** 现在（毫秒，测试注入） */
    readonly now: number;
    /** 多久无活动算归档（毫秒） */
    readonly archiveIdleMs: number;
    /** 会话完成后 tool 调用保留多久（毫秒） */
    readonly toolKeepMs: number;
}

export interface ExecutionRetentionResult {
    /** 本次判定为归档的 chat 数 */
    readonly archivedChats: number;
    /** 删掉的 `chat_entries` reasoning 行数 */
    readonly reasoningEntries: number;
    /** 改写的退休历史会话消息行数（含 reasoning part 的） */
    readonly reasoningMessages: number;
    /** 从退休历史会话消息里剥掉的 reasoning part 数 */
    readonly reasoningParts: number;
    /** 删掉的 `chat_entries` tool 行数 */
    readonly toolEntries: number;
    /** 已过 tool 保留期、可以由宿主播掉盘上 tool 输出文件的 chat id */
    readonly toolPurgedChatIds: readonly string[];
}

interface TaskRow {
    id: string;
    status: string;
    closed_at: number | null;
    updated_at: number | null;
    created_at: number | null;
}

interface ProjectRow {
    id: string;
    created_at: number | null;
}

interface ActivityRow {
    chat_id: string;
    at: number | null;
}

const num = (value: unknown): number => {
    const n = Number(value ?? 0);
    return Number.isFinite(n) ? n : 0;
};

/**
 * 从一个会话消息（`agent_session_messages.message` 的 JSON）里剥掉 reasoning part。
 *
 * 只认两种稳定形状（与 llm-content 的 semconv / provider 入参同源）：
 *   · `content: [{ type: 'reasoning', ... }, …]` → 删掉该 part；
 *   · 顶层的 `reasoning_content: string` → 删掉该键；
 * 别的字段原样保留（tool call / text / 附件等）。返回 `removed` 是剥掉的 part 数，
 * 0 = 不用写回。**不递归扫对象**：工具入参里恰好叫 reasoning_content 的字段不能误删。
 */
export function stripReasoningFromMessage(message: unknown): { value: unknown; removed: number } {
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
        return { value: message, removed: 0 };
    }
    const record = message as Record<string, unknown>;
    let removed = 0;
    const next: Record<string, unknown> = { ...record };
    if ('reasoning_content' in next) {
        delete next['reasoning_content'];
        removed += 1;
    }
    if (Array.isArray(next['content'])) {
        const kept = next['content'].filter((part) => {
            if (part !== null && typeof part === 'object' && !Array.isArray(part) && (part as Record<string, unknown>)['type'] === 'reasoning') {
                removed += 1;
                return false;
            }
            return true;
        });
        if (kept.length !== next['content'].length) next['content'] = kept;
    }
    return removed > 0 ? { value: next, removed } : { value: message, removed: 0 };
}

/**
 * 按策略清一遍业务存储里的执行内容（幂等；重复跑不会多删 / 报错）。
 *
 * 调用方：`apps/diy2/server/retention.ts::sweepExecutionRetention`（server 启动 + 定时）；
 * 测试可直接调本函数。
 */
export function pruneExecutionContent(
    db: DatabaseSync,
    options: ExecutionRetentionOptions,
): ExecutionRetentionResult {
    const { now, archiveIdleMs, toolKeepMs } = options;

    const taskRows = db
        .prepare('SELECT id, status, closed_at, updated_at, created_at FROM work_tasks')
        .all() as unknown as TaskRow[];
    const projectRows = db
        .prepare('SELECT id, created_at FROM work_projects')
        .all() as unknown as ProjectRow[];
    const entryRows = db
        .prepare('SELECT chat_id, MAX(at) AS at FROM chat_entries GROUP BY chat_id')
        .all() as unknown as ActivityRow[];
    const messageRows = db
        .prepare(
            'SELECT b.domain_id AS chat_id, MAX(m.at) AS at FROM agent_session_messages m ' +
                'JOIN agent_bots b ON b.id = m.bot_id WHERE b.domain_id IS NOT NULL GROUP BY b.domain_id',
        )
        .all() as unknown as ActivityRow[];
    const botRows = db
        .prepare('SELECT DISTINCT domain_id AS chat_id FROM agent_bots WHERE domain_id IS NOT NULL')
        .all() as unknown as ActivityRow[];

    const tasks = new Map(taskRows.map((row) => [row.id, row]));
    const projects = new Map(projectRows.map((row) => [row.id, row]));
    const lastEntry = new Map(entryRows.map((row) => [row.chat_id, num(row.at)]));
    const lastMessage = new Map(messageRows.map((row) => [row.chat_id, num(row.at)]));
    const chatIds = new Set<string>([
        ...tasks.keys(),
        ...projects.keys(),
        ...lastEntry.keys(),
        ...lastMessage.keys(),
        ...botRows.map((row) => row.chat_id),
    ]);

    let archivedChats = 0;
    let reasoningEntries = 0;
    let reasoningMessages = 0;
    let reasoningParts = 0;
    let toolEntries = 0;
    const toolPurgedChatIds: string[] = [];

    const deleteReasoning = db.prepare("DELETE FROM chat_entries WHERE chat_id = ? AND type = 'reasoning'");
    const deleteTools = db.prepare("DELETE FROM chat_entries WHERE chat_id = ? AND type = 'tool'");

    for (const chatId of chatIds) {
        const task = tasks.get(chatId);
        const project = projects.get(chatId);
        const closed = task?.status === 'closed';
        const closedAt = closed ? num(task.closed_at ?? task.updated_at ?? task.created_at) : 0;
        const fallbackAt = task
            ? num(task.updated_at ?? task.created_at)
            : project !== undefined
              ? num(project.created_at)
              : 0;
        const entryAt = lastEntry.get(chatId) ?? 0;
        const msgAt = lastMessage.get(chatId) ?? 0;
        const activityAt = Math.max(entryAt, msgAt, fallbackAt);
        const idle = activityAt > 0 && now - activityAt >= archiveIdleMs;
        if (!closed && !idle) continue;

        archivedChats += 1;
        // 归档即清时间线上的 reasoning 行（条目预览，不是模型上下文）
        reasoningEntries += Number(deleteReasoning.run(chatId).changes);

        // tool 行保留到「会话完成后 toolKeepMs」：closed 的完成时刻就是 closed_at
        // （老数据缺 closed_at 时才退到最后活动）；idle 归档的完成时刻 = 最后活动时刻。
        const completionAt = closed ? (closedAt > 0 ? closedAt : Math.max(entryAt, msgAt)) : activityAt;
        if (completionAt > 0 && now - completionAt >= toolKeepMs) {
            toolEntries += Number(deleteTools.run(chatId).changes);
            toolPurgedChatIds.push(chatId);
        }
    }

    /*
     * 会话上下文里的 reasoning：**只清历史**（`retired_at IS NOT NULL`）——
     * 当前会话（`retired_at IS NULL`）永远不动（即使任务 closed）。这是 #15 的硬约束：
     * 任务关了可能又被转回来继续聊，当前 context 的 reasoning 一动就破坏 prompt 缓存。
     *
     * LIKE 只做粗筛（减少解析量），真正剥不剥由 stripReasoningFromMessage 判。
     */
    const retired =
        db
            .prepare(
                "SELECT seq, message FROM agent_session_messages WHERE retired_at IS NOT NULL AND message LIKE '%reasoning%'",
            )
            .all() as Array<{ seq: number; message: string | null }>;
    const updateMessage = db.prepare('UPDATE agent_session_messages SET message = ? WHERE seq = ?');
    for (const row of retired) {
        let parsed: unknown;
        try {
            parsed = JSON.parse(String(row.message));
        } catch {
            continue; // 坏行不动
        }
        const stripped = stripReasoningFromMessage(parsed);
        if (stripped.removed === 0) continue;
        updateMessage.run(JSON.stringify(stripped.value), row.seq);
        reasoningMessages += 1;
        reasoningParts += stripped.removed;
    }

    return {
        archivedChats,
        reasoningEntries,
        reasoningMessages,
        reasoningParts,
        toolEntries,
        toolPurgedChatIds,
    };
}

export interface ExecutionRetentionChunkOptions extends ExecutionRetentionOptions {
    /** 取消信号：在分片边界检查；取消时返回**已完成的部分**（`cancelled: true`） */
    readonly signal?: AbortSignal;
    /** 每批处理多少条（会话数 / 消息行数；缺省 20） */
    readonly chunkSize?: number;
    /** 让出事件循环（缺省 setImmediate；宿主可注入「系统忙就多等一会儿」的退避） */
    readonly yieldToLoop?: () => Promise<void>;
    /** 进度回调（分片边界）：phase = chat（按会话） / messages（按历史消息行） */
    readonly onProgress?: (progress: {
        readonly phase: 'chat' | 'messages';
        readonly done: number;
        readonly total: number | null;
    }) => void;
}

export interface ExecutionRetentionChunkedResult extends ExecutionRetentionResult {
    /** 被取消信号打断（只做了前几批；幂等，下次再跑不会多删） */
    readonly cancelled: boolean;
}

const yieldToEventLoop = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * 与 `pruneExecutionContent` 同一套判据的**分片版**：每 `chunkSize` 条让出一次事件循环，
 * 分片边界检查取消信号。
 *
 * 为什么要有：整段同步跑在 660MB 的库上实测 14.8s（#136），把整个事件循环按停 ——
 * 界面 / RPC / 流式输出一起排队。分片之后宿主可以在片与片之间喘口气（甚至等系统不忙），
 * 也能被「停止」打断。
 *
 * 幂等性与同步版一致：取消只是没做完，下一次接着删不会多删。
 */
export async function pruneExecutionContentChunked(
    db: DatabaseSync,
    options: ExecutionRetentionChunkOptions,
): Promise<ExecutionRetentionChunkedResult> {
    const { now, archiveIdleMs, toolKeepMs } = options;
    const signal = options.signal;
    const chunkSize = Math.max(1, Math.floor(options.chunkSize ?? 20));
    const yieldToLoop = options.yieldToLoop ?? yieldToEventLoop;

    const taskRows = db
        .prepare('SELECT id, status, closed_at, updated_at, created_at FROM work_tasks')
        .all() as unknown as TaskRow[];
    const projectRows = db
        .prepare('SELECT id, created_at FROM work_projects')
        .all() as unknown as ProjectRow[];
    const entryRows = db
        .prepare('SELECT chat_id, MAX(at) AS at FROM chat_entries GROUP BY chat_id')
        .all() as unknown as ActivityRow[];
    const messageRows = db
        .prepare(
            'SELECT b.domain_id AS chat_id, MAX(m.at) AS at FROM agent_session_messages m ' +
                'JOIN agent_bots b ON b.id = m.bot_id WHERE b.domain_id IS NOT NULL GROUP BY b.domain_id',
        )
        .all() as unknown as ActivityRow[];
    const botRows = db
        .prepare('SELECT DISTINCT domain_id AS chat_id FROM agent_bots WHERE domain_id IS NOT NULL')
        .all() as unknown as ActivityRow[];

    const tasks = new Map(taskRows.map((row) => [row.id, row]));
    const projects = new Map(projectRows.map((row) => [row.id, row]));
    const lastEntry = new Map(entryRows.map((row) => [row.chat_id, num(row.at)]));
    const lastMessage = new Map(messageRows.map((row) => [row.chat_id, num(row.at)]));
    const chatIds = [
        ...new Set<string>([
            ...tasks.keys(),
            ...projects.keys(),
            ...lastEntry.keys(),
            ...lastMessage.keys(),
            ...botRows.map((row) => row.chat_id),
        ]),
    ];

    let cancelled = false;
    let archivedChats = 0;
    let reasoningEntries = 0;
    let reasoningMessages = 0;
    let reasoningParts = 0;
    let toolEntries = 0;
    const toolPurgedChatIds: string[] = [];

    const deleteReasoning = db.prepare("DELETE FROM chat_entries WHERE chat_id = ? AND type = 'reasoning'");
    const deleteTools = db.prepare("DELETE FROM chat_entries WHERE chat_id = ? AND type = 'tool'");

    // ① 按会话清时间线上的 reasoning / tool 行（每 chunkSize 个会话让出一次事件循环）
    let processed = 0;
    for (const chatId of chatIds) {
        if (signal?.aborted === true) {
            cancelled = true;
            break;
        }
        const task = tasks.get(chatId);
        const project = projects.get(chatId);
        const closed = task?.status === 'closed';
        const closedAt = closed ? num(task.closed_at ?? task.updated_at ?? task.created_at) : 0;
        const fallbackAt = task
            ? num(task.updated_at ?? task.created_at)
            : project !== undefined
              ? num(project.created_at)
              : 0;
        const entryAt = lastEntry.get(chatId) ?? 0;
        const msgAt = lastMessage.get(chatId) ?? 0;
        const activityAt = Math.max(entryAt, msgAt, fallbackAt);
        const idle = activityAt > 0 && now - activityAt >= archiveIdleMs;
        if (!closed && !idle) {
            processed += 1;
            if (processed % chunkSize === 0) {
                options.onProgress?.({ phase: 'chat', done: processed, total: chatIds.length });
                await yieldToLoop();
            }
            continue;
        }

        archivedChats += 1;
        reasoningEntries += Number(deleteReasoning.run(chatId).changes);

        const completionAt = closed ? (closedAt > 0 ? closedAt : Math.max(entryAt, msgAt)) : activityAt;
        if (completionAt > 0 && now - completionAt >= toolKeepMs) {
            toolEntries += Number(deleteTools.run(chatId).changes);
            toolPurgedChatIds.push(chatId);
        }
        processed += 1;
        if (processed % chunkSize === 0) {
            options.onProgress?.({ phase: 'chat', done: processed, total: chatIds.length });
            await yieldToLoop();
        }
    }

    // ② 退休历史的 reasoning：按 seq 分页扫（一次 LIKE 全表在 182MB 表上会把循环按停）
    if (!cancelled) {
        const pageSize = Math.max(chunkSize, 50);
        const select = db.prepare(
            "SELECT seq, message FROM agent_session_messages WHERE retired_at IS NOT NULL AND message LIKE '%reasoning%' AND seq > ? ORDER BY seq LIMIT ?",
        );
        const updateMessage = db.prepare('UPDATE agent_session_messages SET message = ? WHERE seq = ?');
        let lastSeq = Number.MIN_SAFE_INTEGER;
        for (;;) {
            if (signal?.aborted === true) {
                cancelled = true;
                break;
            }
            const rows = select.all(lastSeq, pageSize) as Array<{ seq: number; message: string | null }>;
            if (rows.length === 0) break;
            for (const row of rows) {
                let parsed: unknown;
                try {
                    parsed = JSON.parse(String(row.message));
                } catch {
                    continue; // 坏行不动
                }
                const stripped = stripReasoningFromMessage(parsed);
                if (stripped.removed === 0) continue;
                updateMessage.run(JSON.stringify(stripped.value), row.seq);
                reasoningMessages += 1;
                reasoningParts += stripped.removed;
            }
            const tail = rows[rows.length - 1];
            if (tail !== undefined) lastSeq = tail.seq;
            options.onProgress?.({ phase: 'messages', done: reasoningMessages, total: null });
            await yieldToLoop();
            if (rows.length < pageSize) break;
        }
    }

    return {
        archivedChats,
        reasoningEntries,
        reasoningMessages,
        reasoningParts,
        toolEntries,
        toolPurgedChatIds,
        cancelled,
    };
}
