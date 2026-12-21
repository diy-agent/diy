// @vitest-environment happy-dom
// a11y-snapshot.test.ts —— 通用页面可访问性快照（DOM → playwright-cli 风格 aria 树）。

import { describe, expect, it } from 'vitest';

import { snapshotA11yTree } from '@diy-agent/agent-ui';

describe('snapshotA11yTree（playwright-cli 风格 aria 快照）', () => {
    it('role / 可读名 / 状态 + 层级缩进', () => {
        document.body.innerHTML = `
            <main>
                <h1>等待开始</h1>
                <p>库版本 132 / 134 · 本次 2 项待迁移</p>
                <button disabled>开始迁移</button>
                <button aria-label="收起迁移助手"><svg></svg></button>
                <label>搜索 <input type="text" placeholder="问迁移助手…" /></label>
            </main>`;
        const text = snapshotA11yTree(document.body);
        expect(text).toContain('- main:');
        expect(text).toContain('  - heading "等待开始" [level=1]');
        expect(text).toContain('- text: 库版本 132 / 134 · 本次 2 项待迁移');
        expect(text).toContain('- button "开始迁移" [disabled]');
        expect(text).toContain('- button "收起迁移助手"');
        expect(text).toContain('- textbox "搜索"');
    });

    it('隐藏元素（hidden / aria-hidden / display:none / visibility:hidden）与装饰 svg 跳过', () => {
        document.body.innerHTML = `
            <div>
                <p hidden>藏起来的 A</p>
                <p aria-hidden="true">藏起来的 B</p>
                <p style="display:none">藏起来的 C</p>
                <p style="visibility:hidden">藏起来的 D</p>
                <p>看得见的</p>
                <svg><text>图标里的字</text></svg>
            </div>`;
        const text = snapshotA11yTree(document.body);
        expect(text).toContain('- text: 看得见的');
        expect(text).not.toContain('藏起来的');
        expect(text).not.toContain('图标里的字');
    });

    it('checkbox / 链接 / role 显式覆盖与层级上限', () => {
        document.body.innerHTML = `
            <div>
                <input type="checkbox" checked aria-label="自动迁移" />
                <a href="/x">文档</a>
                <div role="status">运行中</div>
                <div><div><div><div><div><span>太深了</span></div></div></div></div></div>
            </div>`;
        const text = snapshotA11yTree(document.body);
        expect(text).toContain('- checkbox "自动迁移" [checked]');
        expect(text).toContain('- link "文档"');
        expect(text).toContain('- status:');
        expect(text).toContain('- text: 运行中');
        const shallow = snapshotA11yTree(document.body, { maxDepth: 2 });
        expect(shallow).not.toContain('太深了');
    });

    it('上限：maxNodes 截断；无 DOM 根返回空串', () => {
        document.body.innerHTML = `<main>${'<button>按钮</button>'.repeat(40)}</main>`;
        const text = snapshotA11yTree(document.body, { maxNodes: 5 });
        expect(text.split('\n').length).toBeLessThanOrEqual(5);
        // 非元素 / 非文档的根（如 DocumentFragment）= 无内容
        expect(snapshotA11yTree({ childNodes: [], nodeType: 11 } as unknown as Node)).toBe('');
    });
});
