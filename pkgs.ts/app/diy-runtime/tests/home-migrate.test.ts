// 数据根改名迁移（diy `~/.diy2` → diy `~/.diy`）的单测：判据四态 + 迁移形状 + 启动自动侦测。
//
// 全是真文件系统（临时目录）：这条逻辑错一次就是搬错/丢数据，不能只测纯函数。
// 路径全部显式传（target / legacy）—— 不碰真实家目录。

import {
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
    adoptLegacyDbFileName,
    autoMigrateHome,
    autoSettleHomeMigration,
    backupOldHome,
    classifyHomeMigration,
    migrateHome,
    needsHomeMigrationSync,
    planHomeMigration,
    retireLegacyHome,
} from '../src/home-migrate';

const dirs: string[] = [];
function tmp(): string {
    const dir = mkdtempSync(join(tmpdir(), 'diy-home-migrate-'));
    dirs.push(dir);
    return dir;
}
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 造一份「旧 diy 数据根」：有旧名库文件 diy2.db（三件套）+ 几样典型条目 */
function seedLegacy(legacy: string): void {
    mkdirSync(join(legacy, 'migration', 'run'), { recursive: true });
    writeFileSync(join(legacy, 'migration', 'run', 'old.json'), '{}');
    writeFileSync(join(legacy, 'diy2.db'), 'legacy-db');
    writeFileSync(join(legacy, 'diy2.db-wal'), 'wal');
    writeFileSync(join(legacy, 'diy2.db-shm'), 'shm');
    writeFileSync(join(legacy, 'app.port'), '5192');
    mkdirSync(join(legacy, 'tasks'), { recursive: true });
    writeFileSync(join(legacy, 'tasks', 'a.json'), '{}');
}

/** 造一份新家里的 diy1 旧目录（没有现行库 diy.db） */
function seedOldTarget(target: string): void {
    mkdirSync(join(target, 'agents'), { recursive: true });
    writeFileSync(join(target, 'model.yaml'), 'old-diy1');
    writeFileSync(join(target, 'agents', 'bot-1.json'), '{}');
}

describe('classifyHomeMigration', () => {
    it('旧家没库、新家也没有 → none', async () => {
        const root = tmp();
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        expect((await classifyHomeMigration({ target, legacy })).kind).toBe('none');
    });

    it('旧家没库、新家有个旧 diy1 目录 → cleanup（腾空）', async () => {
        const root = tmp();
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        seedOldTarget(target);
        expect((await classifyHomeMigration({ target, legacy })).kind).toBe('cleanup');
    });

    it('旧家有库、新家只有旧 diy1 目录（哪怕里面有试验期 diy2.db）→ ready（不算冲突）', async () => {
        const root = tmp();
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        seedLegacy(legacy);
        seedOldTarget(target);
        writeFileSync(join(target, 'diy2.db'), 'experimental');
        expect((await classifyHomeMigration({ target, legacy })).kind).toBe('ready');
    });

    it('旧家有库、新家也有现行 diy.db → conflict（不猜）', async () => {
        const root = tmp();
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        seedLegacy(legacy);
        mkdirSync(target, { recursive: true });
        writeFileSync(join(target, 'diy.db'), 'target-db');
        expect((await classifyHomeMigration({ target, legacy })).kind).toBe('conflict');
    });

    it('旧家没库、新家已有 diy.db → none（已是新数据根）', async () => {
        const root = tmp();
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        mkdirSync(target, { recursive: true });
        writeFileSync(join(target, 'diy.db'), 'new');
        expect((await classifyHomeMigration({ target, legacy })).kind).toBe('none');
    });

    it('全新安装：新家只有 Electron 启动时建的 electron_user_data → none（不算旧残留）', async () => {
        const root = tmp();
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        // setAppUserDataEarly 在判迁移之前就 mkdir 了这个目录（全新安装时 ~/.diy 只有它）
        mkdirSync(join(target, 'electron_user_data'), { recursive: true });
        expect((await classifyHomeMigration({ target, legacy })).kind).toBe('none');
        expect(needsHomeMigrationSync({ home: target, target, legacy })).toBe(false);
        expect((await planHomeMigration({ home: target, target, legacy })).kind).toBe('none');
    });

    it('新家除了 electron_user_data 还有别的旧内容 → 仍是 cleanup', async () => {
        const root = tmp();
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        seedOldTarget(target);
        mkdirSync(join(target, 'electron_user_data'), { recursive: true });
        expect((await classifyHomeMigration({ target, legacy })).kind).toBe('cleanup');
        expect(needsHomeMigrationSync({ home: target, target, legacy })).toBe(true);
    });
});

