// db-holder.ts —— 「这份库现在被谁占着」（用户 2026-12-10 选 wal+holder）。
//
// 为什么需要：`database is locked` 只说明「撞上了」，不说和谁撞。用户看到的就是四个字，
// 事后也只能猜。这里把**占着文件的进程**查出来（pid + 名字），启动时先说一声。
//
// 实现取最笨但可靠的一条：`lsof` 已经知道谁开着这个文件，不必在 SQLite 层面猜锁。
// 查不到就返回空数组 —— 提示是锦上添花，绝不因为「查不到」把启动搞挂。

import { execFileSync } from 'node:child_process';

export interface DbHolder {
    readonly pid: number;
    /** 进程名（lsof 的 COMMAND 列） */
    readonly command: string;
}

/**
 * 列出正在使用这个库文件的进程（**不含自己**）。
 *
 * @param selfPid 自己的 pid：本进程当然也开着它，列出来只会误导
 */
export function parseLsofHolders(output: string, selfPid: number): DbHolder[] {
    const holders: DbHolder[] = [];
    let pid: number | undefined;
    let command: string | undefined;
    for (const line of output.split('\n')) {
        if (line.startsWith('p')) pid = Number(line.slice(1));
        else if (line.startsWith('c')) command = line.slice(1);
        else if (line.startsWith('n')) {
            // 每个 n 行结束一条记录：lsof -F 的输出是 p/c/n 三行一组，可能有多组（多进程）
            if (pid !== undefined && pid !== selfPid) holders.push({ pid, command: command ?? 'unknown' });
            pid = undefined;
            command = undefined;
        }
    }
    return holders;
}

export function dbHoldersOf(dbPath: string, selfPid: number): DbHolder[] {
    let output: string;
    try {
        // `-F pcn` = 只输出 pid / command / name 的机器可读格式，解析比默认表格稳
        // 只在启动装配窗口调一次（把「谁占着这份库」说出来），之后从不重跑；改 async 要把 openStore 的调用链全部 await，收益不抵改面；超时 1.5s 已给死。
        // sync-io-ok: 启动装配窗口唯一一次探测，热路径永不再调
        output = execFileSync('lsof', ['-F', 'pcn', '--', dbPath], {
            encoding: 'utf8',
            timeout: 1500,
            stdio: ['ignore', 'pipe', 'ignore'],
        });
    } catch {
        // lsof 不存在 / 没有匹配（退出码 1）/ 超时：都当成「查不到」
        return [];
    }
    return parseLsofHolders(output, selfPid);
}

/**
 * 启动探测：**这份库现在能不能拿到写锁**，拿到不到就把占用者一并给出来。
 *
 * 用 `busy_timeout = 0` 的空事务探（立刻返回，绝不在启动路径上等 5 秒），
 * 探完恢复 5000 —— 探测不该改变后续行为。
 */
export async function probeWriteLock(
    db: { exec(sql: string): unknown },
    dbPath: string,
    selfPid = process.pid,
): Promise<{ held: boolean; holders: DbHolder[] }> {
    const holders = dbHoldersOf(dbPath, selfPid);
    try {
        await db.exec('PRAGMA busy_timeout = 0');
        await db.exec('BEGIN IMMEDIATE');
        await db.exec('COMMIT');
        return { held: false, holders };
    } catch {
        return { held: true, holders };
    } finally {
        try {
            await db.exec('PRAGMA busy_timeout = 5000');
        } catch {
            // 连接已坏就没什么可恢复的（后面的查询会自己抛）
        }
    }
}

/** 一句人话：`pid 1234 (node), pid 5678 (diy2)`；没人占 = undefined */
export function describeDbHolders(holders: readonly DbHolder[]): string | undefined {
    if (holders.length === 0) return undefined;
    return holders.map((holder) => `pid ${String(holder.pid)} (${holder.command})`).join('、');
}
