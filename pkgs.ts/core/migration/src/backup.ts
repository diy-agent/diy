/**
 * 迁移前的**自动备份**（2026-12-10，u241）。
 *
 * 为什么搬到这里：这套逻辑原来是迁移子进程（`apps/diy2/server/migrate-worker.ts`）里的一份私有实现，
 * 只有**迁移页**那条路会用。可真正危险的迁移是**启动时**跑的 —— `openStore()` 里
 * `applyMigrations()` 一路同步执行，没有任何备份、也没有回滚：079/080/081/082 这几条
 * 改 bot id、删表、改会话文件名的迁移，就是直接在生产启动时跑的。
 *
 * 所以把它提成**共用的一份**：迁移页与启动路径都走这里，谁都不许「裸着跑」破坏性迁移。
 *
 * 设计要点（都是从事故里来的）：
 * - 备份是**目录**不是一个 `.db` 文件：会话迁移会写 `.jsonl`、删 `.json`，
 *   只备份 DB 的话回滚后正文就没了 —— 备份必须覆盖这次迁移会碰的所有东西。
 * - **空间不够就不开始**（宁可一点不动，也不要跑到一半 ENOSPC 留下半迁移的库）。
 * - 放 `<home>/migration/run/<时间戳>-<批次>/`，不平铺进数据根：`~/.diy2` 是公共空间。
 * - 每批带 `manifest.json`，事后能查「这次迁移动了多少、备份了多大」。
 */
