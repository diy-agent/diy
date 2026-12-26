// @vitest-environment happy-dom
// rootErrorBoundary.test.tsx —— 根错误边界：渲染 / 提交期错误不再把整页卸成空（黑屏）。
//
// 2026-12-23 用户的黑屏 tab：React 提交阶段 insertBefore 抛 NotFoundError，没有错误边界 →
// React 把整棵树卸掉 → #root 空了（dark 主题下就是黑）。这里钉：边界接住并给出可读的恢复界面。
//
// 2026-12-23 又钉一条（用户：「第三方的我们又控制不了，不要影响当前 app」）：
// 那种「第三方扩展动了 DOM → removeChild / insertBefore NotFoundError」**只记日志、不弹卡**，
// 页面照常渲染。
// 2026-12-26 用户再确认：**所有**边界错误都只记日志/提示，不要整页错误卡阻断工作
// （之前只对 DOM 不一致类这么处理，非 DOM 的 TypeError 会直接弹卡）。现在一律：上报 + 重挂子树，
// 只有同一时间窗内炸够 IGNORE_LIMIT 次（恶性循环）才退到兜底错误卡。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    IGNORE_LIMIT,
    RootErrorBoundary,
    errorTextOf,
    isDomMismatchError,
    shouldIgnoreError,
} from '../src/root-error-boundary';
import { configureDomIncidentTelemetry, resetDomIncidentsForTest, type DomIncidentTelemetry } from '../src/lib/dom-incidents';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function Bomb(): React.JSX.Element {
    throw new Error('boom-123');
}

/** 一次性 DOM 不一致错误（第三方改了 React 管的节点时 react-dom 抛的那句） */
function domMismatchError(): Error {
    return new Error(
        "Failed to execute 'removeChild' on 'Node': The node to be removed is not a child of this node.",
    );
}

/** 只炸一次的组件：第一次渲染抛 DOM 不一致错误，之后就正常渲染 */
function Flaky(): React.JSX.Element {
    if (flakyLeft > 0) {
        flakyLeft -= 1;
        throw domMismatchError();
    }
    return <div>恢复了</div>;
}
let flakyLeft = 0;

/** 只炸一次的非 DOM 错误（普通 TypeError，不是 DOM 不一致） */
function FlakyTypeError(): React.JSX.Element {
    if (flakyLeft > 0) {
        flakyLeft -= 1;
        throw new TypeError("Cannot read properties of undefined (reading 'length')");
    }
    return <div>恢复了</div>;
}

/** 持续炸同一个非 DOM 错误 */
function TypeErrorBomb(): React.JSX.Element {
    throw new TypeError("Cannot read properties of undefined (reading 'length')");
}

describe('RootErrorBoundary', () => {
    let container: HTMLDivElement;
    let root: Root;
    let errorSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        resetDomIncidentsForTest();
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(() => {
        act(() => root.unmount());
        container.remove();
        errorSpy.mockRestore();
    });

    it(
        '持续抛错（恶性循环）：自动重试炸够次数后才显兜底错误卡（不是首次就阻断）',
        async () => {
            await act(async () => {
                root.render(
                    <RootErrorBoundary>
                        <Bomb />
                    </RootErrorBoundary>,
                );
            });
            // 首次只是非阻断的「正在自动恢复」提示（不占屏）
            expect(container.querySelector('[data-root-error-boundary]')).toBeNull();
            expect(container.querySelector('[data-root-error-boundary-retry]')).not.toBeNull();
            // 推进时间：自动重试 IGNORE_LIMIT 次后进入兜底错误卡
            for (let i = 0; i < 200 && container.querySelector('[data-root-error-boundary]') === null; i += 1) {
                await act(async () => {
                    await new Promise((resolve) => setTimeout(resolve, 20));
                });
            }
            expect(container.textContent).toContain('界面出错了');
            expect(container.textContent).toContain('boom-123');
            expect(container.textContent).toContain('重新加载');
        },
        15_000,
    );

    it('DOM 不一致错误：只记日志，不弹卡，子树照常渲染', async () => {
        flakyLeft = 1;
        await act(async () => {
            root.render(
                <RootErrorBoundary>
                    <Flaky />
                </RootErrorBoundary>,
            );
        });
        expect(container.querySelector('[data-root-error-boundary]')).toBeNull();
        expect(container.textContent).toContain('恢复了');
        // 日志照记（console.error 里能看到）
        expect(errorSpy).toHaveBeenCalled();
        flakyLeft = 0;
    });

    it('非 DOM 的一次性 TypeError：同样不弹卡，重挂子树恢复', async () => {
        flakyLeft = 1;
        await act(async () => {
            root.render(
                <RootErrorBoundary>
                    <FlakyTypeError />
                </RootErrorBoundary>,
            );
        });
        expect(container.querySelector('[data-root-error-boundary]')).toBeNull();
        expect(container.textContent).toContain('恢复了');
        expect(errorSpy).toHaveBeenCalled();
        flakyLeft = 0;
    });

    it('非 DOM 错误也要上报遥测（attribution=app_error），不只 console.error', async () => {
        const payloads: DomIncidentTelemetry[] = [];
        configureDomIncidentTelemetry((payload) => payloads.push(payload));
        await act(async () => {
            root.render(
                <RootErrorBoundary>
                    <TypeErrorBomb />
                </RootErrorBoundary>,
            );
        });
        expect(payloads.length).toBeGreaterThan(0);
        expect(payloads[0]?.attribution).toBe('app_error');
        expect(payloads[0]?.message).toContain("reading 'length'");
    });

    it('判据：哪些算 DOM 不一致、什么时候才认输显卡', () => {
        expect(isDomMismatchError(domMismatchError())).toBe(true);
        expect(
            isDomMismatchError(
                new Error(
                    "Failed to execute 'insertBefore' on 'Node': The node before which the new node is to be inserted is not a child of this node.",
                ),
            ),
        ).toBe(true);
        expect(isDomMismatchError(new Error('boom-123'))).toBe(false);

        const now = 100_000;
        const recent = Array.from({ length: IGNORE_LIMIT }, (_, index) => now - index * 10);
        // 时间窗内还没炸够 → 无视（只记日志）
        expect(shouldIgnoreError(recent.slice(0, IGNORE_LIMIT - 1), now)).toBe(true);
        // 炸够了 → 认输（显兜底错误卡）
        expect(shouldIgnoreError(recent, now)).toBe(false);
        // 窗外的不算：很久以前的炸够次数不影响现在
        expect(shouldIgnoreError(recent.map(() => 0), now)).toBe(true);
        // 空 hits → 无视
        expect(shouldIgnoreError([], now)).toBe(true);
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
        expect(errorTextOf(new Error('x'))).toBe('Error: x');
    });
});
