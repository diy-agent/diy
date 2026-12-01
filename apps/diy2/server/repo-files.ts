// repo-files.ts —— 把仓库里的文档（`docs/plans/*.md`、demo `.html`）当**可点的产物**发出去。
//
// ── 为什么需要它（2026-11-29 用户：「产物链接无法点击，是否需要静态站点路由」）──
// 产物里最常见的一类是**仓库相对路径**：`docs/plans/2026-11-28-x.md`。它在 `<a href>` 里
// 会被浏览器当成「相对当前页面」→ `/room/docs/plans/…` → 404；而 `file://` 那条路在浏览器里
// 从 http 页面根本打不开（安全策略）。结果就是：账本里记了一堆产物，点一个打不开一个。
//
// 所以给它一个**稳定的 URL**：`/repo/<仓库相对路径>`。
//
// ── 安全边界（读的时候想清楚再改）──
// 1. **只读**：GET/HEAD，不写不删。
// 2. **只能在仓库根之内**：`resolve` 之后必须以 root + sep 开头（目录穿越拦在这里）。
// 3. **扩展名白名单**：md / html / 图片 / json / txt —— 不许把 `.ts` `.env` 这类源码与密钥发出去。
// 4. **html 用 CSP `sandbox` 隔离**：demo 页面里的脚本照常跑（allow-scripts），但它拿到的是
//    **不透明源**，读不到应用的 cookie / localStorage，也碰不到 `/api` 的登录态。
//    牺牲了「页面内同源请求」，换来「一个 demo 页写坏了也动不了应用」。
//
// `.md` 不引 markdown 渲染器（那会把一个依赖塞进服务端）：包一层 `<pre>` 原样给人看 ——
// 产物文档是给人**读文字**的，样式不值那个依赖。

import { createReadStream } from 'node:fs';
import type { Stats } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { extname, resolve, sep } from 'node:path';

/** 前缀：UI 侧的 `artifactHref` 与这里必须一致（两边各写一份字符串 = 迟早漂） */
export const REPO_FILE_PREFIX = '/repo/';

/** 允许发出去的扩展名（白名单，别改成黑名单：漏一个 `.env` 就是事故） */
const ALLOWED = new Map<string, string>([
    ['.md', 'text/markdown; charset=utf-8'],
    ['.html', 'text/html; charset=utf-8'],
    ['.htm', 'text/html; charset=utf-8'],
    ['.txt', 'text/plain; charset=utf-8'],
    ['.json', 'application/json; charset=utf-8'],
    ['.png', 'image/png'],
    ['.jpg', 'image/jpeg'],
    ['.jpeg', 'image/jpeg'],
    ['.webp', 'image/webp'],
    ['.svg', 'image/svg+xml'],
    ['.pdf', 'application/pdf'],
]);

function escapeHtml(text: string): string {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** markdown 包成最小 HTML：原样 `<pre>` + 一行出处（不引渲染器，见文件头注） */
function markdownPage(rel: string, body: string): string {
    return `<!doctype html><meta charset="utf-8"><title>${escapeHtml(rel)}</title>
<style>
  :root { color-scheme: light dark }
  body { margin: 0; padding: 16px 20px; font: 13px/1.65 ui-monospace, SFMono-Regular, Menlo, monospace }
  header { font: 12px/1.4 system-ui, sans-serif; color: #888; margin-bottom: 12px }
  pre { white-space: pre-wrap; word-break: break-word; margin: 0 }
</style>
<header>${escapeHtml(rel)} · 仓库相对路径（<code>${escapeHtml(REPO_FILE_PREFIX + rel)}</code>）</header>
<pre>${escapeHtml(body)}</pre>`;
}

async function statOf(file: string): Promise<Stats | null> {
    try {
        return await stat(file);
    } catch {
        return null;
    }
}

export type RepoFileHandler = (pathname: string, res: ServerResponse) => Promise<boolean>;

/**
 * 建一个仓库文件处理器。`repoRoot` = 仓库根（服务进程的 cwd）；
 * 命中且合法 → `true`（已写完响应）；不是 `/repo/` 前缀或文件不存在 → `false`（交回调用方走 SPA 回退）。
 */
export function createRepoFileHandler(repoRoot: string): RepoFileHandler {
    const root = resolve(repoRoot);
    return async (pathname, res) => {
        if (!pathname.startsWith(REPO_FILE_PREFIX)) return false;
        let rel: string;
        try {
            rel = decodeURIComponent(pathname.slice(REPO_FILE_PREFIX.length));
        } catch {
            res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('路径编码不合法');
            return true;
        }
        rel = rel.replace(/^\/+/, '');
        const file = resolve(root, rel);
        if (file !== root && !file.startsWith(root + sep)) {
            res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('只能读仓库内的文件');
            return true;
        }
        const ext = extname(file).toLowerCase();
        const type = ALLOWED.get(ext);
        if (type === undefined) {
            res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
            res.end(`这种文件不发（只发 ${[...ALLOWED.keys()].join(' ')}）`);
            return true;
        }
        const st = await statOf(file);
        if (st === null || !st.isFile()) {
            // **404 而不是落到 SPA 回退**（2026-12-01 用户：「打不开的链接应该 404，不应该导航到聊天」）。
            // 以前这里 `return false`，调用方接着走静态回退 → 返回 index.html → 点产物链接跳到聊天首页，
            // 看起来像「链接坏了但页面没错」。产物最常见的失效就是**文件只在某个 worktree 里**
            //（main 的工作区没有它），这时必须明说，而不是假装成功。
            res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-cache' });
            res.end(
                `仓库里没有这个文件：${rel}\n\n` +
                    '常见原因：它是某个 worktree / 分支里的文件 —— 那边删了或还没合进 main。\n' +
                    '`/repo/` 只发**当前工作区**（服务进程的 cwd）里的文件。',
            );
            return true;
        }

        if (ext === '.md') {
            const body = await readFile(file, 'utf8');
            const html = markdownPage(rel, body);
            res.writeHead(200, {
                'content-type': 'text/html; charset=utf-8',
                // 内容会随分支/工作区变：不缓存，免得看到上一版
                'cache-control': 'no-cache',
                'content-security-policy': 'sandbox allow-scripts allow-popups allow-forms allow-modals',
            });
            res.end(html);
            return true;
        }

        res.writeHead(200, {
            'content-type': type,
            'cache-control': 'no-cache',
            'x-content-type-options': 'nosniff',
            // demo 页的脚本照常跑，但源不透明：读不到应用的 cookie / localStorage
            ...(ext === '.html' || ext === '.htm'
                ? { 'content-security-policy': 'sandbox allow-scripts allow-popups allow-forms allow-modals' }
                : {}),
        });
        createReadStream(file).pipe(res);
        return true;
    };
}
