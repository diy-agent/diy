// requirementRefChip.test.tsx —— markdown 里的需求引用 `[标题](requirement:ID)`（2026-12-01 方案 B）
//
// 钉两件事：
//   1. `requirement:` 的链接**不再是 <a>**，而是渲染成 chip（悬停卡片；2026-12-12 起**不导航**）
//   2. 普通链接不受影响（还是 <a target="_blank">）
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

const chat = { id: 'task-1', type: 'task', name: '任务' };

vi.mock('../src/store', async () => {
    const actual = await vi.importActual<Record<string, unknown>>('../src/store');
    return {
        ...actual,
        useSelectedChat: () => chat,
        diy2: {
            requirements: { get: () => Promise.resolve({ need: { title: 'x', number: 1, status: 'open', accept: '' } }) },
        },
    };
});

const { Markdown } = await import('../src/components/Markdown');

describe('markdown 里的需求引用', () => {
    it('`[标题](requirement:ID)` 渲染成 chip，而不是外链', () => {
        const html = renderToStaticMarkup(<Markdown text="看 [删得比改得快](requirement:chaos-cases-drop) 这条" />);
        expect(html).toContain('删得比改得快');
        expect(html).not.toContain('href="requirement:');
    });

    it('chip 不是按钮：点击不再开 tab（「始终保持一个聊天页面 view」）', () => {
        const html = renderToStaticMarkup(<Markdown text="看 [删得比改得快](requirement:chaos-cases-drop) 这条" />);
        expect(html).not.toContain('<button');
        // 悬停卡片仍要靠聚焦叫出来，所以它是个可聚焦的标签
        expect(html).toContain('tabindex="0"');
    });

    it('普通链接仍是外链（不改既有行为）', () => {
        const html = renderToStaticMarkup(<Markdown text="[文档](https://example.com/x)" />);
        expect(html).toContain('href="https://example.com/x"');
        expect(html).toContain('target="_blank"');
    });
});
