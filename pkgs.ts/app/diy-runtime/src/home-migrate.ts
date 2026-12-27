// home-migrate.ts —— 数据根改名迁移（统一回 diy）：把旧 `~/.diy2` 搬回 `~/.diy`。
//
// 背景：diy1 / diy2 都是试验阶段的名字，产品名定回 `diy` 后生产数据根回到 `~/.diy`。
//   · `~/.diy2` —— diy2 时代的数据（旧库名 `diy2.db`）：要搬进新家；
//   · `~/.diy`  —— 可能残留 diy1 时代 / 试验期的旧目录（没有现行库 `diy.db`）：整份改名成
//                  `~/.diy1.backup`（**同盘改名，不拷贝**；是指向别处的软链也只改软链本身，不碰数据）。
//
// 形状（迁移 = 几个独立步骤，可重试；谁来做由调用方决定）：
//   1. 停掉旧数据根上的活实例（CLI `diy migrate-home` / 桌面端迁移页做）
//   2. 新家若存在 → 整份改名到 `~/.diy1.backup[-<ts>]`（腾出空目录）
//   3. `~/.diy2` 下的全部条目 → 搬进 `~/.diy`（旧库 `diy2.db` 三件套改名 `diy.db`），空壳目录删掉
//
// 判据（classifyHomeMigration）只认库文件这一条硬证据：
//   · `none`     —— 旧家没有库文件、新家也没有旧残留要清理（没东西可迁 / 已迁过）
//   · `cleanup`  —— 旧家没有库文件，但新家有个不含 `diy.db` 的旧目录（diy1 / 试验残留）→ 改名备份、腾空
//   · `ready`    —— 旧家有库、新家没有现行 `diy.db` → 可迁（新家旧内容一并改名备份）
//   · `conflict` —— 旧家有库、新家也有现行 `diy.db` → 两份都像真数据，不猜（调用方让人选）

import { cp, lstat, mkdir, readdir, rename, rm, rmdir } from 'node:fs/promises';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

import { DB_FILE_NAME, LEGACY_DB_FILE_NAME, prodHomeDir, realHomeDir, samePath } from './config';
import { isPidAlive, readRecords, registryDir } from './registry';

/** 改名前的 diy 生产数据根：`~/.diy2`（改名后不再是缺省） */
export function legacyHomeDir(): string {
    return join(realHomeDir(), '.diy2');
}

/** 旧数据根的保留目录（`~/.diy` 有旧内容时整体改名到这里；同盘 rename，不占额外空间） */
export function legacyBackupDir(target: string = prodHomeDir()): string {
    return join(dirname(resolve(target)), '.diy1.backup');
}

export type HomeMigrationState =
    | { kind: 'none'; legacy: string; target: string }
    | { kind: 'cleanup'; legacy: string; target: string }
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

/**
 * 不算「新家旧残留」的条目：Electron 启动时 `setAppUserDataEarly` 会先 mkdir 它（全新安装 `~/.diy` 只有它）
 * —— 不排除会误判 cleanup → 迁移页 → 改名备份 → relaunch 的新装死循环。
 */
const NON_LEGACY_TARGET_ENTRIES: ReadonlySet<string> = new Set(['electron_user_data']);

