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
import { dirname, join, resolve } from 'node:path';

import { DB_FILE_NAME, LEGACY_DB_FILE_NAME, prodHomeDir, realHomeDir, samePath } from './config';
import type { DiyAppInfo } from './info';
import { findHomeInstances, type HomeInstanceScanOptions } from './probe';
import { isPidAlive } from './registry';
import { stopPidTree } from './stop-pid';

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
    // target 有现行库 = none 或 conflict：两种都不改名 target（conflict 只把旧家整份改名备份），
    // Chromium 的 userData 留在 target 里不会挡住迁移 —— 也保住 Electron 单实例锁。
    if (targetHasCurrentDb) return false;
    if (legacyHasDb) return true; // ready：target 会被改名备份 → userData 挪到临时目录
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

/** 实时发现的活实例形状（/api/info 自报） */
export interface LiveDiyInstance {
    pid: number;
    port: number | null;
    home: string;
}

/** 可注入的发现函数（单测不碰网络 / 端口） */
export type DiscoverInstances = (
    homes: readonly string[],
    opts?: HomeInstanceScanOptions,
) => Promise<DiyAppInfo[]>;

/** 可注入的停进程函数（缺省 stopPidTree：Windows taskkill /T /F；POSIX 进程组） */
export type StopInstance = (pid: number) => Promise<boolean>;

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function errorCodeOf(error: unknown): string | undefined {
    if (typeof error !== 'object' || error === null) return undefined;
    const cause = (error as { cause?: unknown }).cause;
    if (typeof cause === 'object' && cause !== null) {
        const code = (cause as { code?: unknown }).code;
        if (typeof code === 'string') return code;
    }
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
}

function delay(ms: number): Promise<void> {
    return new Promise((done) => {
        setTimeout(done, ms);
    });
}

/**
 * 旧数据根（`~/.diy2`）上还在跑的实例（实时发现：端口扫描 + `/api/info` 自报 home）。
 *
 * 2026-12-28（u57）起不再读设备级实例注册表 —— 残存记录只配当线索，判活一律靠活体自报。
 */
export async function liveLegacyInstances(
    opts: {
        legacy?: string;
        discover?: DiscoverInstances;
        scan?: HomeInstanceScanOptions;
    } = {},
): Promise<number[]> {
    const legacy = resolve(opts.legacy ?? legacyHomeDir());
    const discover = opts.discover ?? findHomeInstances;
    const found = await discover([legacy], opts.scan);
    return found.map((inst) => inst.pid);
}

export interface HomeMigrationPlan {
    kind: HomeMigrationState['kind'];
    legacy: string;
    target: string;
    /** 新家旧内容将被改名到的路径（新家不存在 = null） */
    backup: string | null;
    /** 旧数据根 / 新数据根上还在跑的实例 pid（迁移前要停掉） */
    livePids: number[];
    notes: string[];
}

