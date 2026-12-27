// 数据根改名迁移（diy `~/.diy2` → diy `~/.diy`）的单测：判据三态 + 迁移形状 + 启动自动侦测的三条路。
//
// 全是真文件系统（临时目录）：这条逻辑错一次就是搬错/丢数据，不能只测纯函数。
// 路径全部显式传（target / legacy）—— 不碰真实家目录。

import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { adoptLegacyDbFileName, autoMigrateHome, classifyHomeMigration, migrateHome } from '../src/home-migrate';

const dirs: string[] = [];
function tmp(): string {
    const dir = mkdtempSync(join(tmpdir(), 'diy-home-migrate-'));
    dirs.push(dir);
    return dir;
}
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 造一份「旧 diy 数据根」：有旧名库文件 diy2.db + 几样典型条目 + migration/ 备份区 */
function seedLegacy(legacy: string): void {
    mkdirSync(join(legacy, 'migration'), { recursive: true });
    writeFileSync(join(legacy, 'diy2.db'), 'legacy-db');
    writeFileSync(join(legacy, 'app.port'), '5192');
    mkdirSync(join(legacy, 'tasks'), { recursive: true });
    writeFileSync(join(legacy, 'tasks', 'a.json'), '{}');
}

/** 一条活实例的注册表记录（形状满足 registry.parseRecord） */
function writeRecord(registry: string, pid: number, home: string): void {
    mkdirSync(registry, { recursive: true });
    writeFileSync(
        join(registry, `${String(pid)}.json`),
        JSON.stringify({ pid, port: 5192, app: 'diy', diyHome: home, launch: 'prod', env: 'production' }),
    );
}

describe('classifyHomeMigration', () => {
    it('旧家没 diy2.db → none（没东西可迁 / 已迁过）', async () => {
        const root = tmp();
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        mkdirSync(legacy, { recursive: true });
        writeFileSync(join(legacy, 'model.yaml'), 'x');
        expect((await classifyHomeMigration({ target, legacy })).kind).toBe('none');
    });

    it('旧家有、新家没有 → ready', async () => {
        const root = tmp();
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        seedLegacy(legacy);
        expect((await classifyHomeMigration({ target, legacy })).kind).toBe('ready');
    });

    it('两家都有 diy.db → conflict（不猜）', async () => {
        const root = tmp();
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        seedLegacy(legacy);
        mkdirSync(target, { recursive: true });
        writeFileSync(join(target, 'diy.db'), 'target-db');
        expect((await classifyHomeMigration({ target, legacy })).kind).toBe('conflict');
    });
});

describe('migrateHome', () => {
    it('旧家内容搬到新家；旧 ~/.diy（diy1 目录）归档进 ~/.diy2/migration/old-diy；migration 留原地并留软链', async () => {
        const root = tmp();
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        seedLegacy(legacy);
        // 新家已有 diy1 时代旧目录（没有 diy.db）
        mkdirSync(join(target, 'agents'), { recursive: true });
        writeFileSync(join(target, 'model.yaml'), 'old-diy1');
        writeFileSync(join(target, 'agents', 'bot-1.json'), '{}');

        const result = await migrateHome({ target, legacy });

        // 旧家条目全到了新家（含隐藏条目以外的普通条目；migration 不搬）
        expect(existsSync(join(target, 'diy.db'))).toBe(true);
        expect(readFileSync(join(target, 'diy.db'), 'utf8')).toBe('legacy-db');
        expect(existsSync(join(target, 'app.port'))).toBe(true);
        expect(existsSync(join(target, 'tasks', 'a.json'))).toBe(true);
        expect(result.moved).toContain('diy.db');
        expect(result.moved).not.toContain('migration');
        // 旧家只剩 migration/（备份区）
        expect(existsSync(join(legacy, 'migration'))).toBe(true);
        expect(existsSync(join(legacy, 'diy2.db'))).toBe(false);
        // diy1 旧内容进了归档，没被覆盖丢
        expect(result.archived).toBe(join(legacy, 'migration', 'old-diy'));
        expect(readFileSync(join(result.archived!, 'model.yaml'), 'utf8')).toBe('old-diy1');
        expect(existsSync(join(result.archived!, 'agents', 'bot-1.json'))).toBe(true);
        // 兼容软链
        expect(result.linked).toBe(true);
        expect(readlinkSync(join(target, 'migration'))).toBe(join(legacy, 'migration'));
    });

    it('设备级注册表 ~/.diy/dev 不随旧 diy1 内容归档：搬完还在 ~/.diy/dev', async () => {
        const root = tmp();
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        seedLegacy(legacy);
        mkdirSync(join(target, 'dev', 'apps'), { recursive: true });
        writeFileSync(join(target, 'dev', 'apps', '1.json'), '{}');

        const result = await migrateHome({ target, legacy });

        expect(existsSync(join(target, 'dev', 'apps', '1.json'))).toBe(true);
        expect(result.archived).toBeNull();
        expect(existsSync(join(result.archived ?? legacy, 'migration', 'old-diy', 'dev'))).toBe(false);
    });

    it('conflit / none 直接抛错，不动任何文件', async () => {
        const root = tmp();
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        await expect(migrateHome({ target, legacy })).rejects.toThrow(/没有可迁的旧数据根/);

        seedLegacy(legacy);
        mkdirSync(target, { recursive: true });
        writeFileSync(join(target, 'diy.db'), 'target-db');
        await expect(migrateHome({ target, legacy })).rejects.toThrow(/都有库文件/);
        expect(readFileSync(join(target, 'diy.db'), 'utf8')).toBe('target-db');
    });

    it('幂等：迁过之后再判是 none（旧家只剩 migration/）', async () => {
        const root = tmp();
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        seedLegacy(legacy);
        await migrateHome({ target, legacy });
        expect((await classifyHomeMigration({ target, legacy })).kind).toBe('none');
    });
});

