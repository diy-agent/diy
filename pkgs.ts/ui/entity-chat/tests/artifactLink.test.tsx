// artifactLink.test.tsx —— 产物地址在浏览器里点不点得开（2026-11-29 用户：「产物链接无法点击」）
//
// 钉两件事：
//   1. 仓库相对路径（`docs/plans/x.md`）→ `/repo/docs/plans/x.md`（服务端有这条路由）
//   2. `file://` → **不给链接**（从 http 页面打不开）
import { describe, expect, it } from 'vitest';

import { artifactHref } from '../src/artifactLink';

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
