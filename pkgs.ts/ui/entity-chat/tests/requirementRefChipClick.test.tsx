/** @vitest-environment happy-dom */
// requirementRefChipClick.test.tsx —— u99：需求 chip 点击要聚焦左栏账本条目（发定位事件）。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LOCATE_REQUIREMENT_EVENT } from '../src/requirementLocate';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const chat = { id: 'task-1', type: 'task', name: '任务' };
const diy2Mock = {
    requirements: {
        get: () =>
            Promise.resolve({ need: { requirement: '需求正文', number: 89, status: 'open' } }),
    },
    batches: { list: () => Promise.resolve({ batches: [] }) },
};

vi.mock('../src/store', async () => {
    const actual = await vi.importActual<Record<string, unknown>>('../src/store');
    return {
        ...actual,
        useSelectedChat: () => chat,
        diy2: diy2Mock,
    };
});

const { RequirementRefChip } = await import('../src/components/RequirementRefChip');

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

describe('RequirementRefChip（u99）', () => {
    it('点击 chip 发出定位需求事件（聚焦左栏账本并高亮）', async () => {
        act(() => {
            root.render(<RequirementRefChip requirementId="u89" label="#B31-#R89" />);
        });
        const chip = container.querySelector<HTMLElement>('[role="button"]');
        expect(chip).not.toBeNull();
        const seen: string[] = [];
        const listener = (event: Event): void => {
            seen.push((event as CustomEvent<string>).detail);
        };
        window.addEventListener(LOCATE_REQUIREMENT_EVENT, listener);
        act(() => {
            chip?.click();
        });
        window.removeEventListener(LOCATE_REQUIREMENT_EVENT, listener);
        expect(seen).toEqual(['u89']);
    });
});
