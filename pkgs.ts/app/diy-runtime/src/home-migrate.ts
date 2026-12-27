// home-migrate.ts —— 数据根改名迁移（2026-12-23 统一为 diy）：把旧 `~/.diy2` 搬到新家 `~/.diy`。
//
// 背景：产品改名 diy 后，生产数据根从 `~/.diy2` 回正到 `~/.diy`（diy1 用过这个名字）。
// 于是每台用过旧版 diy 的机器都有两份东西要摆平：
//   · `~/.diy2` —— 旧版数据（有旧名库文件 `diy2.db`）：要搬进新家；
//   · `~/.diy`  —— 可能还躺着 diy1 时代的旧目录（没有库文件）：要归档，不能覆盖丢。
//
// 形状（与 `scripts/migrate-home-to-diy.sh` 同口径；产品内建后那个脚本只是历史参考）：
//   1. `~/.diy` 有旧内容（且没有 diy.db）→ 整份归档到 `~/.diy2/migration/old-diy[-<ts>]`
//   2. `~/.diy2` 下除 `migration/` 外的全部条目 → 搬到 `~/.diy`（跨盘回退「拷贝 + 删源」）
//   3. `~/.diy2/migration/` 留在原地（历史迁移备份区）；`~/.diy/migration` 留兼容软链
//   4. 设备级注册表 `~/.diy/dev` 不随旧数据归档：先挪到 `~/.diy2/dev`，跟着搬家回到 `~/.diy/dev`
//
// 判据（classifyHomeMigration）只认库文件这一条硬证据，三态（旧家用它的历史名 `diy2.db`，
// 新家认现行名 `diy.db`）：
//   · `none`     —— 旧家没有库文件（没东西可迁 / 已经迁过）
//   · `ready`    —— 旧家有、新家没有 → 可以迁（新家若存在只可能是旧 diy1 目录）
//   · `conflict` —— 两家都有库文件（两份都像真数据）→ **不猜**，报出来让人选
//
// 谁在调：
//   · `diy migrate-home`（CLI 显式命令，见 diy-cli/instance.ts）：停实例 → 迁
//   · `diy web` / `diy app` 起之前：`autoMigrateHome` 自动侦测（安全才迁；旧家有活实例 / conflict 只提示）

import { cp, lstat, mkdir, readdir, rename, rm, symlink } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';

import { DB_FILE_NAME, LEGACY_DB_FILE_NAME, prodHomeDir, realHomeDir, samePath } from './config';
import { isPidAlive, readRecords, registryDir } from './registry';

/** 改名前的 diy 生产数据根：`~/.diy2`（2026-12-23 改名后不再是缺省） */
export function legacyHomeDir(): string {
    return join(realHomeDir(), '.diy2');
}

/** 迁移备份区（留在旧家原地）：`~/.diy2/migration` */
export function migrationArchiveDir(legacy: string = legacyHomeDir()): string {
    return join(legacy, 'migration');
}

export type HomeMigrationState =
    | { kind: 'none'; legacy: string; target: string }
    | { kind: 'ready'; legacy: string; target: string }
    | { kind: 'conflict'; legacy: string; target: string };

async function pathExists(path: string): Promise<boolean> {
    try {
        await lstat(path);
        return true;
    } catch {
        return false;
    }
}

async function listDir(dir: string): Promise<string[]> {
    try {
        return await readdir(dir);
    } catch {
        return [];
    }
}

/** `path` 是不是 `parent` 本身或其下的路径（字面前缀判据：注册表里记的都是 resolve 过的） */
function isSameOrUnder(path: string, parent: string): boolean {
    const a = resolve(path);
    const b = resolve(parent);
    return a === b || a.startsWith(b.endsWith(sep) ? b : b + sep);
}

function stampOf(date: Date): string {
    const p = (n: number): string => String(n).padStart(2, '0');
    return (
        `${String(date.getFullYear())}${p(date.getMonth() + 1)}${p(date.getDate())}` +
        `-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`
    );
}

/** 迁移前的判据（只读文件系统，不写）：`none` / `ready` / `conflict`（见文件头） */
export async function classifyHomeMigration(opts: { target?: string; legacy?: string } = {}): Promise<HomeMigrationState> {
    const target = resolve(opts.target ?? prodHomeDir());
    const legacy = resolve(opts.legacy ?? legacyHomeDir());
    if (!(await pathExists(join(legacy, LEGACY_DB_FILE_NAME)))) return { kind: 'none', legacy, target };
    if ((await pathExists(join(target, DB_FILE_NAME))) || (await pathExists(join(target, LEGACY_DB_FILE_NAME)))) {
        return { kind: 'conflict', legacy, target };
    }
    return { kind: 'ready', legacy, target };
}

