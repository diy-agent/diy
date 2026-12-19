// api.db.query 的护栏（server/db-read.ts）：只读连接 / 单语句 / 行数与字节上限。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
    assertReadOnlySingleStatement,
    createDbReader,
    DB_QUERY_DEFAULT_LIMIT,
    DB_QUERY_MAX_BYTES,
} from '../server/db-read';

describe('api.db.query —— 只读查库护栏', () => {
    let dir: string;
    let dbPath: string;
    beforeAll(() => {
        dir = mkdtempSync(join(tmpdir(), 'diy2-db-query-'));
        dbPath = join(dir, 'diy2.db');
        const db = new DatabaseSync(dbPath);
        db.exec(`
            CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT);
            INSERT INTO t (name) VALUES ('a'), ('b'), ('c');
            CREATE TABLE many (n INTEGER);
        `);
        const insert = db.prepare('INSERT INTO many (n) VALUES (?)');
        for (let i = 0; i < DB_QUERY_DEFAULT_LIMIT + 5; i++) insert.run(i);
        db.close();
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    it('SELECT 返回列与行（独立只读连接）', () => {
        const out = createDbReader(dbPath).query({ sql: 'SELECT id, name FROM t ORDER BY id' });
        expect(out.columns).toEqual(['id', 'name']);
        expect(out.rows).toEqual([
            { id: 1, name: 'a' },
            { id: 2, name: 'b' },
            { id: 3, name: 'c' },
        ]);
        expect(out.count).toBe(3);
        expect(out.truncated).toBe(false);
    });

    it('位置参数按 ? 顺序传', () => {
        const out = createDbReader(dbPath).query({ sql: 'SELECT name FROM t WHERE id = ?', params: [2] });
        expect(out.rows).toEqual([{ name: 'b' }]);
    });

    it('写语句被拒：只读校验 + 只读连接两道', () => {
        const reader = createDbReader(dbPath);
        expect(() => reader.query({ sql: "INSERT INTO t (name) VALUES ('z')" })).toThrow(/只允许只读查询/);
        expect(() => reader.query({ sql: 'DELETE FROM t' })).toThrow(/只允许只读查询/);
        // 绕过关键字校验的写语句（WITH 开头）会被只读连接自己拒
        expect(() => reader.query({ sql: "WITH x AS (SELECT 1) INSERT INTO t (name) SELECT 'z' FROM x" })).toThrow(
            /readonly/i,
        );
        // 库里没被写进去
        expect(reader.query({ sql: 'SELECT COUNT(*) AS n FROM t' }).rows).toEqual([{ n: 3 }]);
    });

    it('多条语句被拒（node:sqlite 的 prepare 只编第一条、不报错 —— 必须自己拦）', () => {
        expect(() => assertReadOnlySingleStatement('SELECT 1; SELECT 2')).toThrow(/单条/);
        expect(() => assertReadOnlySingleStatement('SELECT 1; INSERT INTO t (name) VALUES (\'z\')')).toThrow(/单条/);
        expect(() => assertReadOnlySingleStatement('SELECT 1;')).not.toThrow();
        expect(() => assertReadOnlySingleStatement('SELECT 1; -- 尾注释')).not.toThrow();
    });

    it('字符串 / 注释里的分号不算多语句', () => {
        expect(() => assertReadOnlySingleStatement("SELECT * FROM t WHERE name = 'a;b'")).not.toThrow();
        expect(() => assertReadOnlySingleStatement('SELECT /* ; */ 1')).not.toThrow();
        expect(() => assertReadOnlySingleStatement('-- 注释\nSELECT 1')).not.toThrow();
        expect(() => assertReadOnlySingleStatement('/* 头注释 */ SELECT 1')).not.toThrow();
    });

    it('WITH / EXPLAIN / PRAGMA 放行；空串与纯注释被拒', () => {
        expect(() => assertReadOnlySingleStatement('WITH x AS (SELECT 1) SELECT * FROM x')).not.toThrow();
        expect(() => assertReadOnlySingleStatement('EXPLAIN QUERY PLAN SELECT * FROM t')).not.toThrow();
        expect(() => assertReadOnlySingleStatement('PRAGMA table_info(t)')).not.toThrow();
        expect(() => assertReadOnlySingleStatement('   ')).toThrow(/不能为空/);
        expect(() => assertReadOnlySingleStatement('-- only comment')).toThrow(/注释/);
    });

    it('默认 limit 200：超了标 truncated', () => {
        const out = createDbReader(dbPath).query({ sql: 'SELECT n FROM many ORDER BY n' });
        expect(out.count).toBe(DB_QUERY_DEFAULT_LIMIT);
        expect(out.truncated).toBe(true);
    });

    it('limit 显式给 5 就只回 5 行', () => {
        const out = createDbReader(dbPath).query({ sql: 'SELECT n FROM many ORDER BY n', limit: 5 });
        expect(out.rows.map((row) => row['n'])).toEqual([0, 1, 2, 3, 4]);
        expect(out.truncated).toBe(true);
    });

    it('字节上限 64KB：大行让 rows 提前收手并标 truncated', () => {
        const reader = createDbReader(dbPath);
        const big = 'x'.repeat(20_000);
        // 建表走只读之外的路（写语句本口不放），所以用另一条连接先塞
        const w = new DatabaseSync(dbPath);
        w.exec('CREATE TABLE big (s TEXT)');
        const ins = w.prepare('INSERT INTO big (s) VALUES (?)');
        for (let i = 0; i < 10; i++) ins.run(big);
        w.close();
        const out = reader.query({ sql: 'SELECT s FROM big' });
        expect(out.truncated).toBe(true);
        expect(out.rows.length).toBeLessThan(10);
        const bytes = out.rows.reduce((sum, row) => sum + Buffer.byteLength(JSON.stringify(row), 'utf8'), 0);
        expect(bytes).toBeLessThanOrEqual(DB_QUERY_MAX_BYTES);
    });

    it('语法错误带回 sqlite 的错（不吞）', () => {
        expect(() => createDbReader(dbPath).query({ sql: 'SELECT * FROM no_such_table' })).toThrow(/no such table/);
    });
});