describe('needsHomeMigrationSync', () => {
    it('与 classify 的关键分支一致（ready / cleanup / conflict / none）', async () => {
        const root = tmp();
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        expect(needsHomeMigrationSync({ home: target, target, legacy })).toBe(false);

        seedOldTarget(target);
        expect(needsHomeMigrationSync({ home: target, target, legacy })).toBe(true);

        seedLegacy(legacy);
        expect(needsHomeMigrationSync({ home: target, target, legacy })).toBe(true);

        writeFileSync(join(target, 'diy.db'), 'target-db');
        // conflict 不改名 target（只把旧家整份改名备份）→ userData 留在 target，单实例锁不失效
        expect(needsHomeMigrationSync({ home: target, target, legacy })).toBe(false);

        // 显式 --home 别处：不碰迁移
        expect(needsHomeMigrationSync({ home: join(root, 'other'), target, legacy })).toBe(false);
    });
});

describe('migrateHome', () => {
    it('旧 ~/.diy 整份改名 ~/.diy1.backup（不拷贝）；旧家条目搬进新家且库改现行名；旧家空壳删掉', async () => {
        const root = tmp();
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        seedLegacy(legacy);
        seedOldTarget(target);

        const result = await migrateHome({ target, legacy });

        // 新家：旧家条目 + 库改名（三件套）
        expect(readFileSync(join(target, 'diy.db'), 'utf8')).toBe('legacy-db');
        expect(readFileSync(join(target, 'diy.db-wal'), 'utf8')).toBe('wal');
        expect(readFileSync(join(target, 'diy.db-shm'), 'utf8')).toBe('shm');
        expect(existsSync(join(target, 'diy2.db'))).toBe(false);
        expect(existsSync(join(target, 'app.port'))).toBe(true);
        expect(existsSync(join(target, 'tasks', 'a.json'))).toBe(true);
        // migration 备份区也跟着搬过来（diy2 名字退休，不留原地）
        expect(existsSync(join(target, 'migration', 'run', 'old.json'))).toBe(true);
        expect(result.moved).toContain('diy.db');
        expect(result.moved).toContain('migration');
        // 旧家空壳删掉
        expect(existsSync(legacy)).toBe(false);
        expect(result.removedLegacy).toBe(true);
        // 旧 diy1 内容整份改名到 ~/.diy1.backup，内容原样
        expect(result.backup).toBe(join(root, '.diy1.backup'));
        expect(readFileSync(join(result.backup!, 'model.yaml'), 'utf8')).toBe('old-diy1');
        expect(existsSync(join(result.backup!, 'agents', 'bot-1.json'))).toBe(true);
        expect(existsSync(join(result.backup!, 'diymigrations'))).toBe(false);
    });

    it('备份名已被占用 → 带时间戳，不覆盖旧备份', async () => {
        const root = tmp();
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        seedLegacy(legacy);
        seedOldTarget(target);
        mkdirSync(join(root, '.diy1.backup'), { recursive: true });
        writeFileSync(join(root, '.diy1.backup', 'keep.txt'), 'old-backup');

        const result = await migrateHome({ target, legacy, now: new Date(2026, 11, 27, 23, 0, 0) });
        expect(result.backup).toBe(join(root, '.diy1.backup-20261227-230000'));
        expect(readFileSync(join(root, '.diy1.backup', 'keep.txt'), 'utf8')).toBe('old-backup');
        expect(readFileSync(join(result.backup!, 'model.yaml'), 'utf8')).toBe('old-diy1');
    });

    it('新家本身是指到别处的软链：只改软链名（→ .diy1.backup），指向的数据原地不动', async () => {
        const root = tmp();
        const real = join(root, 'other-disk-diy');
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        mkdirSync(real, { recursive: true });
        writeFileSync(join(real, 'diy1.txt'), 'old');
        symlinkSync(real, target, 'dir');
        seedLegacy(legacy);

        const result = await migrateHome({ target, legacy });

        // 新家是新建的真目录（不再指旧盘）；旧数据在备份路径后原样保留
        expect(lstatSync(target).isSymbolicLink()).toBe(false);
        expect(readFileSync(join(target, 'diy.db'), 'utf8')).toBe('legacy-db');
        expect(result.backup).toBe(join(root, '.diy1.backup'));
        expect(lstatSync(result.backup!).isSymbolicLink()).toBe(true);
        expect(readFileSync(join(real, 'diy1.txt'), 'utf8')).toBe('old');
        expect(readdirSync(real)).toContain('diy1.txt');
    });

    it('cleanup：旧家没库，只把新家旧目录改名备份并新建空目录', async () => {
        const root = tmp();
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        seedOldTarget(target);

        const result = await migrateHome({ target, legacy });
        expect(result.moved).toEqual([]);
        expect(result.backup).toBe(join(root, '.diy1.backup'));
        expect(readdirSync(target)).toEqual([]);
        expect(readFileSync(join(result.backup!, 'model.yaml'), 'utf8')).toBe('old-diy1');
    });

    it('conflict 默认抛错不动文件；force 才把现行 ~/.diy 改名备份后照迁', async () => {
        const root = tmp();
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        seedLegacy(legacy);
        mkdirSync(target, { recursive: true });
        writeFileSync(join(target, 'diy.db'), 'target-db');

        await expect(migrateHome({ target, legacy })).rejects.toThrow(/都有 diy\.db/);
        expect(readFileSync(join(target, 'diy.db'), 'utf8')).toBe('target-db');
        expect(existsSync(join(legacy, 'diy2.db'))).toBe(true);

        const result = await migrateHome({ target, legacy, force: true });
        expect(readFileSync(join(target, 'diy.db'), 'utf8')).toBe('legacy-db');
        expect(readFileSync(join(result.backup!, 'diy.db'), 'utf8')).toBe('target-db');
    });

    it('none 直接抛错，不动任何文件', async () => {
        const root = tmp();
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        await expect(migrateHome({ target, legacy })).rejects.toThrow(/没有可迁的旧数据根/);
    });

    it('幂等：迁过之后再判是 none（旧家已删）', async () => {
        const root = tmp();
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        seedLegacy(legacy);
        await migrateHome({ target, legacy });
        expect((await classifyHomeMigration({ target, legacy })).kind).toBe('none');
    });

    it('进度回调按 backup → move → done 推送', async () => {
        const root = tmp();
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        seedLegacy(legacy);
        seedOldTarget(target);
        const phases: string[] = [];
        await migrateHome({ target, legacy, onProgress: (p) => phases.push(p.phase) });
        expect(phases[0]).toBe('backup');
        expect(phases).toContain('move');
        expect(phases.at(-1)).toBe('done');
    });
});

