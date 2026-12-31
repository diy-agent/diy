// worktree.ts —— Work 的 worktree 目录解析（2026-12-31，Work #304 u2）。
//
// 背景：worker 会话的 cwd / Work.dir 是创建时写下的绝对路径。worktree 改名或删除之后，
// 那个路径就变成了“死目录”：read / edit 相对路径直接 ENOENT，worker 只能手写绝对路径绕。
//
// 约定（~/git/AGENTS.md 的 rule.worktree-path / worktree-naming）：
//   · worktree 放在 `<仓库父目录>/<仓库目录名>.worktrees/<标识>`；
//   · 标识 = `<任务号>-<主题>`（如 `304-misc-bugs`）。
// 所以「某个 Work 现在该在哪个 worktree」可以从项目仓库目录 + Work 编号算出来 ——
// 不用人在 Work.dir 里手写绝对路径。

import { readdirSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

/** 目录是不是真存在（且是目录）；任何 stat 错误（不存在 / 无权限）都算否 */
export function isDirPath(path: string): boolean {
    if (path === '') return false;
    try {
        return statSync(path).isDirectory();
    } catch {
        return false;
    }
}

/**
 * 项目仓库的 worktree 父目录：`<父目录>/<仓库目录名>.worktrees`。
 * 例：`/Users/ccc/git/diy/diy` → `/Users/ccc/git/diy/diy.worktrees`。
 */
export function worktreesDirOf(repoDir: string): string {
    const normalized = repoDir.replace(/[\\/]+$/, '');
    return join(dirname(normalized), `${basename(normalized)}.worktrees`);
}

/** 可注入的 fs 面（纯函数测试用；缺省走真 fs） */
export interface WorktreeFs {
    readonly readdir: (dir: string) => Array<{ name: string; isDir: boolean }>;
    readonly mtimeMs: (path: string) => number;
}

const realFs: WorktreeFs = {
    readdir: (dir) =>
        readdirSync(dir, { withFileTypes: true }).map((entry) => ({ name: entry.name, isDir: entry.isDirectory() })),
    mtimeMs: (path) => statSync(path).mtimeMs,
};

/**
 * 某个 Work 号**最新**的既有 worktree（2026-12-31，Work #304 u2）。
 *
 * 目录名必须匹配 `<number>-*`（`304-xxx` 匹配 304；`3040-xxx` 不匹配 —— 前缀后面必须紧跟 `-`）。
 * 「最新」= mtime 最新（同一个 Work 换过 worktree 时，最近改过的那个就是现在在用的）；
 * 一个都没有 / 读不了目录 → undefined（调用方按原回退链处理）。
 */
export function latestWorktreeOf(
    repoDir: string,
    workNumber: number,
    fs: Partial<WorktreeFs> = {},
): string | undefined {
    if (repoDir === '' || !Number.isFinite(workNumber)) return undefined;
    const readdir = fs.readdir ?? realFs.readdir;
    const mtimeMs = fs.mtimeMs ?? realFs.mtimeMs;
    const root = worktreesDirOf(repoDir);
    const prefix = `${String(workNumber)}-`;
    let best: { path: string; mtime: number } | undefined;
    let entries: Array<{ name: string; isDir: boolean }>;
    try {
        entries = readdir(root);
    } catch {
        return undefined; // 没有 .worktrees 目录 = 没建过 worktree
    }
    for (const entry of entries) {
        if (!entry.isDir || !entry.name.startsWith(prefix)) continue;
        const path = join(root, entry.name);
        let mtime: number;
        try {
            mtime = mtimeMs(path);
        } catch {
            continue;
        }
        if (best === undefined || mtime > best.mtime || (mtime === best.mtime && path > best.path)) {
            best = { path, mtime };
        }
    }
    return best?.path;
}
