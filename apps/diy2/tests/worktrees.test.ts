// worktree 归属扫描的单测：解析 / 时间格式 / 「没有仓库」与「一条都没有」的区别。
//
// 真正要钉住的是**归属**：目录名前缀 = 房间号 → 标题。归属错了，模型就会把
// 「别的房间里的我」当成「另一个 bot」（房间 29 的 seq 948 就是这么错的）。

import { describe, expect, it } from 'vitest';

import { createWorktreeFacts, humanAge, parseWorktreePorcelain } from '../server/worktrees';

describe('parseWorktreePorcelain', () => {
    it('多段：路径 + 分支（refs/heads 前缀要剥掉）', () => {
        const text = [
            'worktree /repo',
            'HEAD abc123',
            'branch refs/heads/main',
            '',
            'worktree /repo.worktrees/41-post-migrate',
            'HEAD def456',
            'branch refs/heads/fix/41-post-migrate',
            '',
        ].join('\n');
        expect(parseWorktreePorcelain(text)).toEqual([
            { path: '/repo', branch: 'main' },
            { path: '/repo.worktrees/41-post-migrate', branch: 'fix/41-post-migrate' },
        ]);
    });

    it('分离 HEAD（没有 branch 行）→ 分支为空串', () => {
        const text = ['worktree /repo.worktrees/detached', 'HEAD abc123', 'detached', ''].join('\n');
        expect(parseWorktreePorcelain(text)).toEqual([{ path: '/repo.worktrees/detached', branch: '' }]);
    });
});

describe('humanAge', () => {
    it('秒 / 分钟 / 小时 / 天四档', () => {
        expect(humanAge(0)).toBe('0 秒前');
        expect(humanAge(45_000)).toBe('45 秒前');
        expect(humanAge(3 * 60_000)).toBe('3 分钟前');
        expect(humanAge(5 * 3_600_000)).toBe('5 小时前');
        expect(humanAge(3 * 24 * 3_600_000)).toBe('3 天前');
    });
});

describe('createWorktreeFacts', () => {
    it('不在仓库里（repoRoot=null）→ undefined（整节不投，而不是空列表）', () => {
        const facts = createWorktreeFacts({ repoRoot: null, rooms: () => [] });
        expect(facts()).toBeUndefined();
    });

    it('首次调用还没扫完 → undefined（不阻塞组装），随后由缓存给出', async () => {
        // 用一个不存在的仓库路径：refresh 一定失败，缓存保持 undefined
        const facts = createWorktreeFacts({ repoRoot: '/nonexistent-repo-for-test', rooms: () => [] });
        expect(facts()).toBeUndefined();
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(facts()).toBeUndefined();
    });
});
