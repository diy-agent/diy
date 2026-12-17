// artifactLink.test.tsx —— 产物地址在浏览器里点不点得开（2026-11-29 用户：「产物链接无法点击」）
//
// 钉三件事：
//   1. 仓库相对路径（`docs/plans/x.md`）→ `/repo/docs/plans/x.md`（服务端有这条路由）
//   2. `file://` → **不给链接**（从 http 页面打不开），渲染成文字 + 「本机文件」
//   3. 两处渲染共用一份判断（ArtifactRow），不再各写一套
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import type { RequirementArtifact } from '@diy-agent/chat-transport-rpc';

import { artifactHref } from '../src/artifactLink';
import { ArtifactRow } from '../src/components/ArtifactRow';

function artifact(extra: Partial<RequirementArtifact> = {}): RequirementArtifact {
    return {
        id: 'art-1',
        entityId: 'task-1',
        requirementId: '',
        kind: 'doc',
        url: 'docs/plans/2026-11-28-x.md',
        label: '2026-11-28-x.md',
        status: 'live',
        createdAt: 1,
        checkedAt: null,
        ...extra,
    };
}

describe('artifactHref', () => {
    it('仓库相对路径补 /repo/ 前缀', () => {
        expect(artifactHref('docs/plans/x.md')).toBe('/repo/docs/plans/x.md');
        expect(artifactHref('./docs/plans/x.html')).toBe('/repo/docs/plans/x.html');
    });

    it('http(s) 与站内绝对路径原样', () => {
        expect(artifactHref('http://127.0.0.1:5192/chat/x')).toBe('http://127.0.0.1:5192/chat/x');
        expect(artifactHref('/chat/x')).toBe('/chat/x');
    });

    it('file:// 点不开 —— 返回 null 而不是假装链接', () => {
        expect(artifactHref('file:///Users/ccc/git/diy/diy/docs/plans/x.md')).toBeNull();
        expect(artifactHref('')).toBeNull();
    });
});

describe('ArtifactRow', () => {
    it('文档类渲染成 /repo/ 链接', () => {
        const html = renderToStaticMarkup(<ArtifactRow artifact={artifact()} />);
        expect(html).toContain('href="/repo/docs/plans/2026-11-28-x.md"');
        expect(html).toContain('文档');
    });

    it('本机文件不渲染 <a>，标「本机文件」', () => {
        const html = renderToStaticMarkup(
            <ArtifactRow artifact={artifact({ url: 'file:///private/tmp/demo.html', label: 'demo.html' })} />,
        );
        expect(html).not.toContain('<a ');
        expect(html).toContain('本机文件');
    });

    it('已失效划掉但仍是可点链接（历史能查）', () => {
        const html = renderToStaticMarkup(<ArtifactRow artifact={artifact({ status: 'gone' })} />);
        expect(html).toContain('line-through');
        expect(html).toContain('已失效');
        expect(html).toContain('href="/repo/docs/plans/2026-11-28-x.md"');
    });
});
