// worktree-checkpoint.test.ts —— worktree 半成品的定期 checkpoint 提交（Work #332 u3）。
//
// 为什么需要它（真实教训）：u3 的半成品长期躺在 worktree 里没提交，几个小时的工作只活在
// 工作区 —— 一删 / 一崩就没了。安排维护任务定期给未提交的 worktree 做 `wip(checkpoint)` 快照提交。
//
// 判据：
//   · 有未提交改动（git status 非空）→ git add -A + git commit（wip(checkpoint) 消息，--no-verify）
//   · 干净 → 不提交；rebase / merge / cherry-pick 中间态、index.lock 在 → 跳过（别打断 worker）
//   · 只扫 `<repo>.worktrees/*`（不碰主仓工作树）；不 push；commit 失败不炸（记录原因）
//   · 消息里的时间 = 本地时区 + 偏移（time-caliber 规范）

import { describe, expect, it } from 'vitest';

import {
    checkpointMessageOf,
    checkpointRepoWorktrees,
    checkpointWorktree,
    type CheckpointOptions,
} from '../src/worktree-checkpoint';
import { worktreesDirOf } from '../src/worktree-overlap';

interface Call {
    readonly args: readonly string[];
    readonly cwd: string;
}

function fakeGit(
    handler: (args: readonly string[], cwd: string) => string,
    calls: Call[],
): NonNullable<CheckpointOptions['git']> {
    return (args, cwd) => {
        calls.push({ args, cwd });
        return handler(args, cwd);
    };
}

describe('checkpointWorktree：未提交改动 → wip(checkpoint) 提交', () => {
    it('有改动 → git add -A + git commit --no-verify（消息带 wip(checkpoint)）', () => {
        const calls: Call[] = [];
        const git = fakeGit((args) => {
            if (args[0] === 'status') return ' M a.ts\n?? b.ts\n';
            if (args[0] === 'rev-parse') return '.git/none';
            return '';
        }, calls);
        const result = checkpointWorktree('/repo/diy.worktrees/325-a', {
            git,
            exists: () => false,
            now: () => new Date(2027, 0, 1, 10, 5).getTime(), // 本地时间 10:05（跨时区跑也稳）
        });
        expect(result).toMatchObject({ worktree: '325-a', committed: true, files: 2 });
        expect(calls.some((c) => c.args[0] === 'add' && c.args.includes('-A'))).toBe(true);
        const commit = calls.find((c) => c.args[0] === 'commit');
        expect(commit).toBeDefined();
        expect(commit!.args).toContain('--no-verify');
        const message = commit!.args[commit!.args.indexOf('-m') + 1] ?? '';
        expect(message).toMatch(/^wip\(checkpoint\):/);
        expect(message).toContain('2027-01-01 10:05');
    });

    it('干净（status 空）→ 不提交，reason=clean', () => {
        const calls: Call[] = [];
        const git = fakeGit((args) => {
            if (args[0] === 'status') return '';
            if (args[0] === 'rev-parse') return '.git/none';
            return '';
        }, calls);
        const result = checkpointWorktree('/repo/diy.worktrees/325-a', { git, exists: () => false, now: () => 0 });
        expect(result).toMatchObject({ committed: false, files: 0, reason: 'clean' });
        expect(calls.some((c) => c.args[0] === 'commit')).toBe(false);
        expect(calls.some((c) => c.args[0] === 'add')).toBe(false);
    });

    it('rebase / merge 中间态、index.lock 在 → 跳过（不打断正在跑的 git 操作）', () => {
        const calls: Call[] = [];
        const git = fakeGit((args) => {
            if (args[0] === 'status') return ' M a.ts\n';
            if (args[0] === 'rev-parse') return `.git/${args[2]}`;
            return '';
        }, calls);
        const inMerge = checkpointWorktree('/repo/diy.worktrees/325-a', {
            git,
            exists: (path) => path.endsWith('MERGE_HEAD'),
            now: () => 0,
        });
        expect(inMerge).toMatchObject({ committed: false, reason: 'in-progress:MERGE_HEAD' });
        expect(calls.some((c) => c.args[0] === 'commit')).toBe(false);

        const locked = checkpointWorktree('/repo/diy.worktrees/325-a', {
            git,
            exists: (path) => path.endsWith('index.lock'),
            now: () => 0,
        });
        expect(locked).toMatchObject({ committed: false, reason: 'index-lock' });
    });

    it('commit 失败（如 gpg 签名超时 / hook 拒）→ committed:false + reason 带错误，不抛', () => {
        const git = fakeGit((args) => {
            if (args[0] === 'status') return ' M a.ts\n';
            if (args[0] === 'rev-parse') return '.git/none';
            if (args[0] === 'commit') throw new Error('gpg failed to sign');
            return '';
        }, []);
        const result = checkpointWorktree('/repo/diy.worktrees/325-a', { git, exists: () => false, now: () => 0 });
        expect(result.committed).toBe(false);
        expect(result.reason).toContain('failed');
        expect(result.reason).toContain('gpg failed to sign');
    });
});

describe('checkpointRepoWorktrees：只扫 <repo>.worktrees/*（不碰主仓）', () => {
    it('逐个 worktree 做 checkpoint（不碰非目录 / 不存在 .worktrees 时返回空）', () => {
        const root = worktreesDirOf('/repo/diy');
        const seen: string[] = [];
        const git = fakeGit((args, cwd) => {
            if (args[0] === 'status') {
                seen.push(cwd);
                return cwd === `${root}/325-a` ? ' M a.ts\n' : '';
            }
            if (args[0] === 'rev-parse') return '.git/none';
            return '';
        }, []);
        const results = checkpointRepoWorktrees('/repo/diy', {
            git,
            exists: () => false,
            now: () => 0,
            readdir: () => [
                { name: '325-a', isDir: true },
                { name: '326-b', isDir: true },
                { name: 'README.md', isDir: false },
            ],
        });
        expect(results.map((r) => `${r.worktree}:${String(r.committed)}`)).toEqual(['325-a:true', '326-b:false']);
        expect(seen).toEqual([`${root}/325-a`, `${root}/326-b`]);
        expect(seen.some((dir) => dir === '/repo/diy')).toBe(false); // 主仓不碰

        expect(
            checkpointRepoWorktrees('/repo/nope', {
                readdir: () => {
                    throw new Error('ENOENT');
                },
            }),
        ).toEqual([]);
    });
});

describe('checkpointMessageOf：时间口径（本地 + 偏移）', () => {
    it('消息 = wip(checkpoint): …（YYYY-MM-DD HH:mm ±HH:MM 本地时间 + 偏移）', () => {
        const at = new Date(2027, 0, 1, 10, 5).getTime();
        const message = checkpointMessageOf(at);
        expect(message).toMatch(/^wip\(checkpoint\):.*2027-01-01 10:05 [+-]\d{2}:\d{2}/);
    });
});