/** 只读计划（诊断 / 测试用；启动路径走 autoSettleHomeMigration 直接自动做） */
export async function planHomeMigration(opts: {
    home: string;
    target?: string;
    legacy?: string;
    now?: Date;
    discover?: DiscoverInstances;
    scan?: HomeInstanceScanOptions;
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
    const discover = opts.discover ?? findHomeInstances;
    const livePids =
        state.kind === 'conflict'
            ? []
            : (await discover([legacy, target], opts.scan)).map((inst) => inst.pid);
    const backup = (await pathExists(target))
        ? await freeBackupPath(legacyBackupDir(target), opts.now ?? new Date())
        : null;
    const notes: string[] = [];
    if (state.kind === 'conflict') {
        notes.push(`旧数据根 ${legacy} 和新数据根 ${target} 都有 diy.db —— 将保留现有 ${target}，旧数据根整份改名备份`);
    } else if (state.kind === 'cleanup') {
        notes.push(`${legacy} 没有可迁的数据；这次只是把旧的 ${target} 改名备份、腾出空目录`);
    } else {
        notes.push(`把旧数据根 ${legacy} 搬进 ${target}（${LEGACY_DB_FILE_NAME} → ${DB_FILE_NAME}）`);
    }
    if (backup !== null) notes.push(`旧的 ${target} 将改名到 ${backup}（不拷贝）`);
    if (livePids.length > 0) notes.push(`旧实例还在跑（pid ${livePids.map(String).join(', ')}）—— 迁移前会自动停掉`);
    return { kind: state.kind, legacy, target, backup, livePids, notes };
}

export interface AutoSettleResult {
    kind: 'none' | 'migrated' | 'failed';
    /** 给人看的一两行（调用方打 `[diy] …`） */
    notes: string[];
    /** 原 `~/.diy` 旧内容的备份落点 */
    backup?: string | null;
    /** conflict 时旧 `~/.diy2` 改名到的备份落点 */
    retiredLegacy?: string | null;
    /** 搬进新家的条目名 */
    moved?: string[];
    /** `kind = 'failed'`：可读原因 / 稳定 code / 还活着的旧实例 pid */
    error?: string;
    code?: string;
    livePids?: number[];
}

/**
 * 启动前的自动数据根迁移（桌面端 / CLI `diy web` 共用；非阻断）：
 *
 *   · `none` → 什么也不做；
 *   · `conflict`（两家都有 diy.db）→ **不猜、不删**：保留现有 `~/.diy`，旧 `~/.diy2` 整份改名
 *     `~/.diy2.backup[-ts]`（数据都还在，日志里说清落点）；
 *   · `ready` / `cleanup` → 实时探测旧家 / 新家上的活实例（端口 + `/api/info`）→ 自动杀进程树
 *     → 复核 → 迁移；文件被占用 / 权限失败自动退避重试（缺省 3 次）—— 失败返回 `kind: 'failed'`
 *     （不抛，交给调用方决定怎么给恢复动作）。
 *
 * 只在**缺省生产数据根**（`~/.diy`）上做；显式 `--home <别处>` 的实例不碰旧家。
 */
export async function autoSettleHomeMigration(opts: {
    /** 这次要起的数据根（resolveConfig 后的 config.home）；≠ `~/.diy` 就什么都不做 */
    home: string;
    target?: string;
    legacy?: string;
    now?: Date;
    discover?: DiscoverInstances;
    scan?: HomeInstanceScanOptions;
    stop?: StopInstance;
    alive?: (pid: number) => boolean;
    /** 失败重试次数（缺省 3） */
    attempts?: number;
    /** 重试退避（毫秒，缺省 600） */
    retryDelayMs?: number;
}): Promise<AutoSettleResult> {
    const target = resolve(opts.target ?? prodHomeDir());
    const legacy = resolve(opts.legacy ?? legacyHomeDir());
    if (!samePath(opts.home, target)) return { kind: 'none', notes: [] };

    const discover = opts.discover ?? findHomeInstances;
    const stop = opts.stop ?? stopPidTree;
    const alive = opts.alive ?? isPidAlive;
    const attempts = Math.max(1, opts.attempts ?? 3);
    const retryDelayMs = opts.retryDelayMs ?? 600;
    const notes: string[] = [];

    const state = await classifyHomeMigration({ target, legacy });
    if (state.kind === 'none') return { kind: 'none', notes };

    if (state.kind === 'conflict') {
        try {
            const retired = await retireLegacyHome({ legacy, now: opts.now });
            notes.push(
                `旧数据根 ${legacy} 与新数据根 ${target} 都有 diy.db：保留现有 ${target}，` +
                    `旧数据根整份改名到 ${retired.backup ?? '（不存在）'}（不删，可手动恢复）`,
            );
            return { kind: 'migrated', notes, retiredLegacy: retired.backup };
        } catch (error) {
            const message = errorMessage(error);
            return {
                kind: 'failed',
                notes,
                error: `旧数据根改名备份失败：${message}`,
                ...(errorCodeOf(error) === undefined ? {} : { code: errorCodeOf(error)! }),
            };
        }
    }

    let lastError: unknown;
    let lastLive: number[] = [];
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
        try {
            // 实时发现旧家 / 新家上的活实例：每次重试都重新发现（可能有守护进程把它拉回来）
            const found = await discover([legacy, target], opts.scan);
            if (found.length > 0) {
                const pids = found.map((inst) => inst.pid);
                notes.push(`停止旧实例 pid ${pids.join(', ')}（实时探测）`);
                for (const inst of found) {
                    try {
                        await stop(inst.pid);
                    } catch {
                        /* 停不掉留给下面复核 */
                    }
                }
                await delay(Math.min(300, retryDelayMs));
                const still = await discover([legacy, target], opts.scan);
                if (still.length > 0) {
                    lastLive = still.map((inst) => inst.pid);
                    lastError = new Error(`旧实例没能停下来（pid ${lastLive.join(', ')}）`);
                    if (attempt < attempts) {
                        notes.push(`第 ${String(attempt)} 次停旧实例失败（pid ${lastLive.join(', ')}）—— 自动重试`);
                        await delay(retryDelayMs);
                        continue;
                    }
                    return {
                        kind: 'failed',
                        notes,
                        error: `旧实例没能停下来（pid ${lastLive.join(', ')}）—— 已尝试结束进程树，可重试`,
                        code: 'home-migrate/stop-failed',
                        livePids: lastLive,
                    };
                }
                notes.push(`已停旧实例 pid ${pids.join(', ')}`);
            }
            // 杀完再确认一次（避免刚杀完 pid 还没退就改名被文件锁挡）
            const aliveHits = found.filter((inst) => alive(inst.pid));
            if (aliveHits.length > 0) {
                lastLive = aliveHits.map((inst) => inst.pid);
                lastError = new Error(`旧实例还在（pid ${lastLive.join(', ')}）`);
                if (attempt < attempts) {
                    await delay(retryDelayMs);
                    continue;
                }
                return {
                    kind: 'failed',
                    notes,
                    error: `旧实例还在（pid ${lastLive.join(', ')}）—— 可重试或手动结束`,
                    code: 'home-migrate/stop-failed',
                    livePids: lastLive,
                };
            }

            const result = await migrateHome({ target, legacy, now: opts.now });
            if (result.backup !== null) notes.push(`原 ${target} 的旧内容已改名到 ${result.backup}（保留作备份，不拷贝）`);
            if (result.moved.length > 0) {
                notes.push(
                    `已把旧数据根 ${legacy} 搬进 ${target}（${String(result.moved.length)} 项，${LEGACY_DB_FILE_NAME} → ${DB_FILE_NAME}）`,
                );
            } else {
                notes.push(`${target} 已是空目录（${legacy} 没有要搬的数据）`);
            }
            return { kind: 'migrated', notes, backup: result.backup, moved: result.moved };
        } catch (error) {
            lastError = error;
            if (attempt < attempts) {
                notes.push(`迁移第 ${String(attempt)} 次失败：${errorMessage(error)} —— 自动重试`);
                await delay(retryDelayMs);
            }
        }
    }
    const message = errorMessage(lastError ?? '未知错误');
    const code = errorCodeOf(lastError);
    return {
        kind: 'failed',
        notes,
        error: message,
        ...(code === undefined ? {} : { code }),
        ...(lastLive.length > 0 ? { livePids: lastLive } : {}),
    };
}