function hasLegacyTargetContent(names: string[]): boolean {
    return names.some((name) => !NON_LEGACY_TARGET_ENTRIES.has(name));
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

/** 不冲突的备份路径：`<base>` 已被占 → `<base>-<时间戳>` → `-2`、`-3`… */
async function freeBackupPath(base: string, now: Date): Promise<string> {
    if (!(await pathExists(base))) return base;
    const stamped = `${base}-${stampOf(now)}`;
    if (!(await pathExists(stamped))) return stamped;
    for (let n = 2; ; n += 1) {
        const candidate = `${stamped}-${String(n)}`;
        if (!(await pathExists(candidate))) return candidate;
    }
}

/** 迁移前的判据（只读文件系统，不写）：`none` / `cleanup` / `ready` / `conflict`（见文件头） */
export async function classifyHomeMigration(
    opts: { target?: string; legacy?: string } = {},
): Promise<HomeMigrationState> {
    const target = resolve(opts.target ?? prodHomeDir());
    const legacy = resolve(opts.legacy ?? legacyHomeDir());
    const legacyHasDb =
        (await pathExists(join(legacy, LEGACY_DB_FILE_NAME))) || (await pathExists(join(legacy, DB_FILE_NAME)));
    const targetHasCurrentDb = await pathExists(join(target, DB_FILE_NAME));
    if (legacyHasDb && targetHasCurrentDb) return { kind: 'conflict', legacy, target };
    if (legacyHasDb) return { kind: 'ready', legacy, target };
    if (targetHasCurrentDb) return { kind: 'none', legacy, target };
    // 旧家没库：新家若还是「不含 diy.db 的旧目录」（diy1 残留 / 试验期残留）→ 改名备份、腾空
    if ((await pathExists(target)) && hasLegacyTargetContent(await listDir(target))) {
        return { kind: 'cleanup', legacy, target };
    }
    return { kind: 'none', legacy, target };
}

/**
 * 同步判据：启动早期（Electron 设 userData 之前）只知道路径、还没法 await 时用。
 * 返回 true = 这次启动大概率要进迁移页（把 Chromium userData 挪到临时目录，别占着 `~/.diy` 不让改名）。
 */
export function needsHomeMigrationSync(opts: { home: string; target?: string; legacy?: string }): boolean {
    const target = resolve(opts.target ?? prodHomeDir());
    const legacy = resolve(opts.legacy ?? legacyHomeDir());
    if (!samePath(opts.home, target)) return false;
    const legacyHasDb = existsSync(join(legacy, LEGACY_DB_FILE_NAME)) || existsSync(join(legacy, DB_FILE_NAME));
    const targetHasCurrentDb = existsSync(join(target, DB_FILE_NAME));
    if (legacyHasDb) return true; // ready（或 conflict，两种情况都要进迁移页）
    if (targetHasCurrentDb) return false;
    try {
        return hasLegacyTargetContent(readdirSync(target));
    } catch {
        return false;
    }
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
 * 搬一个条目（文件 / 目录 / 软链）：同盘 `rename`；跨盘 `rename` 报 EXDEV → 退回「拷贝 + 删源」。
 * 软链自己也走 rename（改的是链接本身，不碰它指向的数据）。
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

/**
 * `~/.diy` 旧内容 → `~/.diy1.backup[-<ts>]`：**只改名整份目录**（不逐个搬、不拷贝）。
 * 同盘 rename 是瞬时的；`~/.diy` 是指到别的盘的软链时，改的也只是软链自己（目标盘的数据原地不动）。
 * 返回备份路径；目标不存在 → null。
 */
export async function backupOldHome(opts: { target?: string; now?: Date; base?: string } = {}): Promise<string | null> {
    const target = resolve(opts.target ?? prodHomeDir());
    if (!(await pathExists(target))) return null;
    const backup = await freeBackupPath(opts.base ?? legacyBackupDir(target), opts.now ?? new Date());
    await rename(target, backup);
    return backup;
}

export interface HomeMigrateResult {
    legacy: string;
    target: string;
    /** 从旧家搬进新家的条目名（库文件已改现行名） */
    moved: string[];
    /** 原 `~/.diy` 旧内容改名到了哪；没有旧内容 = null */
    backup: string | null;
    /** 旧家搬空后空壳目录删掉了没有 */
    removedLegacy: boolean;
}

export type HomeMigrateProgress = { phase: 'backup' | 'move' | 'done'; detail?: string };

/**
 * 真迁移（要求判据是 `ready` / `cleanup`；`conflict` 要显式 `force: true` 才平移，否则抛错）。
 * `none` 直接抛错 —— 调用方先用 `classifyHomeMigration` / `planHomeMigration` 决定要不要叫它。
 *
 * 步骤顺序（每步都只做一件事，失败可重跑）：
 *   ① 新家旧内容改名 `~/.diy1.backup`（腾出空目录）
 *   ② 旧家 `~/.diy2` 的条目搬进新家（`diy2.db` 三件套 → `diy.db`）
 *   ③ 旧家空壳目录删掉（diy2 名字退休，不留在磁盘上）
 */
export async function migrateHome(
    opts: {
        target?: string;
        legacy?: string;
        now?: Date;
        /** conflict 时也照迁（把现行 `~/.diy` 一并改名备份）—— 迁移页里用户明确选了「用旧数据」才传 */
        force?: boolean;
        onProgress?: (progress: HomeMigrateProgress) => void;
    } = {},
): Promise<HomeMigrateResult> {
    const state = await classifyHomeMigration(opts);
    if (state.kind === 'none') {
        throw new Error(`没有可迁的旧数据根：${state.legacy} 没有 ${LEGACY_DB_FILE_NAME}（没东西可迁 / 已经迁过）`, {
            cause: { code: 'home-migrate/none' },
        });
    }
    if (state.kind === 'conflict' && opts.force !== true) {
        throw new Error(
            `旧数据根 ${state.legacy} 和新数据根 ${state.target} 都有 diy.db —— 两份都像真数据，不替你选。\n` +
                '  在迁移页里选一份保留，或把不要的那份库文件（连同 -wal / -shm）挪走或改名后重试',
            { cause: { code: 'home-migrate/conflict' } },
        );
    }
    const { legacy, target } = state;
    const onProgress = opts.onProgress;

    // ① 新家旧内容整份改名备份（不拷贝）—— 软链也只改软链本身
    onProgress?.({ phase: 'backup' });
    const backup = await backupOldHome({ target, now: opts.now });
    onProgress?.({ phase: 'backup', detail: backup ?? '' });

    // ② 旧家条目搬进新家（cleanup 时旧家没有库文件也没有要搬的东西）
    onProgress?.({ phase: 'move' });
    await mkdir(target, { recursive: true });
    const moved: string[] = [];
    if (state.kind !== 'cleanup') {
        const names = await listDir(legacy);
        const legacyHasCurrent = names.includes(DB_FILE_NAME);
        for (const name of names) {
            let dstName = name;
            if (name === LEGACY_DB_FILE_NAME || name.startsWith(`${LEGACY_DB_FILE_NAME}-`)) {
                dstName = DB_FILE_NAME + name.slice(LEGACY_DB_FILE_NAME.length);
            }
            // 旧家同时有两种库名（极少数中断残留）：现行的留下，旧名那份另存不覆盖
            if (legacyHasCurrent && dstName === DB_FILE_NAME && name !== DB_FILE_NAME) {
                dstName = `${LEGACY_DB_FILE_NAME}.old${name.slice(LEGACY_DB_FILE_NAME.length)}`;
            }
            const dst = join(target, dstName);
            if (await pathExists(dst)) {
                throw new Error(`迁移中止：${dst} 已存在（不覆盖）—— 先人工确认再重跑`, {
                    cause: { code: 'home-migrate/collision' },
                });
            }
            await moveEntry(join(legacy, name), dst);
            moved.push(dstName);
        }
    }

    // ③ 旧家空壳目录删掉（非空 = 有没搬走的意外条目，留着不删，绝不强删）
    let removedLegacy = false;
    if (state.kind !== 'cleanup') {
        try {
            await rmdir(legacy);
            removedLegacy = true;
        } catch {
            /* 不存在 / 还有残留条目：留着 */
        }
    }
    onProgress?.({ phase: 'done' });
    return { legacy, target, moved, backup, removedLegacy };
}

/**
 * 保留现行 `~/.diy`、把旧 `~/.diy2` 整份改名成 `~/.diy2.backup[-<ts>]`（迁移页 conflict 时选「用现有 diy」）。
 * 只改名不拷贝；旧家不存在 → backup null。
 */
export async function retireLegacyHome(
    opts: { legacy?: string; now?: Date } = {},
): Promise<{ legacy: string; backup: string | null }> {
    const legacy = resolve(opts.legacy ?? legacyHomeDir());
    if (!(await pathExists(legacy))) return { legacy, backup: null };
    const base = join(dirname(legacy), '.diy2.backup');
    const backup = await freeBackupPath(base, opts.now ?? new Date());
    await rename(legacy, backup);
    return { legacy, backup };
}

/** 旧数据根（`~/.diy2`）上还在跑的实例 pid（来自设备级实例注册表；读侧自动按 pid 存活过滤） */
export async function liveLegacyInstances(
    opts: { legacy?: string; registryDir?: string; alive?: (pid: number) => boolean } = {},
): Promise<number[]> {
    const legacy = resolve(opts.legacy ?? legacyHomeDir());
    const records = await readRecords(opts.registryDir ?? registryDir(), opts.alive ?? isPidAlive);
    return records.filter((rec) => isSameOrUnder(rec.diyHome, legacy)).map((rec) => rec.pid);
}

export interface HomeMigrationPlan {
    kind: HomeMigrationState['kind'];
    legacy: string;
    target: string;
    /** 新家旧内容将被改名到的路径（新家不存在 = null） */
    backup: string | null;
    /** 旧数据根上还在跑的实例 pid（迁移前要停掉） */
    livePids: number[];
    notes: string[];
}

/**
 * 迁移页 / 启动前看的「计划」（只读，不动文件、不停进程）：
 * 把判据 + 活实例 + 备份落点一次给全，页面据此列步骤。
 */
export async function planHomeMigration(opts: {
    home: string;
    target?: string;
    legacy?: string;
    registryDir?: string;
    alive?: (pid: number) => boolean;
    now?: Date;
}): Promise<HomeMigrationPlan> {
    const target = resolve(opts.target ?? prodHomeDir());
    const legacy = resolve(opts.legacy ?? legacyHomeDir());
    if (!samePath(opts.home, target)) {
        return { kind: 'none', legacy, target, backup: null, livePids: [], notes: [] };
    }
    const state = await classifyHomeMigration({ target, legacy });
    if (state.kind === 'none') {
        return { kind: 'none', legacy, target, backup: null, livePids: [], notes: [] };
    }
    const livePids = await liveLegacyInstances({ legacy, registryDir: opts.registryDir, alive: opts.alive });
    const backup = (await pathExists(target))
        ? await freeBackupPath(legacyBackupDir(target), opts.now ?? new Date())
        : null;
    const notes: string[] = [];
    if (state.kind === 'conflict') {
        notes.push(`旧数据根 ${legacy} 和新数据根 ${target} 都有 diy.db —— 两份都像真数据，需要选一份保留`);
    } else if (state.kind === 'cleanup') {
        notes.push(`${legacy} 没有可迁的数据；这次只是把旧的 ${target} 改名备份、腾出空目录`);
    } else {
        notes.push(`把旧数据根 ${legacy} 搬进 ${target}（${LEGACY_DB_FILE_NAME} → ${DB_FILE_NAME}）`);
    }
    if (backup !== null) notes.push(`旧的 ${target} 将改名到 ${backup}（不拷贝）`);
    if (livePids.length > 0) notes.push(`旧实例还在跑（pid ${livePids.map(String).join(', ')}）—— 迁移前会先停掉它们`);
    return { kind: state.kind, legacy, target, backup, livePids, notes };
}

export interface AutoHomeMigrateResult {
    kind: 'none' | 'migrated' | 'blocked';
    /**
     * `kind = 'blocked'` 时的原因（调用方据此决定怎么收场：报错 / 还是 `--restart` 先停再迁）：
     *   · `conflict`    —— 旧家 `~/.diy2` 和新家 `~/.diy` 都有现行 diy.db（两份都像真数据，不猜）
     *   · `legacy-live` —— 旧家还有在跑的实例（`pids`）：得先停它们才能搬
     */
    blocked?: { reason: 'conflict' | 'legacy-live'; pids?: number[] };
    /** 给人看的一两行（调用方打 `[diy] …`） */
    notes: string[];
}

/**
 * 启动前的自动迁移（`diy web` 用；桌面端走迁移页 `planHomeMigration` + `migrateHome`）。
 *
 * 只在**缺省生产数据根**（`~/.diy`）上做；显式 `--home <别处>` 的实例不碰旧家。
 * 怎么收场由调用方决定：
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
                `旧数据根 ${legacy} 和新数据根 ${target} 都有 diy.db —— 不替你选（这次不启动，免得写错库）。` +
                    '打开桌面端 diy 在迁移页里选一份保留，或先跑 diy migrate-home 看诊断；确认后挪走不用那份再起',
            ],
        };
    }

    const live = await liveLegacyInstances({ legacy, registryDir: opts.registryDir, alive: opts.alive });
    if (live.length > 0) {
        return {
            kind: 'blocked',
            blocked: { reason: 'legacy-live', pids: live },
            notes: [
                `旧数据根 ${legacy} 上还有在跑的实例（pid ${live.map(String).join(', ')}）—— 它们没停就不会动数据（也不另起空库）。` +
                    '停它们再迁：diy migrate-home（会先停本机全部 diy 实例）；或 diy web --restart（停旧实例 + 迁移 + 起新的）；' +
                    '桌面端打开 diy 会在迁移页里引导停掉旧实例',
            ],
        };
    }

    const result = await migrateHome({ target, legacy, now: opts.now });
    const notes: string[] = [];
    if (result.backup !== null) notes.push(`原 ${target} 的旧内容已改名到 ${result.backup}（保留作备份，不拷贝）`);
    if (result.moved.length > 0) {
        notes.push(
            `已把旧数据根 ${legacy} 搬进 ${target}（${String(result.moved.length)} 项，${LEGACY_DB_FILE_NAME} → ${DB_FILE_NAME}）`,
        );
    } else {
        notes.push(`${target} 已是空目录（${legacy} 没有要搬的数据）`);
    }
    return { kind: 'migrated', notes };
}
