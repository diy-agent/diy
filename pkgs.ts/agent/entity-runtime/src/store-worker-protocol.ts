// store-worker-protocol.ts —— AsyncStore ↔ store-worker 子进程的消息协议（类型 + 错误编解码）。
//
// 协议走 `child_process.fork` 的 IPC 通道（`serialization: 'advanced'` = v8 结构化克隆，
// 支持 bigint / undefined / Map / Set / TypedArray —— SQLite 返回值里都有）。
// Error 不能直接过结构化克隆（原型丢失），所以统一编成 SerializedError 再还原。

/** 裸 SQL 操作（Store.db 对外暴露的异步端口用） */
export type StoreWorkerSqlOp = 'get' | 'all' | 'run' | 'exec';

/** 主进程 → worker（不带 id 的载荷；id 由传输层补在 `StoreWorkerRequest` 上） */
export type StoreWorkerPayload =
    | { t: 'call'; method: string; args: unknown[] }
    | { t: 'session'; botId: string; method: string; args: unknown[] }
    /** 只读查询（history.* / usageSummary / turnRequests）：在 worker 里对着同一条连接整段跑完 */
    | { t: 'read'; method: string; args: unknown[] }
    | { t: 'sql'; op: StoreWorkerSqlOp; sql: string; params?: unknown[] }
    | { t: 'close' };

/** 主进程 → worker（线上形状：载荷 + 请求号） */
export type StoreWorkerRequest = StoreWorkerPayload & { id: number };

/** 可过 IPC 的错误形状 */
export interface SerializedError {
    name: string;
    message: string;
    stack?: string;
    code?: unknown;
    cause?: unknown;
}

/** worker → 主进程 */
export type StoreWorkerResponse =
    | { t: 'ready' }
    | { t: 'initError'; error: SerializedError }
    | { t: 'result'; id: number; value: unknown }
    | { t: 'error'; id: number; error: SerializedError }
    | { t: 'event'; event: 'ledger'; workId: string }
    | { t: 'event'; event: 'worker'; workId: string }
    | { t: 'event'; event: 'worker-warn'; message: string; meta?: Record<string, unknown> };

function encodeCause(cause: unknown): unknown {
    if (cause instanceof Error) return encodeError(cause);
    if (typeof cause === 'object' && cause !== null) {
        try {
            return JSON.parse(JSON.stringify(cause)) as unknown;
        } catch {
            return String(cause);
        }
    }
    return cause;
}

/** Error → 可过 IPC 的形状（保留 name / message / stack / code / cause） */
export function encodeError(error: unknown): SerializedError {
    if (error instanceof Error) {
        const code = (error as { code?: unknown }).code;
        return {
            name: error.name,
            message: error.message,
            ...(error.stack === undefined ? {} : { stack: error.stack }),
            ...(code === undefined ? {} : { code }),
            ...(error.cause === undefined ? {} : { cause: encodeCause(error.cause) }),
        };
    }
    return { name: 'Error', message: String(error) };
}

/** 还原成 Error（文案 / stack / code / cause 与原错误一致） */
export function decodeError(serialized: SerializedError): Error {
    const error = new Error(serialized.message);
    if (serialized.name !== '' && serialized.name !== 'Error') error.name = serialized.name;
    if (serialized.stack !== undefined) error.stack = serialized.stack;
    if (serialized.code !== undefined) (error as { code?: unknown }).code = serialized.code;
    if (serialized.cause !== undefined) (error as { cause?: unknown }).cause = serialized.cause;
    return error;
}