export interface AutoHomeMigrateResult {
    kind: 'none' | 'migrated' | 'blocked';
    /** `kind = 'blocked'` = 自动迁移失败（重试用尽）；原因与 pid 带出来给调用方报错 */
    blocked?: { reason: 'failed'; message: string; code?: string; pids?: number[] };
    /** 给人看的一两行（调用方打 `[diy] …`） */
    notes: string[];
}

/**
 * 旧入口（`diy web` / 兼容调用）：内部委托 `autoSettleHomeMigration`（自动停旧实例 + 自动迁移）。
 * 失败才返回 `blocked`（`reason: 'failed'`）；`conflict` 不再阻断（旧家改名备份）。
 */
export async function autoMigrateHome(opts: {
    home: string;
    target?: string;
    legacy?: string;
    now?: Date;
    discover?: DiscoverInstances;
    scan?: HomeInstanceScanOptions;
    stop?: StopInstance;
    alive?: (pid: number) => boolean;
    attempts?: number;
    retryDelayMs?: number;
}): Promise<AutoHomeMigrateResult> {
    const out = await autoSettleHomeMigration(opts);
    if (out.kind !== 'failed') return { kind: out.kind, notes: out.notes };
    return {
        kind: 'blocked',
        blocked: {
            reason: 'failed',
            message: out.error ?? '数据根迁移失败',
            ...(out.code === undefined ? {} : { code: out.code }),
            ...(out.livePids === undefined ? {} : { pids: out.livePids }),
        },
        notes: out.notes,
    };
}
