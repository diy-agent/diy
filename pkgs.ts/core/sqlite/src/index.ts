// sqlite —— SQLite 访问端口（2026-12-21 用户裁：先把 DB 访问收口成可注入的封装，
// 再异步化；是否走 worker 隔离由装配配置决定）。
//
// 为什么要有这一层：
//   · 以前各包 / worker / CLI 各自 `new DatabaseSync(path)`，`Store.db` 把裸 DatabaseSync
//     漏给 59 个函数签名（非测试 385 处引用）—— 换实现（异步 / 隔离 / 远端）要动上百处，
//     而且读口拿到的语句照样能 `.run()` 写；
//   · busy_timeout / 只读 / WAL 口径散在 9 个开库点里（实测有 0 / 5000 / 10000 三种）；
//   · 横切观测（otel 慢查询 span）只能包 openStore 那一条连接，其它连接没有。
//
// 这一层提供：
//   · `DbReader`（只读）/ `DbWriter`（读写；extends DbReader）端口 —— 类型上分权：
//     `DbReader.prepare()` 返回的语句**没有 run**，拿读口写会在编译期报错；
//   · `openDb(file, options)` 唯一开库口：建 DatabaseSync、套默认 pragma（busy_timeout、
//     读写连接设 WAL）、返回端口；`onQuery` 钩子做横切观测（慢查询 otel span 接这里，
//     事件只有语句种类与耗时，**不带 SQL 正文与参数**）；
//   · 同步实现（Phase 1）：先不改调用点语义；Phase 2 把端口换异步（调用点 await），
//     `openDb` 背后可配 in-process 或 worker 隔离。

import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';

/** 参数值（与 node:sqlite 的输入值一致） */
export type DbValue = SQLInputValue;

/** 读语句：只有 get / all / iterate / columns（没有 run —— 读口不能写） */
export type DbReadStatement = Pick<StatementSync, 'get' | 'all' | 'iterate' | 'columns'>;
/** 写语句：多一个 run */
export type DbWriteStatement = Pick<StatementSync, 'get' | 'all' | 'iterate' | 'columns' | 'run'>;

/** 只读数据库端口 */
export interface DbReader {
    prepare(sql: string): DbReadStatement;
    close(): void;
}

/** 读写数据库端口（DbReader 的超集） */
export interface DbWriter extends DbReader {
    prepare(sql: string): DbWriteStatement;
    exec(sql: string): void;
}

/** 一条语句执行完的观测事件（kind 是语句种类；不带 SQL 正文与参数 —— 隐私） */
export interface DbQueryEvent {
    kind: string;
    durationMs: number;
}

export interface OpenDbOptions {
    /** 只读连接（`readOnly: true`；写语句会被 SQLite 自己拒） */
    readOnly?: boolean;
    /** 锁等待毫秒（缺省 5000；PRAGMA busy_timeout；`:memory:` 不设） */
    busyTimeout?: number;
    /** 读写连接设 `journal_mode = WAL`（缺省 true；只读连接不强设） */
    wal?: boolean;
    /** 每次语句执行完的钩子（横切观测：慢查询 otel span 等） */
    onQuery?: (event: DbQueryEvent) => void;
}

/** SQL 首词 → 语句种类（`WITH ... SELECT` 归 select；认不出 = other） */
export function sqlKindOf(sql: string): string {
    const head = /^\s*(?:--[^\n]*\n\s*)*([a-zA-Z]+)/.exec(sql)?.[1]?.toLowerCase() ?? '';
    if (head === 'with') return /\bselect\b/i.test(sql) ? 'select' : 'other';
    if (head === 'select') return 'select';
    if (head === 'insert' || head === 'replace') return 'insert';
    if (head === 'update') return 'update';
    if (head === 'delete') return 'delete';
    if (head === 'pragma') return 'pragma';
    if (head === 'create' || head === 'alter' || head === 'drop') return 'ddl';
    return 'other';
}