/**
 * 库文件改名（旧名 `diy2.db` → 新名 `diy.db`，2026-12-27 统一词汇）：
 * 只在 `diy.db` 不存在且 `diy2.db` 存在时把三件套（db / -wal / -shm）一起改过去。
 *
 * **谁调**：服务端起库前（`server/index.ts` / `server/dev.ts`）—— 那时上一个进程已退出，
 * 没人握着旧文件。只读 CLI 不需要调：`dbPathOf` 会回退到旧名先照常读。
 *
 * 返回改名后的路径；没有可改的（已是新名 / 两个都没有）返回 null。
 */
export async function adoptLegacyDbFileName(home: string): Promise<string | null> {
    const current = join(home, DB_FILE_NAME);
    const legacy = join(home, LEGACY_DB_FILE_NAME);
    if (await pathExists(current)) return null;
    if (!(await pathExists(legacy))) return null;
    await rename(legacy, current);
    for (const suffix of ['-wal', '-shm']) {
        if (await pathExists(legacy + suffix)) await rename(legacy + suffix, current + suffix);
    }
    return current;
}

/**
 * 搬一个条目（文件 / 目录 / 软链）：同盘 `rename`；跨盘（如 `~/.diy` 是指到 D: 的软链，c-vn7 实况）
 * `rename` 报 EXDEV → 退回「拷贝 + 删源」。
 */
async function moveEntry(src: string, dst: string): Promise<void> {
    try {
        await rename(src, dst);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
        await cp(src, dst, { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true });
        await rm(src, { recursive: true, force: true });
    }
}

export interface HomeMigrateResult {
    legacy: string;
    target: string;
    /** 从旧家搬进新家的条目名 */
    moved: string[];
    /** 原新家里的旧内容（diy1 时代）归档到哪；没东西归档 = null */
    archived: string | null;
    /** 是否建了 `<target>/migration` 兼容软链 */
    linked: boolean;
}

/**
 * 真迁移（要求判据是 `ready`）。`none` / `conflict` 直接抛错 —— 调用方先用 `classifyHomeMigration`
 * 决定要不要叫它（`autoMigrateHome` 与 `diy migrate-home` 都这么用）。
 */
export async function migrateHome(opts: { target?: string; legacy?: string; now?: Date } = {}): Promise<HomeMigrateResult> {
    const state = await classifyHomeMigration(opts);
    if (state.kind === 'none') {
        throw new Error(`没有可迁的旧数据根：${state.legacy} 没有 ${LEGACY_DB_FILE_NAME}（没东西可迁 / 已经迁过）`, {
            cause: { code: 'home-migrate/none' },
        });
    }
    if (state.kind === 'conflict') {
        throw new Error(
            `旧数据根 ${state.legacy} 和新数据根 ${state.target} 都有库文件 —— 两份都像真数据，不替你选。\n` +
                '  确认要留哪份：把不要的那份库文件（连同 -wal / -shm）挪走或改名，再跑 diy migrate-home',
            { cause: { code: 'home-migrate/conflict' } },
        );
    }
    const { legacy, target } = state;
    const archiveRoot = migrationArchiveDir(legacy);
    await mkdir(archiveRoot, { recursive: true });

    // 1) 设备级注册表 `~/.diy/dev`：不能随旧 diy1 目录一起归档 —— 先放进旧家，跟着搬家回到 `~/.diy/dev`
    //    （旧家已经有 dev 时不动它，留给第 3 步的冲突判据处理）
    const targetDev = join(target, 'dev');
    const legacyDev = join(legacy, 'dev');
    if ((await pathExists(targetDev)) && !(await pathExists(legacyDev))) {
        await moveEntry(targetDev, legacyDev);
    }

    // 2) 新家现有内容（旧 diy1 目录）→ 归档（`old-diy` 已被占过就带时间戳）
    const strays = (await listDir(target)).filter((name) => name !== 'dev');
    let archived: string | null = null;
    if (strays.length > 0) {
        let archive = join(archiveRoot, 'old-diy');
        if (await pathExists(archive)) {
            const stamp = stampOf(opts.now ?? new Date());
            archive = join(archiveRoot, `old-diy-${stamp}`);
            for (let n = 1; await pathExists(archive); n += 1) {
                archive = join(archiveRoot, `old-diy-${stamp}-${String(n)}`);
            }
        }
        await mkdir(archive, { recursive: true });
        for (const name of strays) await moveEntry(join(target, name), join(archive, name));
        archived = archive;
    }

    // 3) 旧家（除 migration/ 外）→ 新家
    await mkdir(target, { recursive: true });
    const moved: string[] = [];
    for (const name of await listDir(legacy)) {
        if (name === 'migration') continue;
        const src = join(legacy, name);
        // 库文件随搬家改新名：`diy2.db`（连 -wal / -shm）→ `diy.db`
        const dstName = name === LEGACY_DB_FILE_NAME || name.startsWith(`${LEGACY_DB_FILE_NAME}-`)
            ? DB_FILE_NAME + name.slice(LEGACY_DB_FILE_NAME.length)
            : name;
        const dst = join(target, dstName);
        if (await pathExists(dst)) {
            // 只剩「两边一开始都有 dev」这一种（注册表保留在新家原处）：跳过，不覆盖
            if (name === 'dev') continue;
            throw new Error(`迁移中止：${dst} 已存在（不覆盖）—— 先人工确认再重跑`, {
                cause: { code: 'home-migrate/collision' },
            });
        }
        await moveEntry(src, dst);
        moved.push(dstName);
    }

    // 4) 兼容软链 `<target>/migration` → `~/.diy2/migration`（工具 / 文档仍可能指旧路径）。
    //    Windows 建软链要权限：失败就跳过（只是兼容用，不是数据）。
    let linked = false;
    const linkPath = join(target, 'migration');
    if (!(await pathExists(linkPath))) {
        try {
            await symlink(archiveRoot, linkPath);
            linked = true;
        } catch {
            /* 无权限 / 平台不支持：跳过 */
        }
    }

    return { legacy, target, moved, archived, linked };
}

