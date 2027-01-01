// worktree-overlap.test.ts —— 并行派活的「文件范围 overlap 预检」（Work #332 u2）。
//
// 为什么要有它（2027-01-01 教训）：4 个 worker 同时开工、各自开 worktree，结果 4 个 PR
// 「两两撞文件」（entity-runtime/system-context.ts、globals-schema.ts、apps/diy/server/app.ts…），
// 每个都要 rebase 解冲突、谁也不知道自己踩了谁的脚。派活时（`works.spawn`）就该先看一眼：
//   · 其他活跃 worktree 已经改了哪些文件（git 改动 = 未提交 + 未合入提交）；
//   · 它们之间有没有互撞；本次声明的文件范围有没有撞上。
//
// 判据（纯函数 + 可注入 git）：
//   · 同一文件出现在 ≥2 个 worktree 的改动集 → collision（一条一行）；
//   · 声明范围（文件或目录前缀）命中别的 worktree 已改文件 → scopeHit；
//   · 单个 worktree 自己不算撞；空改动集（已合入 + 干净）不算活跃。

import { describe, expect, it } from 'vitest';

import {
    buildOverlapReport,
    collectWorktreeChanges,
    findOverlaps,
    findScopeHits,
    matchScope,
    worktreesDirOf,
    type GitRunner,
    type WorktreeFileSet,
} from '../src/worktree-overlap';

describe('findOverlaps：两个活跃 worktree 改同一文件即撞', () => {
    it('同一文件在 2 个 worktree 的改动集里 → 一条 collision，按路径排序', () => {
        const sets: WorktreeFileSet[] = [
            { worktree: '325-a', files: ['x.ts', 'b.ts'] },
            { worktree: '326-b', files: ['b.ts', 'c.ts'] },
            { worktree: '327-c', files: ['a.ts', 'x.ts'] },
        ];
        expect(findOverlaps(sets)).toEqual([
            { path: 'b.ts', worktrees: ['325-a', '326-b'] },
            { path: 'x.ts', worktrees: ['325-a', '327-c'] },
        ]);
    });

    it('没有重叠 / 只有一个 worktree → 空', () => {
        expect(findOverlaps([])).toEqual([]);
        expect(findOverlaps([{ worktree: 'a', files: ['x.ts'] }, { worktree: 'b', files: ['y.ts'] }])).toEqual([]);
        expect(findOverlaps([{ worktree: 'a', files: ['x.ts', 'x.ts'] }])).toEqual([]);
    });
});

describe('matchScope / findScopeHits：声明范围（文件或目录前缀）与别的 worktree 撞', () => {
    it('范围可写具体文件或目录前缀；目录前缀要按路径边界匹配', () => {
        expect(matchScope(['a/b.ts', 'c/d/e.ts'], ['a/b.ts'])).toEqual(['a/b.ts']);
        expect(matchScope(['a/b/c.ts', 'a/bc.ts'], ['a/b'])).toEqual(['a/b/c.ts']); // a/b 不当 a/bc 的前缀
        expect(matchScope(['a/b/c.ts'], ['a/b/'])).toEqual(['a/b/c.ts']); // 带斜杠也认
        expect(matchScope(['a/b.ts'], ['z/'])).toEqual([]);
    });

    it('命中别的 worktree 的已改文件 → scopeHits（带 worktree 名）', () => {
        const sets: WorktreeFileSet[] = [
            { worktree: '325-a', files: ['pkgs.ts/agent/entity-runtime/src/system-context.ts', 'x.ts'] },
            { worktree: '326-b', files: ['pkgs.ts/agent/tools/src/build.ts'] },
        ];
        expect(findScopeHits(sets, ['pkgs.ts/agent/entity-runtime/src/'])).toEqual([
            { path: 'pkgs.ts/agent/entity-runtime/src/system-context.ts', worktrees: ['325-a'] },
        ]);
        expect(findScopeHits(sets, [])).toEqual([]);
    });
});

