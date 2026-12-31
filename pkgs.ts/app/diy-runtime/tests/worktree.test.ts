// worktree.test.ts —— Work 的 worktree 目录解析 + cwdInfoOfChat（2026-12-31，Work #304 u2）。
//
// 要钉住的是：worktree 改名 / 删除后，worker 会话的 cwd 不再指着死目录还装作没事 ——
//   · 有项目下 `<Work 号>-*` 的最新 worktree → 自动跟过去（不用手写绝对路径）；
//   · 没有可用 worktree / 目录不存在 → note 明确写「目录不存在」，isFallback 说清回退了。

import { describe, expect, it } from 'vitest';

import { cwdInfoOfChat, type CwdDeps } from '../src/cwd';
import { latestWorktreeOf, worktreesDirOf, type WorktreeFs } from '../src/worktree';

function chat(type: string, data: Record<string, unknown>) {
    return { id: `r-${type}`, type, data, members: [] } as never;
}

describe('worktreesDirOf / latestWorktreeOf（rule.worktree-path / naming）', () => {
    it('worktree 父目录 = <仓库父目录>/<仓库目录名>.worktrees', () => {
        expect(worktreesDirOf('/Users/ccc/git/diy/diy')).toBe('/Users/ccc/git/diy/diy.worktrees');
        expect(worktreesDirOf('/Users/ccc/git/diy/diy/')).toBe('/Users/ccc/git/diy/diy.worktrees');
    });

    it('取该 Work 号 mtime 最新的 worktree；别的 Work 号 / 非目录不算', () => {
        const entries = [
            { name: '304-misc-bugs', isDir: true },
            { name: '304-old', isDir: true },
            { name: '3040-other', isDir: true }, // 前缀后面不是 `-` → 不算 304
            { name: '304-file', isDir: false },
            { name: '281-work-model', isDir: true },
        ];
        const mtimes: Record<string, number> = {
            '/repo/diy.worktrees/304-misc-bugs': 200,
            '/repo/diy.worktrees/304-old': 100,
        };
        const fs: Partial<WorktreeFs> = {
            readdir: () => entries,
            mtimeMs: (path) => mtimes[path] ?? 0,
        };
        expect(latestWorktreeOf('/repo/diy', 304, fs)).toBe('/repo/diy.worktrees/304-misc-bugs');
        expect(latestWorktreeOf('/repo/diy', 281, fs)).toBe('/repo/diy.worktrees/281-work-model');
    });

    it('没有 .worktrees 目录 / 该 Work 一个 worktree 都没有 → undefined', () => {
        expect(
            latestWorktreeOf('/repo/diy', 304, {
                readdir: () => {
                    throw new Error('ENOENT');
                },
            }),
        ).toBeUndefined();
        expect(latestWorktreeOf('/repo/diy', 999, { readdir: () => [], mtimeMs: () => 0 })).toBeUndefined();
    });
});

describe('cwdInfoOfChat：目录存在性 + 跟最新 worktree（u2）', () => {
    /** 注入的「哪些目录存在」白名单 */
    function deps(existing: readonly string[], over: Partial<CwdDeps> = {}): CwdDeps {
        const set = new Set(existing);
        return {
            launchDir: '/launch',
            botData: () => undefined,
            projectDir: () => undefined,
            taskDir: () => undefined,
            isDir: (dir) => set.has(dir),
            ...over,
        };
    }

    it('指定目录真存在 → 原样用，note 空、不是回退', () => {
        const info = cwdInfoOfChat(chat('worker', { dir: '/wt/a', projectId: 'p1' }), {
            ...deps(['/wt/a', '/proj'], { projectDir: () => '/proj' }),
        });
        expect(info).toEqual({ path: '/wt/a', note: '', isFallback: false });
    });

    it('指定目录不存在（worktree 删了）→ 自动跟到项目下最新 worktree，并说明目录不存在', () => {
        const info = cwdInfoOfChat(chat('worker', { dir: '/wt/281-work-model', projectId: 'p1' }), {
            ...deps(['/proj', '/proj.worktrees/284-workview-cards'], {
                projectDir: () => '/proj',
                worktreeOf: () => '/proj.worktrees/284-workview-cards',
            }),
        });
        expect(info?.path).toBe('/proj.worktrees/284-workview-cards');
        expect(info?.note).toContain('目录不存在：/wt/281-work-model');
        expect(info?.note).toContain('最新 worktree');
        expect(info?.isFallback).toBe(true);
    });

    it('没写 dir 但该 Work 有最新 worktree → 直接用它（不用手写绝对路径）', () => {
        const info = cwdInfoOfChat(chat('worker', { projectId: 'p1' }), {
            ...deps(['/proj', '/proj.worktrees/304-misc-bugs'], {
                projectDir: () => '/proj',
                worktreeOf: () => '/proj.worktrees/304-misc-bugs',
            }),
        });
        expect(info).toEqual({ path: '/proj.worktrees/304-misc-bugs', note: '', isFallback: false });
    });

    it('指定目录不存在且没有 worktree → 回退到项目目录并说明回退', () => {
        const info = cwdInfoOfChat(chat('worker', { dir: '/wt/gone', projectId: 'p1' }), {
            ...deps(['/proj'], { projectDir: () => '/proj' }),
        });
        expect(info?.path).toBe('/proj');
        expect(info?.note).toContain('目录不存在：/wt/gone');
        expect(info?.note).toContain('回退到项目目录');
        expect(info?.isFallback).toBe(true);
    });

    it('指定目录不存在且项目目录也不存在 → 原样返回死目录并标「目录不存在」', () => {
        const info = cwdInfoOfChat(chat('worker', { dir: '/wt/gone', projectId: 'p1' }), {
            ...deps([], { projectDir: () => '/proj' }),
        });
        expect(info).toEqual({ path: '/wt/gone', note: '目录不存在：/wt/gone', isFallback: false });
    });

    it('没有指定目录时项目目录不存在 → 标「目录不存在」；启动目录兜底同理', () => {
        const noProject = cwdInfoOfChat(chat('project', { projectId: 'p1' }), {
            ...deps([], { projectDir: () => '/proj' }),
        });
        expect(noProject?.path).toBe('/proj');
        expect(noProject?.note).toBe('目录不存在：/proj');

        const launch = cwdInfoOfChat(chat('project', {}), deps(['/launch']));
        expect(launch).toEqual({ path: '/launch', note: '', isFallback: true });
    });
});
