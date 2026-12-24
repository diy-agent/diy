// @vitest-environment happy-dom
// pageEvalControls.test.tsx —— 全局页面助手 page.eval 开关（标题栏菜单项 / 头像悬浮辅助图标）与头像分层色。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { _resetAssistantEvalForTest, useAssistantEval } from '../src/workbench/assistantEval';
import { FloatingAssistant } from '../src/workbench/FloatingAssistant';
import { EvalAvatarAux, PageEvalSwitch } from '../src/workbench/PageEvalControls';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    localStorage.clear();
    _resetAssistantEvalForTest();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

describe('page.eval 开关跨标签页同步', () => {
    function Probe(): React.JSX.Element {
        return <span data-testid="eval-state">{String(useAssistantEval())}</span>;
    }

    it('别的 tab 改 localStorage（storage 事件）→ 本页开关态立刻跟上；无关 key 不动', async () => {
        await act(async () => {
            root.render(<Probe />);
        });
        expect(container.querySelector('[data-testid="eval-state"]')?.textContent).toBe('false');

        await act(async () => {
            localStorage.setItem('diy2:page-assistant.eval', '1');
            window.dispatchEvent(
                new StorageEvent('storage', { key: 'diy2:page-assistant.eval', newValue: '1' }),
            );
        });
        expect(container.querySelector('[data-testid="eval-state"]')?.textContent).toBe('true');

        await act(async () => {
            window.dispatchEvent(new StorageEvent('storage', { key: 'unrelated-key', newValue: 'x' }));
        });
        expect(container.querySelector('[data-testid="eval-state"]')?.textContent).toBe('true');

        await act(async () => {
            localStorage.setItem('diy2:page-assistant.eval', '0');
            window.dispatchEvent(
                new StorageEvent('storage', { key: 'diy2:page-assistant.eval', newValue: '0' }),
            );
        });
        expect(container.querySelector('[data-testid="eval-state"]')?.textContent).toBe('false');
    });
});

describe('page.eval 开关入口', () => {
    it('标题栏菜单项：默认关；点一下开（高对比 primary 层 + 持久化），再点关', async () => {
        await act(async () => {
            root.render(<PageEvalSwitch />);
        });
        const button = container.querySelector<HTMLButtonElement>('[data-agent-id="page-assistant.eval"]');
        expect(button).not.toBeNull();
        expect(button?.getAttribute('aria-pressed')).toBe('false');
        expect(localStorage.getItem('diy2:page-assistant.eval')).toBeNull();

        await act(async () => {
            button?.click();
        });
        expect(button?.getAttribute('aria-pressed')).toBe('true');
        expect(button?.className).toContain('bg-primary');
        expect(button?.className).toContain('text-primary-foreground');
        expect(localStorage.getItem('diy2:page-assistant.eval')).toBe('1');

        await act(async () => {
            button?.click();
        });
        expect(button?.getAttribute('aria-pressed')).toBe('false');
        expect(localStorage.getItem('diy2:page-assistant.eval')).toBe('0');
    });

    it('头像悬浮辅助图标：点击直接切开关；开启时高对比外观', async () => {
        await act(async () => {
            root.render(<EvalAvatarAux />);
        });
        const aux = container.querySelector<HTMLButtonElement>('[data-agent-id="page-assistant.eval.avatar"]');
        expect(aux).not.toBeNull();
        expect(aux?.getAttribute('aria-pressed')).toBe('false');

        await act(async () => {
            aux?.click();
        });
        expect(aux?.getAttribute('aria-pressed')).toBe('true');
        expect(aux?.className).toContain('opacity-100');
        expect(aux?.className).toContain('bg-card');
        expect(aux?.className).toContain('text-primary');
        expect(localStorage.getItem('diy2:page-assistant.eval')).toBe('1');
    });

    it('收成头像球：collapsedAux 渲染在头像上；头像用 card/ring 外壳 + primary/primary-foreground 内盘', async () => {
        await act(async () => {
            root.render(
                <FloatingAssistant
                    title="页面助手"
                    storageKey="test:pos"
                    defaultOpen={false}
                    collapsedAux={<EvalAvatarAux />}
                >
                    <div>助手内容</div>
                </FloatingAssistant>,
            );
        });
        const toggle = container.querySelector<HTMLButtonElement>('[data-agent-id="page-assistant.toggle"]');
        expect(toggle).not.toBeNull();
        expect(toggle?.className).toContain('bg-card');
        expect(toggle?.className).toContain('border-ring/60');
        const disc = toggle?.querySelector('span');
        expect(disc?.className).toContain('bg-primary');
        expect(disc?.className).toContain('text-primary-foreground');
        expect(container.querySelector('[data-agent-id="page-assistant.eval.avatar"]')).not.toBeNull();
    });
});
