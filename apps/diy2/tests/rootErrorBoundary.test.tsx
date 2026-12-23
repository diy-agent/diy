// @vitest-environment happy-dom
// rootErrorBoundary.test.tsx —— 根错误边界：渲染 / 提交期错误不再把整页卸成空（黑屏）。
//
// 2026-12-23 用户的黑屏 tab：React 提交阶段 insertBefore 抛 NotFoundError，没有错误边界 →
// React 把整棵树卸掉 → #root 空了（dark 主题下就是黑）。这里钉：边界接住并给出可读的恢复界面。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RootErrorBoundary, errorTextOf } from '../src/root-error-boundary';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function Bomb(): React.JSX.Element {
    throw new Error('boom-123');
}

describe('RootErrorBoundary', () => {
    let container: HTMLDivElement;
    let root: Root;
    let errorSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(() => {
        act(() => root.unmount());
        container.remove();
        errorSpy.mockRestore();
    });

    it('子树抛错 → 显示界面出错的恢复卡（错误文案 + 重新加载按钮），不是空白', async () => {
        await act(async () => {
            root.render(
                <RootErrorBoundary>
                    <Bomb />
                </RootErrorBoundary>,
            );
        });
        expect(container.textContent).toContain('界面出错了');
        expect(container.textContent).toContain('boom-123');
        expect(container.querySelector('button')?.textContent).toContain('重新加载');
        expect(errorTextOf(new Error('x'))).toBe('Error: x');
    });

    it('正常子树原样渲染', async () => {
        await act(async () => {
            root.render(
                <RootErrorBoundary>
                    <div>正常内容</div>
                </RootErrorBoundary>,
            );
        });
        expect(container.textContent).toBe('正常内容');
    });
});
