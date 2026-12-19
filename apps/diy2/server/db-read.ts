// db-read.ts —— run_code 的只读查库口（`api.db.query`）。
//
// 为什么要有（2026-12-18 用户）：「sqlite3 命令在用户机器上不一定有，所以需要提供一个
// code api 专门 read db，这样如果没提供的 API，可以方便自己 sql 检索，甚至修复问题」。
// 没有现成 RPC 时，模型应该能用一条 SQL 直接查 `~/.diy2/diy2.db`（chat_entries /
// agent_session_messages / work_units / work_batches …），而不是 bash 拼 CLI。
//
// ── 三道护栏（缺一条就变成「任意 SQL 写库」的后门）──
//   1. 独立连接、`readOnly: true` 打开 —— 写语句由 sqlite 自己拒（attempt to write a readonly database）；
//   2. 只放行单条 SELECT / WITH / EXPLAIN / PRAGMA 开头 —— `node:sqlite` 的 `prepare`
//      对 `SELECT 1; SELECT 2` **不报错**（只编第一条），多语句只能自己扫；
//   3. 行数（缺省 200 / 上限 1000）与正文（64KB）双上限，超出标 `truncated: true`。
//
// 不做的事：不解释 SQL、不改写 SQL、不提供「写」入口（修复问题先人工 / 另开口子）。

import { DatabaseSync } from 'node:sqlite';

/** 缺省最多返回多少行（`api.db.query` 不传 `limit` 时） */
export const DB_QUERY_DEFAULT_LIMIT = 200;
/** `limit` 上限（schema 里已用 zod 钉住，这里是函数层的兜底） */
export const DB_QUERY_MAX_LIMIT = 1000;
/** 回包 `rows` 的 JSON 总字节上限（64KB；`run_code` 返回值本身也有 64KB 预算） */
export const DB_QUERY_MAX_BYTES = 64 * 1024;

export interface DbQueryInput {
    sql: string;
    params?: ReadonlyArray<string | number | null>;
    limit?: number;
}

export interface DbQueryResult {
    /** 列名（按 select 顺序；`stmt.columns()` 的原序） */
    columns: string[];
    /** 值都是 JSON 可序列化的（BLOB 会变成其字节对象） */
    rows: Array<Record<string, unknown>>;
    /** 本次返回的行数（= rows.length；总数用 SQL 自己 COUNT(*) 或看 truncated） */
    count: number;
    /** 行数或正文超上限被截断（还有更多行没返回） */
    truncated: boolean;
    durationMs: number;
}

/** 剥掉开头的空白与 SQL 注释（`-- …` / `/* … *\/`），拿第一条真实语句 */
function stripLeadingComments(input: string): string {
    let i = 0;
    while (i < input.length) {
        while (i < input.length && /\s/.test(input[i] ?? '')) i++;
        if (input.startsWith('--', i)) {
            const nl = input.indexOf('\n', i);
            if (nl === -1) return '';
            i = nl + 1;
            continue;
        }
        if (input.startsWith('/*', i)) {
            const end = input.indexOf('*/', i + 2);
            if (end === -1) return '';
            i = end + 2;
            continue;
        }
        break;
    }
    return input.slice(i);
}

/** 从 `;` 之后剥掉空白 / 注释，还剩什么（空串 = 只有尾随分号） */
function restAfterSemicolon(input: string): string {
    return stripLeadingComments(input).trim();
}

/**
 * 校验「单条只读语句」—— 不通过就抛（错误文案直接给模型看，要说清哪条不行）。
 *
 * 扫描要跳过字符串 / 引号标识符 / 注释里的 `;`（`WHERE x = 'a;b'` 是合法单条），
 * 否则会把正常 SQL 误判成多语句。写语句的第二道保险在连接层（readOnly）。
 */
