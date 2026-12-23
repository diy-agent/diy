// db-query-env.ts —— 父进程 → 查询 worker（tinypool `runtime: 'child_process'`）的三个环境变量名。
//
// 为什么走 env 不走 argv / `workerData`：tinypool 的 `argv` 是子进程自己的参数表、`workerData`
// 被 tinypool 内部占用（`[ {workerId}, 用户 workerData ]`）；它显式透传 `env`（整份替换，
// 不是叠加 —— 所以 runner 会把 process.env 抄全再补这三个键）。
export const DB_QUERY_ENV = {
    dbPath: 'DIY2_DB_QUERY_DB_PATH',
    timeoutMs: 'DIY2_DB_QUERY_TIMEOUT_MS',
    parentPid: 'DIY2_DB_QUERY_PARENT_PID',
} as const;
