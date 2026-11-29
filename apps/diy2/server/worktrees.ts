// worktrees.ts —— 本机 worktree 一览（给上下文投「谁在用哪个目录」）。
//
// 为什么是宿主算而不是让模型自己 `git worktree list`（2026-11-29）：
//   · 模型每轮都要为这一个问题 fork 一次 git，且**看到的还是原始输出**（没有房间号 → 标题的映射）；
//   · 更糟的是它会把这个输出当「归属证据」用，而目录名 + mtime 对「另一个房间的自己」同样成立
//     —— 房间 29 就是这么把房间 #41 的 worktree 判成「另一个 bot 正在写」的（journal seq 948）。
// 所以这里把归属**算好**：目录名前缀 = 房间号 → 查 rooms 拿标题；模型只负责读。
//
// 刷新策略：**stale-while-revalidate** —— 取数时若超过 TTL，立刻返回上一份、后台刷新的那份下一轮生效。
// 不阻塞上下文组装（provider 是同步的），也不至于每轮 fork 一个 git。

import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { promisify } from 'node:util';

import type { WorktreeFact } from '@diy-agent/entity-runtime';

const run = promisify(execFile);

/** 多久重扫一次（worktree 的增删以分钟计；30s 足够，又不会让每次组装都 fork） */
const TTL_MS = 30_000;

/** 最多投几条（再多说明并行太多，让模型自己去查；system 里每个 worktree 只值三个词） */
const MAX_ROWS = 20;

/** 毫秒 → 「3 分钟前」这种。粗粒度就够：这一栏要回答的是「刚动过吗」 */
export function humanAge(ms: number): string {
    const seconds = Math.max(0, Math.round(ms / 1000));
    if (seconds < 60) return `${seconds} 秒前`;
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `${minutes} 分钟前`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours} 小时前`;
    return `${Math.round(hours / 24)} 天前`;
}

/** `git worktree list --porcelain` 的解析（纯函数，单测直接喂文本） */
export function parseWorktreePorcelain(text: string): Array<{ path: string; branch: string }> {
    const out: Array<{ path: string; branch: string }> = [];
    let path: string | undefined;
    let branch = '';
    const flush = (): void => {
        if (path !== undefined) out.push({ path, branch });
        path = undefined;
        branch = '';
    };
    for (const line of text.split('\n')) {
        if (line.startsWith('worktree ')) {
            flush();
            path = line.slice('worktree '.length).trim();
        } else if (line.startsWith('branch ')) {
            branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
        } else if (line.trim() === '') {
            flush();
        }
    }
    flush();
    return out;
}

export interface WorktreeScanOptions {
    /** 仓库根（不在仓库里 = null → 整节不投） */
    repoRoot: string | null;
    /** 房间号 → 标题（宿主查表；查不到只有号码） */
    rooms: () => readonly { number: number; title: string }[];
    /** 取「现在」（测试可注入） */
    now?: () => number;
}

/**
 * 造一个取数函数：调用它拿到**当前的** worktree 一览（可能比磁盘滞后 <= TTL）。
 *
 * 返回 `undefined` 表示「这台实例没有仓库」—— 与「有仓库但一条 worktree 都没有」（`[]`）
 * 是两件事：前者整节不投，后者投一条「只有主仓库」。
 */
export function createWorktreeFacts(opts: WorktreeScanOptions): () => readonly WorktreeFact[] | undefined {
    const now = opts.now ?? Date.now;
    let cache: WorktreeFact[] | undefined;
    let scannedAt = 0;
    let inflight = false;

    const refresh = async (): Promise<void> => {
        const repoRoot = opts.repoRoot;
        if (repoRoot === null || inflight) return;
        inflight = true;
        try {
            const { stdout } = await run('git', ['-C', repoRoot, 'worktree', 'list', '--porcelain'], {
                timeout: 5_000,
                maxBuffer: 1 << 20,
            });
            const titles = new Map<number, string>(opts.rooms().map((room) => [room.number, room.title]));
            const rows: WorktreeFact[] = [];
            for (const item of parseWorktreePorcelain(stdout)) {
                // 主工作树不是「某个房间的 worktree」，投了只会让「[main] 是你自己」这种噪音进 system
                if (item.path === repoRoot) continue;
                const name = basename(item.path);
                const prefix = /^(\d+)-/.exec(name);
                const room = prefix === null ? undefined : Number(prefix[1]);
                const title = room === undefined ? undefined : titles.get(room);
                let ago = '';
                try {
                    const info = await stat(item.path);
                    ago = humanAge(now() - info.mtimeMs);
                } catch {
                    /* 目录刚被删：这条 still 有意义（说明「刚才还在」），只是没时间 */
                }
                rows.push({
                    name,
                    branch: item.branch,
                    ...(room === undefined ? {} : { room }),
                    ...(title === undefined ? {} : { title }),
                    ago,
                });
            }
            rows.sort((a, b) => (b.room ?? -1) - (a.room ?? -1));
            cache = rows.slice(0, MAX_ROWS);
            scannedAt = now();
        } catch {
            // 扫失败（git 不在 PATH / 仓库被删）保留上一份：宁可旧，也别把「刚建的那个」藏起来
        } finally {
            inflight = false;
        }
    };

    // 启动先扫一次：首轮上下文就有数据（不 await，装配不等它）
    void refresh();

    return () => {
        if (opts.repoRoot === null) return undefined;
        if (now() - scannedAt > TTL_MS) void refresh();
        return cache;
    };
}