export interface AutoHomeMigrateResult {
    kind: 'none' | 'migrated' | 'blocked';
    /**
     * `kind = 'blocked'` 时的原因（调用方据此决定怎么收场：报错 / 还是 `--restart` 先停再迁）：
     *   · `conflict`    —— 旧家 `~/.diy2` 和新家 `~/.diy` 都有库文件（两份都像真数据，不猜）
     *   · `legacy-live` —— 旧家还有在跑的实例（`pids`）：得先停它们才能搬
     */
    blocked?: { reason: 'conflict' | 'legacy-live'; pids?: number[] };
    /** 给人看的一两行（调用方打 `[diy] …`） */
    notes: string[];
}

/**
 * 启动前的自动迁移（`diy web` / `diy app` 起服务前调用一次）。
 *
 * 只在**缺省生产数据根**（`~/.diy`）上做；显式 `--home <别处>` 的实例不碰旧家。
 * 怎么收场由调用方决定（见 `AutoHomeMigrateResult`）：
 *   · `migrated` / `none` → 继续起；
 *   · `blocked`（`conflict` / `legacy-live`）→ **别硬拿 ~/.diy 起**：
 *     2026-12-24 实测——旧实例还占着 5192，新实例在 `~/.diy` 建完空库到 listen 才撞端口，
 *     还落下 `~/.diy/diy.db` 把迁移判成 conflict（之后自动迁也做不了）。
 */
export async function autoMigrateHome(opts: {
    /** 这次要起的数据根（resolveConfig 后的 config.home）；≠ `~/.diy` 就什么都不做 */
    home: string;
    target?: string;
    legacy?: string;
    registryDir?: string;
    alive?: (pid: number) => boolean;
    now?: Date;
}): Promise<AutoHomeMigrateResult> {
    const target = resolve(opts.target ?? prodHomeDir());
    const legacy = resolve(opts.legacy ?? legacyHomeDir());
    if (!samePath(opts.home, target)) return { kind: 'none', notes: [] };

    const state = await classifyHomeMigration({ target, legacy });
    if (state.kind === 'none') return { kind: 'none', notes: [] };
    if (state.kind === 'conflict') {
        return {
            kind: 'blocked',
            blocked: { reason: 'conflict' },
            notes: [
                `旧数据根 ${legacy} 和新数据根 ${target} 都有库文件 —— 不替你选（这次不启动，免得写错库）。` +
                    '先跑 diy migrate-home 看诊断（它会说清两份各是什么）；确认后挪走不用那份再起',
            ],
        };
    }

    const live = (await readRecords(opts.registryDir ?? registryDir(), opts.alive ?? isPidAlive)).filter((rec) =>
        isSameOrUnder(rec.diyHome, legacy),
    );
    if (live.length > 0) {
        const pids = live.map((rec) => rec.pid);
        return {
            kind: 'blocked',
            blocked: { reason: 'legacy-live', pids },
            notes: [
                `旧数据根 ${legacy} 上还有在跑的实例（pid ${pids.map(String).join(', ')}）—— 它们没停就不会动数据（也不另起空库）。` +
                    '停它们再迁：diy migrate-home（会先停本机全部 diy 实例）；或 diy web --restart（停旧实例 + 迁移 + 起新的）',
            ],
        };
    }

    const result = await migrateHome({ target, legacy, now: opts.now });
    const notes = [`已把旧数据根 ${legacy} 迁到 ${target}（${String(result.moved.length)} 项）`];
    if (result.archived !== null) notes.push(`原 ${target} 里的旧内容已归档到 ${result.archived}`);
    if (result.linked) notes.push(`兼容软链：${join(target, 'migration')} → ${migrationArchiveDir(legacy)}`);
    return { kind: 'migrated', notes };
}