/** 给一条语句的 get / all / run / iterate 套计时：跑完调 onQuery（不传 SQL 正文） */
function instrumentStatement(
    statement: StatementSync,
    sql: string,
    onQuery: (event: DbQueryEvent) => void,
): StatementSync {
    const kind = sqlKindOf(sql);
    const wrap = <T>(original: (...args: unknown[]) => T): ((...args: unknown[]) => T) => {
        return (...args: unknown[]): T => {
            const started = performance.now();
            try {
                return original.apply(statement, args);
            } finally {
                onQuery({ kind, durationMs: performance.now() - started });
            }
        };
    };
    const get = wrap(statement.get as (...args: unknown[]) => unknown);
    const all = wrap(statement.all as (...args: unknown[]) => unknown);
    const run = wrap(statement.run as (...args: unknown[]) => unknown);
    const iterate = wrap(statement.iterate as (...args: unknown[]) => unknown);
    return new Proxy(statement, {
        get(target, property) {
            if (property === 'get') return get;
            if (property === 'all') return all;
            if (property === 'run') return run;
            if (property === 'iterate') return iterate;
            // 其余方法（`columns` 等）绑回原生 target：原生方法丢了 this 会报 Illegal invocation
            const value = Reflect.get(target, property);
            return typeof value === 'function' ? value.bind(target) : value;
        },
    });
}

/** 透明 Proxy：prepare / exec 计时走 onQuery，其余方法绑回 target（`close()` 等） */
function instrumentDb(raw: DatabaseSync, onQuery: (event: DbQueryEvent) => void): DatabaseSync {
    const bound = new Map<PropertyKey, unknown>();
    return new Proxy(raw, {
        get(target, property) {
            if (bound.has(property)) return bound.get(property);
            // 取 target 上的原值（不能传 receiver=Proxy：原生方法拿到非原生 this 会 Illegal invocation）
            const value = Reflect.get(target, property);
            if (property === 'prepare' && typeof value === 'function') {
                const wrapped = (sql: string, ...rest: unknown[]) => {
                    const statement = (value as (...args: unknown[]) => StatementSync).call(target, sql, ...rest);
                    return instrumentStatement(statement, sql, onQuery);
                };
                bound.set(property, wrapped);
                return wrapped;
            }
            if (property === 'exec' && typeof value === 'function') {
                const wrapped = (sql: string, ...rest: unknown[]) => {
                    const kind = sqlKindOf(sql);
                    const started = performance.now();
                    try {
                        return (value as (...args: unknown[]) => unknown).call(target, sql, ...rest);
                    } finally {
                        onQuery({ kind, durationMs: performance.now() - started });
                    }
                };
                bound.set(property, wrapped);
                return wrapped;
            }
            return typeof value === 'function' ? value.bind(target) : value;
        },
    }) as DatabaseSync;
}

/**
 * 开一条 SQLite 连接并返回端口（**唯一开库口**）。
 *
 * 默认口径（集中在这里，不再各开各的）：
 *   · `PRAGMA busy_timeout = 5000`（只读连接也设 —— 缺省 0 在排他场景会立刻 SQLITE_BUSY）；
 *   · 读写连接（非只读、非 `:memory:`）设 `PRAGMA journal_mode = WAL`（不支持的文件系统忽略）；
 *   · `readOnly: true` 时带 SQLite 的 `readOnly` 打开（写语句由 SQLite 自己拒）。
 *
 * 端口类型：`readOnly: true` 给 `DbReader`（`prepare()` 的语句没有 run）；否则给 `DbWriter`。
 */
export function openDb(file: string, options: OpenDbOptions & { readOnly: true }): DbReader;
export function openDb(file: string, options?: OpenDbOptions): DbWriter;
export function openDb(file: string, options: OpenDbOptions = {}): DbReader | DbWriter {
    const readOnly = options.readOnly === true;
    const raw = readOnly ? new DatabaseSync(file, { readOnly: true }) : new DatabaseSync(file);
    const busyTimeout = options.busyTimeout ?? 5000;
    if (busyTimeout > 0) raw.exec(`PRAGMA busy_timeout = ${Math.trunc(busyTimeout)}`);
    if (file !== ':memory:') {
        if (!readOnly && options.wal !== false) {
            try {
                raw.exec('PRAGMA journal_mode = WAL');
            } catch {
                // 某些文件系统（网络盘）不支持 WAL：退回原模式也能跑，别把启动搞挂
            }
        }
    }
    const db = options.onQuery === undefined ? raw : instrumentDb(raw, options.onQuery);
    return db as unknown as DbWriter;
}

// Phase 2：异步端口（inline / isolated worker 可配）
export * from './async';
