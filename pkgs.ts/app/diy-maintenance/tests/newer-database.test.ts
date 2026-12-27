// newer-database.test.ts —— 内容回滚后「库比当前代码新」的识别与可读错误（拒绝启动的依据）。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';

import { DB_NEWER_ERROR_CODE, newerDatabaseErrorOf, probeMigration } from '../src/migrate-mode';

const dirs: string[] = [];
function tmp(): string {
    const dir = mkdtempSync(join(tmpdir(), 'diy-newer-db-'));
    dirs.push(dir);
    return dir;
}
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function dbWithMigrationIds(ids: string[]): string {
    const home = tmp();
    const dbPath = join(home, 'diy.db');
    const db = new DatabaseSync(dbPath);
    db.exec(
        `CREATE TABLE migration_history (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            applied_at INTEGER NOT NULL,
            baseline INTEGER NOT NULL DEFAULT 0,
            checksum TEXT
        )`,
    );
    for (const id of ids) {
        db.prepare('INSERT INTO migration_history (id, title, applied_at) VALUES (?, ?, ?)').run(id, id, Date.now());
    }
    db.close();
    return dbPath;
}

describe('newerDatabaseErrorOf', () => {
    it('库里有当前代码不认识的迁移记录 → 返回可读错误（含 id / 备份路径 / 处理办法）', () => {
        const home = '/tmp/diy-home-example';
        const got = newerDatabaseErrorOf({ unknown: ['999-future-step', '998-another'] }, home);
        expect(got).not.toBeNull();
        expect(got!.code).toBe(DB_NEWER_ERROR_CODE);
        expect(got!.unknown).toEqual(['999-future-step', '998-another']);
        expect(got!.message).toContain('999-future-step');
        expect(got!.message).toContain('拒绝启动');
        expect(got!.message).toContain('migration/run');
        expect(got!.message).toContain(home);
        expect(got!.message).toContain('较新的内容版本');
    });

    it('没有不认识的迁移 → null（正常启动）', () => {
        expect(newerDatabaseErrorOf({ unknown: [] }, '/tmp/home')).toBeNull();
    });

    it('probeMigration 真读到未知迁移记账（只读、不改库）', () => {
        const dbPath = dbWithMigrationIds(['worker-leases', '999-from-newer-content']);
        const probe = probeMigration(dbPath);
        expect(probe.unknown).toContain('999-from-newer-content');
        // 已知迁移反而不在 unknown 里
        expect(probe.unknown).not.toContain('worker-leases');
        const err = newerDatabaseErrorOf(probe, '/tmp/home');
        expect(err).not.toBeNull();
        expect(err!.message).toContain('999-from-newer-content');
    });
});