describe('buildOverlapReport：预检报告（活跃清单 + 互撞 + 声明范围命中 + 人读告警）', () => {
    it('空改动集不算活跃；有互撞/命中才有 warnings', () => {
        const sets: WorktreeFileSet[] = [
            { worktree: '325-a', files: ['x.ts', 'y.ts'] },
            { worktree: '326-b', files: ['y.ts'] },
            { worktree: '310-old', files: [] }, // 已合入 + 干净 → 不活跃
        ];
        const clean = buildOverlapReport(sets, []);
        expect(clean.active.map((a) => a.worktree)).toEqual(['325-a', '326-b']);
        expect(clean.collisions).toEqual([{ path: 'y.ts', worktrees: ['325-a', '326-b'] }]);
        expect(clean.scopeHits).toEqual([]);
        expect(clean.warnings.length).toBe(1);
        expect(clean.warnings[0]).toContain('y.ts');
        expect(clean.warnings[0]).toContain('325-a');
        expect(clean.warnings[0]).toContain('326-b');

        const scoped = buildOverlapReport(sets, ['x.ts']);
        expect(scoped.scopeHits).toEqual([{ path: 'x.ts', worktrees: ['325-a'] }]);
        expect(scoped.warnings.some((w) => w.includes('范围') && w.includes('x.ts'))).toBe(true);

        expect(buildOverlapReport([], []).warnings).toEqual([]);
    });
});

describe('collectWorktreeChanges：读 <repo>.worktrees/* 的 git 改动（未提交 + 未合入提交）', () => {
    it('只扫 worktrees 目录里的目录；排除本 Work 自己的编号前缀；merged/干净 = 空集', () => {
        const root = worktreesDirOf('/repo/diy');
        const calls: Array<{ args: readonly string[]; cwd: string }> = [];
        const git: GitRunner = (args, cwd) => {
            calls.push({ args, cwd });
            if (args[0] === 'status') {
                return cwd.endsWith('325-a') ? ' M a.ts\n?? new.ts\n' : '';
            }
            if (args[0] === 'diff') {
                return cwd.endsWith('326-b') ? 'b.ts\n' : '';
            }
            return '';
        };
        const sets = collectWorktreeChanges('/repo/diy', {
            excludePrefix: '332-',
            base: 'main',
            deps: {
                readdir: () => [
                    { name: '325-a', isDir: true },
                    { name: '326-b', isDir: true },
                    { name: '332-self', isDir: true }, // 本 Work 自己的 worktree → 排除
                    { name: '310-old', isDir: true },
                    { name: 'README.md', isDir: false },
                ],
                git,
            },
        });
        expect(sets).toEqual([
            { worktree: '325-a', files: ['a.ts', 'new.ts'] },
            { worktree: '326-b', files: ['b.ts'] },
            { worktree: '310-old', files: [] },
        ]);
        expect(calls.some((c) => c.cwd.endsWith('332-self'))).toBe(false);
        expect(calls.some((c) => c.cwd === root + '/325-a' || c.cwd.endsWith('/325-a'))).toBe(true);
    });

    it('worktrees 目录不存在 / 单个 worktree 的 git 报错 → 不炸（容错）', () => {
        const sets = collectWorktreeChanges('/repo/diy', {
            deps: {
                readdir: () => {
                    throw new Error('ENOENT');
                },
                git: () => '',
            },
        });
        expect(sets).toEqual([]);

        const thrown = collectWorktreeChanges('/repo/diy', {
            base: 'main',
            deps: {
                readdir: () => [{ name: '325-a', isDir: true }],
                git: (args) => {
                    if (args[0] === 'status') return ' M ok.ts\n';
                    throw new Error('git diff failed');
                },
            },
        });
        expect(thrown).toEqual([{ worktree: '325-a', files: ['ok.ts'] }]);
    });

    it('status 里重命名行（old -> new）取新路径', () => {
        const sets = collectWorktreeChanges('/repo/diy', {
            base: 'main',
            deps: {
                readdir: () => [{ name: '325-a', isDir: true }],
                git: (args) => (args[0] === 'status' ? 'R  old.ts -> new.ts\n' : ''),
            },
        });
        expect(sets).toEqual([{ worktree: '325-a', files: ['new.ts'] }]);
    });
});
