// open-db.test.ts —— @diy-agent/sqlite 端口：openDb 默认口径 / 只读分权 / onQuery 钩子。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { openDb, sqlKindOf, type DbQueryEvent } from '../src/index';

let dir = '';
afterEach(() => {
    if (dir !== '') rmSync(dir, { recursive: true, force: true });
    dir = '';
});

describe('openDb —— 唯一开库口', () => {
    it('读写连接：默认 busy_timeout 5000 + WAL；读写正常', () => {
        dir = mkdtempSync(join(tmpdir(), 'diy2-sqlite-'));
        const file = join(dir, 'x.db');
        const db = openDb(file);
        db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
        db.prepare('INSERT INTO t (v) VALUES (?)').run('a');
        expect(db.prepare('SELECT v FROM t WHERE id = ?').get(1)).toEqual({ v: 'a' });
        expect(db.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 });
        expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
        db.close();
    });

    it('只读连接：SQLite 拒写；busy_timeout 也设（不再缺省 0）', () => {
        dir = mkdtempSync(join(tmpdir(), 'diy2-sqlite-ro-'));
        const file = join(dir, 'x.db');
        const w = openDb(file);
        w.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
        w.close();
        const r = openDb(file, { readOnly: true });
        expect(r.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 });
        // 类型上 DbReader 的语句没有 run；运行时也由只读连接拒
        const stmt = r.prepare('INSERT INTO t (id) VALUES (1)') as unknown as { run: () => void };
        expect(() => stmt.run()).toThrow(/readonly/i);
        r.close();
    });

    it('onQuery 钩子：exec 与语句都报 kind + durationMs（不带 SQL 正文）', () => {
        const events: DbQueryEvent[] = [];
        const db = openDb(':memory:', { onQuery: (event) => events.push(event) });
        db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
        db.prepare('INSERT INTO t (v) VALUES (?)').run('x');
        db.prepare('SELECT * FROM t').all();
        expect(events.map((event) => event.kind)).toEqual(['ddl', 'insert', 'select']);
        for (const event of events) {
            expect(Object.keys(event).sort()).toEqual(['durationMs', 'kind']);
            expect(typeof event.durationMs).toBe('number');
        }
        db.close();
    });

    it('sqlKindOf 分类', () => {
        expect(sqlKindOf('SELECT 1')).toBe('select');
        expect(sqlKindOf('WITH x AS (SELECT 1) SELECT * FROM x')).toBe('select');
        expect(sqlKindOf('INSERT INTO t VALUES (1)')).toBe('insert');
        expect(sqlKindOf('UPDATE t SET v = 1')).toBe('update');
        expect(sqlKindOf('DELETE FROM t')).toBe('delete');
        expect(sqlKindOf('PRAGMA user_version')).toBe('pragma');
        expect(sqlKindOf('ALTER TABLE t ADD COLUMN c TEXT')).toBe('ddl');
        expect(sqlKindOf('-- c\nSELECT 1')).toBe('select');
    });
});