describe('autoMigrateHome', () => {
    it('不是缺省生产根（显式 --home 别处）→ 什么都不做', async () => {
        const root = tmp();
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        seedLegacy(legacy);
        const out = await autoMigrateHome({ home: join(root, 'elsewhere'), target, legacy });
        expect(out.kind).toBe('none');
        expect(out.notes).toEqual([]);
        expect(existsSync(join(legacy, 'diy2.db'))).toBe(true);
    });

    it('旧家是 ready 且没活实例 → 直接迁好，带说明', async () => {
        const root = tmp();
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        const registry = join(root, 'registry');
        seedLegacy(legacy);
        const out = await autoMigrateHome({ home: target, target, legacy, registryDir: registry });
        expect(out.kind).toBe('migrated');
        expect(out.notes.join('\n')).toContain(legacy);
        expect(existsSync(join(target, 'diy.db'))).toBe(true);
        expect(existsSync(join(legacy, 'diy2.db'))).toBe(false);
    });

    it('旧家上还有活实例 → 不迁，提示先停（pid 写进说明）', async () => {
        const root = tmp();
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        const registry = join(root, 'registry');
        seedLegacy(legacy);
        writeRecord(registry, 4242, legacy);

        const out = await autoMigrateHome({
            home: target,
            target,
            legacy,
            registryDir: registry,
            alive: (pid) => pid === 4242,
        });
        expect(out.kind).toBe('blocked');
        expect(out.blocked).toEqual({ reason: 'legacy-live', pids: [4242] });
        expect(out.notes.join('\n')).toContain('4242');
        expect(existsSync(join(legacy, 'diy2.db'))).toBe(true);
        expect(existsSync(join(target, 'diy.db'))).toBe(false);
    });

    it('两家都有 diy.db（conflict）→ 不猜，说明里指路 diy migrate-home', async () => {
        const root = tmp();
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        const registry = join(root, 'registry');
        seedLegacy(legacy);
        mkdirSync(target, { recursive: true });
        writeFileSync(join(target, 'diy.db'), 'target-db');

        const out = await autoMigrateHome({ home: target, target, legacy, registryDir: registry });
        expect(out.kind).toBe('blocked');
        expect(out.blocked).toEqual({ reason: 'conflict' });
        expect(out.notes.join('\n')).toContain('migrate-home');
        expect(readFileSync(join(target, 'diy.db'), 'utf8')).toBe('target-db');
    });

    it('新家本身是指到别的盘的软链（c-vn7 实况：~/.diy -> /d/.diy）也能迁：内容进软链目标，软链不动', async () => {
        const root = tmp();
        const real = join(root, 'other-disk-diy');
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        mkdirSync(real, { recursive: true });
        writeFileSync(join(real, 'diy1.txt'), 'old');
        symlinkSync(real, target, 'dir');
        seedLegacy(legacy);

        expect((await classifyHomeMigration({ target, legacy })).kind).toBe('ready');
        const result = await migrateHome({ target, legacy });
        // 软链还是软链，内容落在它的目标里
        expect(lstatSync(target).isSymbolicLink()).toBe(true);
        expect(readFileSync(join(real, 'diy.db'), 'utf8')).toBe('legacy-db');
        // 旧 diy1 内容归档
        expect(result.archived).toContain('old-diy');
        expect(readFileSync(join(result.archived!, 'diy1.txt'), 'utf8')).toBe('old');
    });
});

describe('adoptLegacyDbFileName', () => {
    it('旧名 diy2.db 三件套 → 新名 diy.db（-wal / -shm 一起改）', async () => {
        const home = tmp();
        writeFileSync(join(home, 'diy2.db'), 'db');
        writeFileSync(join(home, 'diy2.db-wal'), 'wal');
        writeFileSync(join(home, 'diy2.db-shm'), 'shm');
        expect(await adoptLegacyDbFileName(home)).toBe(join(home, 'diy.db'));
        expect(existsSync(join(home, 'diy.db'))).toBe(true);
        expect(readFileSync(join(home, 'diy.db-wal'), 'utf8')).toBe('wal');
        expect(readFileSync(join(home, 'diy.db-shm'), 'utf8')).toBe('shm');
        expect(existsSync(join(home, 'diy2.db'))).toBe(false);
    });

    it('已有 diy.db / 两个都没有 → 不动（返回 null）', async () => {
        const home = tmp();
        expect(await adoptLegacyDbFileName(home)).toBeNull();
        writeFileSync(join(home, 'diy.db'), 'new');
        writeFileSync(join(home, 'diy2.db'), 'old');
        expect(await adoptLegacyDbFileName(home)).toBeNull();
        expect(readFileSync(join(home, 'diy.db'), 'utf8')).toBe('new');
    });
});
