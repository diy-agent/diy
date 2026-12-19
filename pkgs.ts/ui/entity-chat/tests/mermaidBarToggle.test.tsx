// @vitest-environment happy-dom
// mermaidBarToggle.test.tsx —— mermaid 块顶部 bar 的「图形 / 源码」切换。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MermaidBlock } from '@diy-agent/a2ui';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
        root.render(<MermaidBlock code={'flowchart LR\n  A --> B'} fallback={<pre data-fallback="1">FALLBACK</pre>} />);
    });
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

describe('MermaidBlock 顶部 bar', () => {
    it('默认图形视图；点「源码」看原文，再点「图形」切回', async () => {
        const toggle = (): HTMLButtonElement => {
            const el = container.querySelector<HTMLButtonElement>('[data-slot="mermaid-view-toggle"]');
            if (el === null) throw new Error('missing toggle');
            return el;
        };
        expect(toggle().textContent).toContain('源码');
        expect(container.querySelector('[data-slot="mermaid-source"]')).toBeNull();

        await act(async () => toggle().click());
        const source = container.querySelector('[data-slot="mermaid-source"]');
        expect(source?.textContent).toContain('flowchart LR');
        expect(source?.textContent).toContain('A --> B');
        expect(toggle().textContent).toContain('图形');

        await act(async () => toggle().click());
        expect(container.querySelector('[data-slot="mermaid-source"]')).toBeNull();
        expect(toggle().textContent).toContain('源码');
    });
});
