// @vitest-environment happy-dom
// model-chip-combined.test.tsx —— u66：模型与 effort 合并成一枚 chip。
//   · effort 值不再单独一枚按钮，而是模型 chip 上的小角标（data-effort-badge）；
//   · 推理强度配置挪进模型面板（点开模型 chip → 面板里有「推理强度」档位）。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ModelConfigChip } from '../src/model-chip';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(() => {
    try {
        act(() => root.unmount());
    } catch {
        /* 用例里已卸载过 */
    }
    container.remove();
});

function render(effort: string): void {
    act(() => {
        root.render(
            <ModelConfigChip
                modelValue="acc@openai/gpt-5"
                modelLabel="acc@openai/gpt-5"
                effort={effort}
                efforts={['low', 'high']}
                options={[]}
                onPickModel={() => {}}
                onChangeEffort={() => {}}
            />,
        );
    });
}

describe('u66 模型 + effort 合成一枚 chip', () => {
    it('只有一颗按钮，effort 值以角标出现', () => {
        render('high');
        const buttons = container.querySelectorAll('button');
        expect(buttons).toHaveLength(1);
        expect(container.querySelector('[data-effort-badge]')?.textContent).toBe('high');
        expect(buttons[0]?.getAttribute('title')).toContain('推理强度：high');
    });

    it('u74：effort 缺省时角标显示「缺省」（淡色），不是消失', () => {
        render('');
        const badge = container.querySelector('[data-effort-badge]');
        expect(badge?.textContent).toBe('缺省');
        expect(badge?.getAttribute('data-effort-default')).toBe('true');
        expect(badge?.className).toContain('bg-muted');
    });

    it('u74：模型名过长时前 8 后 8 字符、中间省略', () => {
        act(() => {
            root.render(
                <ModelConfigChip
                    modelValue="main@tencent-tokenhub/deepseek-v4.1-flash-economy"
                    modelLabel="main@tencent-tokenhub/deepseek-v4.1-flash-economy"
                    effort="high"
                    efforts={['low', 'high']}
                    options={[]}
                    onPickModel={() => {}}
                    onChangeEffort={() => {}}
                />,
            );
        });
        const text = container.querySelector('button span')?.textContent ?? '';
        expect(text).toBe('main@ten…-economy');
        expect(text.length).toBe(17);
    });

    it('点开模型 chip，推理强度配置在面板里', async () => {
        render('high');
        const button = container.querySelector<HTMLButtonElement>('button');
        await act(async () => {
            button?.click();
        });
        expect(document.body.textContent).toContain('推理强度');
        expect(document.body.querySelector('[data-effort-config]')).not.toBeNull();
    });
});
