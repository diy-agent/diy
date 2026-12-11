// git-repo —— 目录 → GitHub 仓库（2026-12-10）
//
// PR 引用要按**房间所属项目**生成链接（用户 2026-12-10：「dev/diy 项目的 pr 不同怎么办」），
// 真源只有 `.git/config` 的 remote.origin.url。这里测解析的最小面。

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { expandHome, githubRepoOf, parseGithubRemote } from '../server/git-repo';

describe('parseGithubRemote', () => {
    it('ssh 形态（git@github.com:owner/repo.git）', () => {
        const config = '[remote "origin"]\n\turl = git@github.com:diy-agent/diy.git\n';
        expect(parseGithubRemote(config)).toBe('diy-agent/diy');
    });

    it('https 形态（含 .git 后缀与不带后缀）', () => {
        for (const url of ['https://github.com/diy-agent/diy.git', 'https://github.com/diy-agent/diy']) {
            expect(parseGithubRemote(`[remote "origin"]\n\turl = ${url}\n`)).toBe('diy-agent/diy');
        }
    });

    it('只看 origin，别的 remote 不算', () => {
        const config = '[remote "upstream"]\n\turl = https://github.com/other/repo.git\n';
        expect(parseGithubRemote(config)).toBeUndefined();
    });

    it('ssh 带端口（ssh://git@ssh.github.com:443/owner/repo.git，本机 remote 的实际形态）', () => {
        const config = '[remote "origin"]\n\turl = ssh://git@ssh.github.com:443/diy-agent/diy.git\n';
        expect(parseGithubRemote(config)).toBe('diy-agent/diy');
    });

    it('不是 GitHub 的仓库返回 undefined（不拼假链接）', () => {
        expect(parseGithubRemote('[remote "origin"]\n\turl = /Users/ccc/repos/local.git\n')).toBeUndefined();
    });
});

describe('expandHome', () => {
    it('展开 `~` 与 `~/…`（房间 data.dir 存的就是这种形态）', () => {
        expect(expandHome('~/git/diy/diy')).toBe(join(homedir(), 'git/diy/diy'));
        expect(expandHome('/abs/path')).toBe('/abs/path');
    });
});

describe('githubRepoOf', () => {
    it('从子目录向上找到仓库根的 .git/config', async () => {
        const root = await mkdtemp(join(tmpdir(), 'git-repo-'));
        try {
            await mkdir(join(root, '.git'), { recursive: true });
            await writeFile(
                join(root, '.git', 'config'),
                '[remote "origin"]\n\turl = git@github.com:diy-agent/diy.git\n',
            );
            await mkdir(join(root, 'pkgs.ts', 'ui'), { recursive: true });
            expect(await githubRepoOf(join(root, 'pkgs.ts', 'ui'))).toBe('diy-agent/diy');
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('worktree 的 .git 是文件（gitdir: 指针）也能读', async () => {
        const root = await mkdtemp(join(tmpdir(), 'git-repo-wt-'));
        try {
            const gitdir = join(root, 'real-git');
            await mkdir(gitdir, { recursive: true });
            await writeFile(join(gitdir, 'config'), '[remote "origin"]\n\turl = https://github.com/a/b.git\n');
            await mkdir(join(root, 'work'), { recursive: true });
            await writeFile(join(root, 'work', '.git'), `gitdir: ${gitdir}\n`);
            expect(await githubRepoOf(join(root, 'work'))).toBe('a/b');
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('没有 git 的目录返回 undefined', async () => {
        const root = await mkdtemp(join(tmpdir(), 'git-repo-none-'));
        try {
            expect(await githubRepoOf(root)).toBeUndefined();
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
});