describe('backupOldHome / retireLegacyHome', () => {
    it('backupOldHome：不存在 → null，不留痕迹', async () => {
        const root = tmp();
        expect(await backupOldHome({ target: join(root, '.diy') })).toBeNull();
    });

    it('retireLegacyHome：旧家整份改名 ~/.diy2.backup', async () => {
        const root = tmp();
        const legacy = join(root, '.diy2');
        seedLegacy(legacy);
        const out = await retireLegacyHome({ legacy });
        expect(out.backup).toBe(join(root, '.diy2.backup'));
        expect(existsSync(legacy)).toBe(false);
        expect(readFileSync(join(out.backup!, 'diy2.db'), 'utf8')).toBe('legacy-db');
        expect((await retireLegacyHome({ legacy })).backup).toBeNull();
    });
});

describe('planHomeMigration', () => {
    it('不是缺省生产根 → kind none', async () => {
        const root = tmp();
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        seedLegacy(legacy);
        const plan = await planHomeMigration({ home: join(root, 'elsewhere'), target, legacy });
        expect(plan.kind).toBe('none');
        expect(plan.livePids).toEqual([]);
        expect(plan.backup).toBeNull();
    });

    it('ready：给出备份落点、实时发现的活实例 pid 与说明', async () => {
        const root = tmp();
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        seedLegacy(legacy);
        seedOldTarget(target);
        const plan = await planHomeMigration({
            home: target,
            target,
            legacy,
            now: new Date(2026, 11, 27, 23, 0, 0),
            discover: async () => [
                {
                    app: 'diy',
                    pid: 4242,
                    port: 5192,
                    home: legacy,
                    env: 'production',
                    variant: 'prod',
                    launch: 'prod',
                    name: null,
                    tools: 'shell',
                },
            ],
        });
        expect(plan.kind).toBe('ready');
        expect(plan.backup).toBe(join(root, '.diy1.backup'));
        expect(plan.livePids).toEqual([4242]);
        expect(plan.notes.join('\n')).toContain('4242');
        expect(plan.notes.join('\n')).toContain('.diy1.backup');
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

function fakeInfo(pid: number, home: string, port = 5192) {
    return {
        app: 'diy' as const,
        pid,
        port,
        home,
        env: 'production',
        variant: 'prod',
        launch: 'prod',
        name: null,
        tools: 'shell' as const,
    };
}

const noInstances = async () => [];

describe('autoMigrateHome（委托自动迁移）', () => {
    it('不是缺省生产根（显式 --home 别处）→ 什么都不做', async () => {
        const root = tmp();
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        seedLegacy(legacy);
        const out = await autoMigrateHome({ home: join(root, 'elsewhere'), target, legacy, discover: noInstances });
        expect(out.kind).toBe('none');
        expect(out.notes).toEqual([]);
        expect(existsSync(join(legacy, 'diy2.db'))).toBe(true);
    });

    it('旧家 ready 且没活实例 → 直接迁好，带说明；旧家空壳不再留', async () => {
        const root = tmp();
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        seedLegacy(legacy);
        seedOldTarget(target);
        const out = await autoMigrateHome({ home: target, target, legacy, discover: noInstances });
        expect(out.kind).toBe('migrated');
        expect(out.notes.join('\n')).toContain(legacy);
        expect(out.notes.join('\n')).toContain('.diy1.backup');
        expect(existsSync(join(target, 'diy.db'))).toBe(true);
        expect(existsSync(legacy)).toBe(false);
        expect(existsSync(join(root, '.diy1.backup', 'model.yaml'))).toBe(true);
    });

    it('旧家上还有活实例 → 自动杀进程树并迁移（不再报「关掉它后重试」）', async () => {
        const root = tmp();
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        seedLegacy(legacy);
        let stoppedPid: number | undefined;
        let live = true;
        const out = await autoMigrateHome({
            home: target,
            target,
            legacy,
            discover: async () => (live ? [fakeInfo(4242, legacy)] : []),
            stop: async (pid) => {
                stoppedPid = pid;
                live = false;
                return true;
            },
            alive: () => live,
            retryDelayMs: 1,
        });
        expect(out.kind).toBe('migrated');
        expect(stoppedPid).toBe(4242);
        expect(out.notes.join('\n')).toContain('4242');
        expect(existsSync(join(target, 'diy.db'))).toBe(true);
        expect(existsSync(legacy)).toBe(false);
    });

    it('两家都有现行 diy.db（conflict）→ 保留现有 target，旧家整份改名备份（不猜不删）', async () => {
        const root = tmp();
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        seedLegacy(legacy);
        mkdirSync(target, { recursive: true });
        writeFileSync(join(target, 'diy.db'), 'target-db');

        const out = await autoMigrateHome({ home: target, target, legacy, discover: noInstances });
        expect(out.kind).toBe('migrated');
        expect(out.notes.join('\n')).toContain('.diy2.backup');
        expect(readFileSync(join(target, 'diy.db'), 'utf8')).toBe('target-db');
        expect(existsSync(join(root, '.diy2.backup', 'diy2.db'))).toBe(true);
        expect(existsSync(legacy)).toBe(false);
    });

    it('cleanup（旧家没数据、新家旧目录）→ 自动改名备份并腾空', async () => {
        const root = tmp();
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        seedOldTarget(target);
        const out = await autoMigrateHome({ home: target, target, legacy, discover: noInstances });
        expect(out.kind).toBe('migrated');
        expect(readdirSync(target)).toEqual([]);
        expect(readFileSync(join(root, '.diy1.backup', 'model.yaml'), 'utf8')).toBe('old-diy1');
    });
});

describe('autoSettleHomeMigration（自动重试 / 失败形状）', () => {
    it('旧实例杀不掉：自动重试到上限后返回 failed（带 pid 与 code，不抛）', async () => {
        const root = tmp();
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        seedLegacy(legacy);
        const stops: number[] = [];
        const out = await autoSettleHomeMigration({
            home: target,
            target,
            legacy,
            discover: async () => [fakeInfo(4242, legacy)],
            stop: async (pid) => {
                stops.push(pid);
                return true;
            },
            alive: () => true,
            attempts: 2,
            retryDelayMs: 1,
        });
        expect(out.kind).toBe('failed');
        expect(out.code).toBe('home-migrate/stop-failed');
        expect(out.livePids).toEqual([4242]);
        expect(stops).toEqual([4242, 4242]);
        expect(existsSync(join(legacy, 'diy2.db'))).toBe(true);
        expect(existsSync(join(target, 'diy.db'))).toBe(false);
    });

    it('非生产根 → none', async () => {
        const root = tmp();
        const out = await autoSettleHomeMigration({
            home: join(root, 'other'),
            target: join(root, '.diy'),
            legacy: join(root, '.diy2'),
            discover: noInstances,
        });
        expect(out.kind).toBe('none');
    });
});
