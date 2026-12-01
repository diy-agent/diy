// unitRefChip.test.tsx —— markdown 里的需求引用 `[标题](unit:ID)`（2026-12-01 方案 B）
//
// 钉三件事：
//   1. `unit:` 的链接**不再是 <a>**，而是渲染成 chip（点开走宿主注册的 opener）
//   2. 普通链接不受影响（还是 <a target="_blank">）
//   3. 没注册 opener 时点了也不炸（退化成「不导航」）
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

const room = { id: 'task-1', type: 'task', name: '任务', data: {} };

vi.mock('../src/store', async () => {
    const actual = await vi.importActual<Record<string, unknown>>('../src/store');
    return {
        ...actual,
        useSelectedRoom: () => room,
        diy2: {
            units: { get: () => Promise.resolve({ need: { title: 'x', number: 1, status: 'open', accept: '' } }) },
        },
    };
});

const { Markdown } = await import('../src/components/Markdown');
const { openUnitRef, setUnitRefOpener } = await import('../src/unitRefNav');

describe('markdown 里的需求引用', () => {
    it('`[标题](unit:ID)` 渲染成 chip，而不是外链', () => {
        const html = renderToStaticMarkup(<Markdown text="看 [删得比改得快](unit:chaos-cases-drop) 这条" />);
        expect(html).toContain('删得比改得快');
        expect(html).not.toContain('href="unit:');
        // chip 是个 <button>（可悬停看卡片、可点导航）
        expect(html).toContain('<button');
    });

    it('普通链接仍是外链（不改既有行为）', () => {
        const html = renderToStaticMarkup(<Markdown text="[文档](https://example.com/x)" />);
        expect(html).toContain('href="https://example.com/x"');
        expect(html).toContain('target="_blank"');
    });
});

describe('opener 注册', () => {
    it('注册后点引用把 id 交回去；注销后不炸', () => {
        const seen: string[] = [];
        setUnitRefOpener((id) => seen.push(id));
        openUnitRef('chaos-cases-drop');
        expect(seen).toEqual(['chaos-cases-drop']);

        setUnitRefOpener(undefined);
        expect(() => openUnitRef('other')).not.toThrow();
    });
});
