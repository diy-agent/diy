// repo-files.test.ts —— `/repo/<仓库相对路径>`：让「文档」类产物在浏览器里点得开。
//
// 用户 2026-11-29：「产物链接无法点击，是否需要静态站点路由」。根因：`docs/plans/x.md`
// 塞进 `<a href>` 会按当前页面拼成 `/room/docs/plans/x.md` → 404；`file://` 从 http 页面打不开。
//
// 这里钉的是**服务端那半**的边界（另一半在 entity-chat 的 artifactLink.test）：
//   · md 渲染成能读的 HTML（`<pre>` + 出处），不是裸文本
//   · 只发白名单里的扩展名 —— `.ts` / `.env` 一律 403
//   · 目录穿越一律 403（`resolve` 后必须仍在仓库根内）
//   · 不是 `/repo/` 前缀、或者文件不存在 → `false`（交回调用方走 SPA 回退，别抢路由）
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createRepoFileHandler, REPO_FILE_PREFIX } from '../server/repo-files';

let root: string;

beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'diy2-repo-files-'));
    await mkdir(join(root, 'docs/plans'), { recursive: true });
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'docs/plans/x.md'), '# 标题\n\n正文 <b>不是标签</b>\n');
    await writeFile(join(root, 'src/secret.ts'), 'export const token = "x";\n');
});

afterAll(async () => {
    await rm(root, { recursive: true, force: true });
});

/** 够用就好的假响应：只记状态码 / 头 / body（md 走 end，不涉及流） */
function fakeRes(): ServerResponse & { status?: number; headers: Record<string, string>; body: string } {
    const res = {
        status: undefined as number | undefined,
        headers: {} as Record<string, string>,
        body: '',
        writeHead(code: number, headers?: Record<string, string>) {
            res.status = code;
            Object.assign(res.headers, headers ?? {});
            return res;
        },
        end(chunk?: string) {
            res.body += chunk ?? '';
            return res;
        },
    };
    return res as unknown as ServerResponse & { status?: number; headers: Record<string, string>; body: string };
}

describe('createRepoFileHandler', () => {
    const handler = () => createRepoFileHandler(root);

    it('md 渲染成能读的 HTML（转义 + 带出处），并且不缓存', async () => {
        const res = fakeRes();
        const handled = await handler()(REPO_FILE_PREFIX + 'docs/plans/x.md', res);
        expect(handled).toBe(true);
        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toContain('text/html');
        expect(res.headers['cache-control']).toBe('no-cache');
        expect(res.body).toContain('<pre>');
        expect(res.body).toContain('&lt;b&gt;不是标签&lt;/b&gt;'); // 转义了，不会被当标签执行
        expect(res.body).toContain('docs/plans/x.md');
    });

    it('白名单外的扩展名一律 403（源码 / 密钥不许发出去）', async () => {
        const res = fakeRes();
        const handled = await handler()(REPO_FILE_PREFIX + 'src/secret.ts', res);
        expect(handled).toBe(true);
        expect(res.status).toBe(403);
        expect(res.body).toContain('这种文件不发');
    });

    it('目录穿越 403', async () => {
        const res = fakeRes();
        const handled = await handler()(REPO_FILE_PREFIX + '../../etc/passwd', res);
        expect(handled).toBe(true);
        expect(res.status).toBe(403);
    });

    it('不是 /repo/ 前缀 → 不接管（交回 SPA 回退）', async () => {
        const res = fakeRes();
        expect(await handler()('/room/task-1', res)).toBe(false);
    });

    it('文件不存在 → **404 并接管**（绝不落进 SPA 回退：那会导航到聊天首页）', async () => {
        const res = fakeRes();
        const handled = await handler()(REPO_FILE_PREFIX + 'docs/plans/nope.md', res);
        expect(handled).toBe(true);
        expect(res.status).toBe(404);
        expect(res.body).toContain('仓库里没有这个文件');
        expect(res.body).toContain('worktree');
    });
});
