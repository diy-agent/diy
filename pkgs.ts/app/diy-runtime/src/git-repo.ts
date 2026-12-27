// git-repo.ts —— 从目录读出「这个房间属于哪个 GitHub 仓库」（2026-12-10）
//
// 为什么需要它：正文里的 `PR #787` 引用要生成 GitHub 链接，而**不同项目在不同仓库**
// （diy 在 diy-agent/diy、cops 在别的仓）。硬编码一个仓库名 = 别的项目里点开就错。
// 仓库的真源只有一处：项目目录的 `.git/config`（`remote.origin.url`）。
//
// 三个约束：
//   1. **只读**：读 `.git/config` 与 `.git` 文件（worktree 的 `.git` 是指针文件），不改任何东西；
//   2. **只在 GitHub 上认**：sgite / 本地裸仓没有 owner/repo 的网页形态，返回 undefined
//      （调用方据此退成「这个房间没有 GitHub 仓库」，而不是拼一个假的链接）；
//   3. **向上找**：房间目录可能是仓库的子目录（cwd 回退到某个包），最多找 8 层。

import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * `.git/config` 文本 → GitHub 的 `owner/repo`。
 *
 * 认的形态：
 *   `git@github.com:owner/repo.git`
 *   `https://github.com/owner/repo.git`
 *   `ssh://git@github.com/owner/repo.git`
 * 只取 `[remote "origin"]` 那一段的 `url`（多个 remote 时 origin 才是约定）。
 */
export function parseGithubRemote(configText: string): string | undefined {
    const section = /\[remote "origin"\]([\s\S]*?)(?=\n\[|$)/.exec(configText);
    if (section === null) return undefined;
    const url = /\n\s*url\s*=\s*(\S+)/.exec(section[1]!)?.[1];
    if (url === undefined) return undefined;
    // `github.com` 后面可能带端口（本机实测：`ssh://git@ssh.github.com:443/diy-agent/diy.git`）
    const match = /github\.com(?::\d+)?[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?$/.exec(url.trim());
    return match?.[1];
}

/** 读一个目录的 `.git/config`：普通仓是 `.git/config`，worktree 是 `.git` 文件里的 `gitdir:`。 */
async function configTextOf(dir: string): Promise<string | undefined> {
    const dotGit = join(dir, '.git');
    try {
        const st = await stat(dotGit);
        if (st.isFile()) {
            const pointer = (await readFile(dotGit, 'utf8')).trim();
            const gitdir = /^gitdir:\s*(.+)$/m.exec(pointer)?.[1];
            if (gitdir === undefined) return undefined;
            return await readFile(join(gitdir.trim(), 'config'), 'utf8');
        }
        return await readFile(join(dotGit, 'config'), 'utf8');
    } catch {
        return undefined;
    }
}

/**
 * 展开 `~`：房间的 `data.dir` 是用户写的形态（`~/git/diy/diy`，2026-12-10 实测 seed 出来就是
 * 带 `~` 的），而 `readFile` 不认 `~`。不展开 = 永远读不到 `.git/config`（PR 链接全落空）。
 */
export function expandHome(path: string): string {
    if (path === '~') return homedir();
    if (path.startsWith('~/')) return join(homedir(), path.slice(2));
    return path;
}

/**
 * 目录 → GitHub `owner/repo`。向上最多找 8 层；找不到 / 不是 GitHub 仓库 → `undefined`。
 *
 * 异步读：启动时为了让 server 不碰同步 IO（check-sync-io 的硬约束）。
 */
export async function githubRepoOf(dir: string): Promise<string | undefined> {
    let current = expandHome(dir);
    for (let depth = 0; depth < 8; depth += 1) {
        const text = await configTextOf(current);
        if (text !== undefined) return parseGithubRemote(text);
        const parent = dirname(current);
        if (parent === current) return undefined;
        current = parent;
    }
    return undefined;
}
