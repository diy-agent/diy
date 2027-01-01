// worktree-checkpoint.ts —— worktree 半成品的定期 checkpoint 提交（2027-01-01，Work #332 u3）。
//
// 为什么需要它（真实教训）：u3 的半成品长期躺在 worktree 里没提交 —— 几个小时的工作只活在
// 工作区，一删 / 一崩就没了。这里给维护任务提供「给未提交的 worktree 落一个 wip 快照提交」。
//
// 判据（安全边界）：
//   · 只扫 `<repo>.worktrees/*`（不碰主仓工作树）；不 push、不改 main、不删分支；
//   · 有改动（git status 非空）→ `git add -A` + `git commit --no-verify -m "wip(checkpoint): …"`；
//   · 跳过：干净 / rebase·merge·cherry-pick·revert·bisect 中间态 / index.lock 在（worker 正
//     在做 git 操作，别打断）/ commit 失败（记录原因不抛，别把维护任务带崩）；
//   · 消息里的时间 = 本地时区 + 偏移（time-caliber 规范）。
//
// 依赖（git / readdir / exists / now）都可注入 —— 单测不碰真仓库。

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import { parseStatusPaths, type GitRunner, worktreesDirOf } from './worktree-overlap';

/** 这些标记在（gitdir 里）说明这个 worktree 正处于多步操作中间态 —— 别抢着 add/commit */
const IN_PROGRESS_MARKERS = [
    'rebase-merge',
    'rebase-apply',
    'MERGE_HEAD',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'BISECT_LOG',
] as const;

export interface CheckpointOptions {
    readonly git?: GitRunner;
    readonly readdir?: (dir: string) => Array<{ name: string; isDir: boolean }>;
    readonly exists?: (path: string) => boolean;
    readonly now?: () => number;
}

export interface CheckpointResult {
    /** worktree 目录名（`<任务号>-<主题>`） */
    readonly worktree: string;
    readonly committed: boolean;
    /** 未提交改动文件数（commit 失败也照报） */
    readonly files: number;
    /** 未提交时的原因：`clean` / `in-progress:<标记>` / `index-lock` / `failed:<错误>` */
    readonly reason?: string;
}

const defaultReaddir = (dir: string): Array<{ name: string; isDir: boolean }> =>
    readdirSync(dir, { withFileTypes: true }).map((entry) => ({ name: entry.name, isDir: entry.isDirectory() }));

/** 64s 上限：gpg 签名 / pinentry 卡住时别把维护任务挂死（超时抛错 → 记 failed 原因） */
const GIT_TIMEOUT_MS = 64_000;

const defaultGit: GitRunner = (args, cwd) =>
    execFileSync('git', [...args], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: 16 << 20,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, // default-params-ok: 给子进程 git 禁交互提示（不是业务参数缺省）
    });

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** 本地时间 + 偏移（`YYYY-MM-DD HH:mm ±HH:MM`；time-caliber 规范：记录类时间一律本地时区 + 偏移） */
export function formatLocalMinute(at: number): string {
    const date = new Date(at);
    const offsetMin = -date.getTimezoneOffset();
    const sign = offsetMin >= 0 ? '+' : '-';
    const abs = Math.abs(offsetMin);
    const day = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
    const time = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
    return `${day} ${time} ${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

export function checkpointMessageOf(at: number): string {
    return `wip(checkpoint): 自动快照未提交改动（${formatLocalMinute(at)}）`;
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** 用 `git rev-parse --git-path <名>` 定位 gitdir 里的文件（worktree 的 .git 是文件，不能直接拼路径） */
function gitPathOf(dir: string, git: GitRunner, name: string): string {
    try {
        const p = git(['rev-parse', '--git-path', name], dir).trim();
        return resolve(dir, p);
    } catch {
        return join(dir, '.git', name);
    }
}

/**
 * 给一个 worktree 做 checkpoint：有未提交改动就 `git add -A` + `git commit --no-verify`。
 * 返回结果不抛错（commit 失败记 `failed:<错误>`）。
 */
export function checkpointWorktree(dir: string, options: CheckpointOptions = {}): CheckpointResult {
    const git = options.git ?? defaultGit;
    const exists = options.exists ?? existsSync;
    const now = options.now ?? Date.now;
    const worktree = basename(dir);

    let status: string;
    try {
        status = git(['status', '--porcelain=v1', '-uall'], dir);
    } catch (error) {
        return { worktree, committed: false, files: 0, reason: `failed:${errorText(error)}` };
    }
    const files = parseStatusPaths(status).length;
    if (files === 0) return { worktree, committed: false, files: 0, reason: 'clean' };

    for (const marker of IN_PROGRESS_MARKERS) {
        if (exists(gitPathOf(dir, git, marker))) {
            return { worktree, committed: false, files, reason: `in-progress:${marker}` };
        }
    }
    if (exists(gitPathOf(dir, git, 'index.lock'))) {
        return { worktree, committed: false, files, reason: 'index-lock' };
    }

    try {
        git(['add', '-A'], dir);
        // --no-verify：半成品不该被 pre-commit 钩子拦（那会把「快照」变成「必须先通过检查」）
        git(['commit', '--no-verify', '-m', checkpointMessageOf(now())], dir);
        return { worktree, committed: true, files };
    } catch (error) {
        return { worktree, committed: false, files, reason: `failed:${errorText(error)}` };
    }
}

/** 扫 `<repo>.worktrees/*` 逐个 checkpoint（不碰主仓；没有 .worktrees 目录就返回空） */
export function checkpointRepoWorktrees(repoDir: string, options: CheckpointOptions = {}): CheckpointResult[] {
    const readdir = options.readdir ?? defaultReaddir;
    const root = worktreesDirOf(repoDir);
    let entries: Array<{ name: string; isDir: boolean }>;
    try {
        entries = readdir(root);
    } catch {
        return [];
    }
    const out: CheckpointResult[] = [];
    for (const entry of entries) {
        if (!entry.isDir) continue;
        out.push(checkpointWorktree(join(root, entry.name), options));
    }
    return out;
}