export function assertReadOnlySingleStatement(sql: string): void {
    const trimmed = sql.trim();
    if (trimmed === '') throw new Error('sql 不能为空', { cause: { code: 'db/sql-empty' } });
    const head = stripLeadingComments(trimmed);
    if (head === '') throw new Error('sql 里只有注释，没有语句', { cause: { code: 'db/sql-comment-only' } });
    if (!/^(SELECT|WITH|EXPLAIN|PRAGMA)\b/i.test(head)) {
        throw new Error('只允许只读查询（SELECT / WITH / EXPLAIN / PRAGMA 开头）；写语句与其它命令一律拒绝', {
            cause: { code: 'db/sql-not-readonly' },
        });
    }
    let i = 0;
    const n = head.length;
    while (i < n) {
        const ch = head[i] ?? '';
        if (ch === "'" || ch === '"' || ch === '`') {
            const quote = ch;
            i++;
            let closed = false;
            while (i < n) {
                if (head[i] === quote) {
                    if (head[i + 1] === quote) {
                        i += 2;
                        continue;
                    }
                    i++;
                    closed = true;
                    break;
                }
                i++;
            }
            if (!closed) throw new Error('sql 里的字符串 / 引号标识符没有闭合', { cause: { code: 'db/sql-unterminated' } });
            continue;
        }
        if (ch === '[') {
            const end = head.indexOf(']', i + 1);
            if (end === -1) throw new Error('sql 里的 [标识符] 没有闭合', { cause: { code: 'db/sql-unterminated' } });
            i = end + 1;
            continue;
        }
        if (ch === '-' && head[i + 1] === '-') {
            const nl = head.indexOf('\n', i + 2);
            i = nl === -1 ? n : nl + 1;
            continue;
        }
        if (ch === '/' && head[i + 1] === '*') {
            const end = head.indexOf('*/', i + 2);
            if (end === -1) throw new Error('sql 里的 /* 注释没有闭合', { cause: { code: 'db/sql-unterminated' } });
            i = end + 2;
            continue;
        }
        if (ch === ';') {
            if (restAfterSemicolon(head.slice(i + 1)) !== '') {
                throw new Error('只允许单条 SQL 语句（不能一次带多条）', { cause: { code: 'db/sql-multi-statement' } });
            }
            return;
        }
        i++;
    }
}

/**
 * 造一个只读查询器（连接懒开；一个实例一份）。
 *
 * 为什么懒开：app 刚起时库可能还在迁移 / 还没准备好，而 `db.query` 是低频工具口 ——
 * 第一次真被调用时才打开；失败不缓存（下次重试重新开）。
 */
export function createDbReader(dbPath: string): { query(input: DbQueryInput): DbQueryResult } {
    let conn: DatabaseSync | undefined;
    const open = (): DatabaseSync => {
        conn ??= new DatabaseSync(dbPath, { readOnly: true });
        return conn;
    };
    return {
        query(input: DbQueryInput): DbQueryResult {
            assertReadOnlySingleStatement(input.sql);
            const rawLimit = input.limit ?? DB_QUERY_DEFAULT_LIMIT;
            if (!Number.isFinite(rawLimit) || rawLimit < 1) {
                throw new Error('limit 必须是 ≥1 的整数', { cause: { code: 'db/bad-limit' } });
            }
            const limit = Math.min(Math.trunc(rawLimit), DB_QUERY_MAX_LIMIT);
            const params = input.params ?? [];
            const started = performance.now();
            const statement = open().prepare(input.sql);
            const columns = statement.columns().map((column) => column.name);
            const rows: Array<Record<string, unknown>> = [];
            let bytes = 0;
            let truncated = false;
            for (const row of statement.iterate(...params)) {
                if (rows.length >= limit) {
                    truncated = true;
                    break;
                }
                const plain = { ...(row as Record<string, unknown>) };
                const size = Buffer.byteLength(JSON.stringify(plain), 'utf8');
                if (bytes + size > DB_QUERY_MAX_BYTES) {
                    truncated = true;
                    break;
                }
                rows.push(plain);
                bytes += size;
            }
            return {
                columns,
                rows,
                count: rows.length,
                truncated,
                durationMs: Math.round((performance.now() - started) * 10) / 10,
            };
        },
    };
}
