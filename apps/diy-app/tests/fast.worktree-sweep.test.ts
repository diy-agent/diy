// fast.worktree-sweep.test.ts —— `scripts/worktree-sweep.mjs` 的判定（##u9）。
//
// 判据三条（全中才算「可删」）：分支内容已进基线 / 没有未提交改动 / 不是当前这份。
// 这里在临时仓里造三种真情形，钉住「可删 / 留着」的分界 —— 删错一个 = 别人的活跟着没了。

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SCRIPT = path.resolve(__dirname, '../../../scripts/worktree-sweep.mjs');

/** 在临时仓里跑一条 git（关签名：测试环境不该依赖 GPG） */
function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
}

interface Row {
    path: string;
    branch: string;
    deletable: boolean;
    prunable: boolean;
    reasons: string[];
}

describe('worktree-sweep', () => {
    it('合并过的可删；没合并的、有未提交改动的留着', () => {
        const root = mkdtempSync(path.join(tmpdir(), 'diy-wt-sweep-'));
        const repo = path.join(root, 'repo');
        git(root, 'init', '-q', '-b', 'main', repo);
        writeFileSync(path.join(repo, 'a.txt'), '1\n');
        git(repo, 'add', '-A');
        git(repo, 'commit', '-qm', 'init');

        // ① 已合并：开分支 → 改 → 合回 main
        const merged = path.join(root, 'wt-merged');
        git(repo, 'worktree', 'add', '-q', '-b', 'merged-branch', merged);
        writeFileSync(path.join(merged, 'b.txt'), '2\n');
        git(merged, 'add', '-A');
        git(merged, 'commit', '-qm', 'merged work');
        git(repo, 'merge', '-q', '--no-ff', '-m', 'merge', 'merged-branch');

        // ② squash 合并（GitHub 那种：分支提交不是 main 的祖先，但补丁等价）
        const squashed = path.join(root, 'wt-squashed');
        git(repo, 'worktree', 'add', '-q', '-b', 'squash-branch', squashed);
        writeFileSync(path.join(squashed, 'c.txt'), '3\n');
        git(squashed, 'add', '-A');
        git(squashed, 'commit', '-qm', 'squash work');
        git(repo, 'merge', '-q', '--squash', 'squash-branch');
        git(repo, 'commit', '-qm', 'squash merge');

        // ③ 没合并：分支上有自己的提交
        const unmerged = path.join(root, 'wt-unmerged');
        git(repo, 'worktree', 'add', '-q', '-b', 'wip-branch', unmerged);
        writeFileSync(path.join(unmerged, 'd.txt'), '4\n');
        git(unmerged, 'add', '-A');
        git(unmerged, 'commit', '-qm', 'wip');

        // ④ 已合并但脏：分支合完了、目录里还躺着改动 ⇒ 不能删
        const dirty = path.join(root, 'wt-dirty');
        git(repo, 'worktree', 'add', '-q', '-b', 'dirty-branch', dirty);
        writeFileSync(path.join(dirty, 'e.txt'), '5\n');
        git(dirty, 'add', '-A');
        git(dirty, 'commit', '-qm', 'dirty work');
        git(repo, 'merge', '-q', '--no-ff', '-m', 'merge dirty', 'dirty-branch');
        writeFileSync(path.join(dirty, 'scratch.txt'), '未提交\n');

        // ⑤ 目录被 `rm -rf` 掉了、只剩登记：既不是「可删」（`worktree remove` 会失败），
        //    也谈不上「留着」—— 该走 `worktree prune`，所以单列一类。
        const gone = path.join(root, 'wt-gone');
        git(repo, 'worktree', 'add', '-q', '-b', 'gone-branch', gone);
        rmSync(gone, { recursive: true, force: true });

        const out = execFileSync('node', [SCRIPT, '--json'], {
            cwd: repo,
            encoding: 'utf8',
            env: { ...process.env, DIY_CHECK_SYNC_ROOT: repo },
        });
        const report = JSON.parse(out) as { entries: Row[] };
        const row = (name: string): Row => {
            const found = report.entries.find((entry) => entry.branch === name);
            if (found === undefined) throw new Error(`没有 ${name} 这一条`);
            return found;
        };

        expect(row('merged-branch').deletable).toBe(true);
        expect(row('squash-branch').deletable).toBe(true); // squash / cherry-pick 也算已合并
        expect(row('wip-branch').deletable).toBe(false);
        expect(row('wip-branch').reasons.join()).toContain('没并入');
        expect(row('dirty-branch').deletable).toBe(false);
        expect(row('dirty-branch').reasons.join()).toContain('未提交');
        expect(row('gone-branch').prunable).toBe(true);
        expect(row('gone-branch').deletable).toBe(false); // 别让照抄的人白跑一条 `worktree remove`
    }, 30_000);
});