import { randomBytes } from 'node:crypto';
import {
    copyFileSync,
    cpSync,
    existsSync,
    mkdirSync,
    readdirSync,
    rmSync,
    statSync,
    statfsSync,
    writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { localISOString } from '@diy-agent/time';

/** 自动备份保留几批（只删 `migration/run/` 下本机制起的批次） */
export const KEEP_BACKUPS = 3;
/**
 * 开跑前的**预防性预留**：除备份与 VACUUM 所需之外，还要留这么多空闲。
 *
 * 为什么不按「刚好够」算：迁移跑的这几分钟里，别的 app / 别的会话可能还在写盘，
 * 磁盘还可能因为快照、日志轮转而涨。留 5G 是给这些「中间损耗」的余量 ——
 * 宁可拒绝开跑（库一点不动），也不要跑到一半 ENOSPC 留下半迁移的库。
 */
export const MIN_FREE_RESERVE_BYTES = 5 * 1024 * 1024 * 1024;

export interface BackupResult {
    /** 备份目录（`<home>/migration/run/<时间戳>-<批次>/`） */
    dir: string;
    dbBytes: number;
    sessionsBytes: number;
    sessionsFiles: number;
}

/** 会话日志文件数（manifest 里用；只数 `sessions/*.jsonl`） */
function sessionJournalCount(home: string): number {
    try {
        return readdirSync(join(home, 'sessions')).filter((name) => name.endsWith('.jsonl')).length;
    } catch {
        return 0;
    }
}

/**
 * 迁移前备份：DB（含 `-wal` / `-shm`）+ 整个 `sessions/` 目录。
 *
 * 返回 `undefined` = 没有可备份的东西（新库 / 库文件还不存在）。
 * 磁盘不够会**抛错**（调用方应当因此不开始迁移）。
 */
export function backupBeforeMigrate(dbPath: string): BackupResult | undefined {
    // 本模块只被「独占库」的路径调用（迁移子进程 / 启动时迁移前那一刻），同步正是设计要求
    // sync-io-ok: 独占库、顺序执行迁移，没有要护的事件循环
    if (!existsSync(dbPath)) return undefined;
    // sync-io-ok: 同上
    const bytes = statSync(dbPath).size;
    const home = dirname(dbPath);
    const sessionsDir = join(home, 'sessions');
    const sessionsBytes = (() => {
        try {
            // sync-io-ok: 独占库，启动期量一次体积，不挡 UI
            return readdirSync(sessionsDir).reduce((sum, name) => {
                try {
                    // sync-io-ok: 同上
                    return sum + statSync(join(sessionsDir, name)).size;
                } catch {
                    return sum;
                }
            }, 0);
        } catch {
            return 0;
        }
    })();
    try {
        const stat = statfsSync(home);
        const free = Number(stat.bavail) * Number(stat.bsize);
        // 备份 + VACUUM 的临时文件，最坏要再放下一整份库；sessions 也要算进去
        const needed = (bytes + sessionsBytes) * 2.1 + MIN_FREE_RESERVE_BYTES;
        if (free < needed) {
            throw new Error(
                `磁盘不足：需要约 ${String(Math.ceil(needed / 1048576))}MB（含 ${String(
                    MIN_FREE_RESERVE_BYTES / 1048576 / 1024,
                ).replace(/\.0$/, '')}G 预留），剩余 ${String(Math.floor(free / 1048576))}MB`,
            );
        }
    } catch (error) {
        if (error instanceof Error && error.message.startsWith('磁盘不足')) throw error;
        // statfs 不可用不拦（保守放行：备份失败会自己报错）
    }
    const d = new Date();
    const pad = (n: number): string => String(n).padStart(2, '0');
    // 本地时间（备份文件名是给人看的；UTC 会让人对不上「我刚才什么时候点的」）
    const stamp =
        `${String(d.getFullYear())}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
        `-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    const batchId = randomBytes(3).toString('hex');
    const target = join(home, 'migration', 'run', `${stamp}-${batchId}`);
    // sync-io-ok: 独占库、顺序执行
    mkdirSync(target, { recursive: true });
    // sync-io-ok: 同上
    copyFileSync(dbPath, join(target, basename(dbPath)));
    for (const suffix of ['-wal', '-shm']) {
        // sync-io-ok: 同上
        if (existsSync(`${dbPath}${suffix}`)) {
            // sync-io-ok: 同上
            copyFileSync(`${dbPath}${suffix}`, join(target, `${basename(dbPath)}${suffix}`));
        }
    }
    if (sessionsBytes > 0) {
        // sync-io-ok: 同上
        cpSync(sessionsDir, join(target, 'sessions'), { recursive: true });
    }
    const sessionsFiles = sessionJournalCount(home);
    // sync-io-ok: 同上
    writeFileSync(
        join(target, 'manifest.json'),
        JSON.stringify(
            { batch: basename(target), at: localISOString(new Date()), dbPath, dbBytes: bytes, sessionsBytes, sessionsFiles },
            null,
            2,
        ),
    );
    pruneBackups(dbPath);
    return { dir: target, dbBytes: bytes, sessionsBytes, sessionsFiles };
}

/** 只留最近 `KEEP_BACKUPS` 批（清理是旁路，失败不影响迁移） */
export function pruneBackups(dbPath: string): void {
    try {
        const dir = join(dirname(dbPath), 'migration', 'run');
        // sync-io-ok: 迁移路径独占库，清理是旁路
        if (!existsSync(dir)) return;
        // sync-io-ok: 同上
        const old = readdirSync(dir)
            .sort()
            .reverse()
            .slice(KEEP_BACKUPS);
        // sync-io-ok: 同上
        for (const name of old) rmSync(join(dir, name), { recursive: true, force: true });
    } catch {
        /* 旁路清理失败无所谓 */
    }
}

/**
 * 失败回滚：把备份目录里的 DB（含 WAL/SHM）与 `sessions/` 整体换回来。
 *
 * ⚠️ 只能在没有别的连接握着这个库时调（迁移子进程跑完就退出；启动路径在 `openStore` 尚未交出 store 时）。
 */
export function restoreBackup(dbPath: string, backupDir: string): void {
    const backupDb = join(backupDir, basename(dbPath));
    // sync-io-ok: 回滚必须原子（先清旁路文件再覆盖），此时独占库
    if (!existsSync(backupDb)) throw new Error(`备份里没有 ${basename(dbPath)}：${backupDir}`);
    // sync-io-ok: 同上
    for (const suffix of ['-wal', '-shm']) rmSync(`${dbPath}${suffix}`, { recursive: true, force: true });
    // sync-io-ok: 同上
    copyFileSync(backupDb, dbPath);
    for (const suffix of ['-wal', '-shm']) {
        const from = join(backupDir, `${basename(dbPath)}${suffix}`);
        // sync-io-ok: 同上
        if (existsSync(from)) copyFileSync(from, `${dbPath}${suffix}`);
    }
    const sessions = join(dirname(dbPath), 'sessions');
    const backupSessions = join(backupDir, 'sessions');
    /*
     * 先把现在的 `sessions` 整个删掉，再按备份恢复 —— 顺序不能反，也不能省掉这一删：
     * 失败的迁移可能**已经建了** `sessions/`（甚至把它建成了一个文件），不清掉就会
     * 「备份里没有 sessions」与「现场有 sessions」同时成立，回滚后状态既不是迁移前也不是迁移后。
     * （2026-12-10：`migrate-worker` 的回滚用例就是靠这条断言抓到的。）
     */
    // sync-io-ok: 回滚必须原子（先清现场再覆盖），此时独占库
    rmSync(sessions, { recursive: true, force: true });
    // sync-io-ok: 同上
    if (existsSync(backupSessions)) cpSync(backupSessions, sessions, { recursive: true });
}
