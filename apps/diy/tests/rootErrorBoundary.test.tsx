// @vitest-environment happy-dom
// rootErrorBoundary.test.tsx —— 根错误边界：渲染 / 提交期错误不再把整页卸成空（黑屏），也绝不整页阻塞。
//
// 2026-12-23 用户的黑屏 tab：React 提交阶段 insertBefore 抛 NotFoundError，没有错误边界 →
// React 把整棵树卸掉 → #root 空了（dark 主题下就是黑）。根因是第三方 Chrome 扩展搬动页面文本节点。
// 2026-12-26 用户再确认：**所有**边界错误都只记日志 / 非阻断提示，不要整页错误卡阻断工作。
// 2026-12-27 用户第三次报：仍在出错后全屏卡挡住界面（持续 DOM 不一致 + 50ms 自动重试很快凑满
// 次数阈值 → 兜底整页卡）。这里钉死最终契约：
//   · 任何情况下都不出全屏遮罩（没有 fixed inset:0 的整页卡）；只出角落非阻断提示；
//   · 非阻断提示带「重试」「重新加载」按钮；
//   · 自动重试永不放弃，按连续失败次数指数退避（区分错误签名：换错误 / 间隔久了重新计数）。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    MAX_RETRY_DELAY_MS,
    RETRY_DELAY_MS,
    RootErrorBoundary,
    errorTextOf,
    isDomMismatchError,
    retryDelayFor,
} from '../src/root-error-boundary';
import { configureDomIncidentTelemetry, resetDomIncidentsForTest, type DomIncidentTelemetry } from '../src/lib/dom-incidents';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/** 一次性 DOM 不一致错误（第三方改了 React 管的节点时 react-dom 抛的那句） */
function domMismatchError(): Error {
    return new Error(
        "Failed to execute 'removeChild' on 'Node': The node to be removed is not a child of this node.",
    );
}

let shouldFail = true;
/** 开关控制的炸弹：错误消失后点「重试」应当立刻恢复 */
function Gate(): React.JSX.Element {
    if (shouldFail) throw domMismatchError();
    return <div>恢复了</div>;
}

/** 持续炸 DOM 不一致错误（模拟第三方扩展持续改写 DOM） */
function DomMismatchBomb(): React.JSX.Element {
    throw domMismatchError();
}

/** 持续炸同一个非 DOM 错误 */
function TypeErrorBomb(): React.JSX.Element {
    throw new TypeError("Cannot read properties of undefined (reading 'length')");
}

let flakyLeft = 0;
/** 只炸 flakyLeft 次 DOM 不一致错误，之后正常渲染 */
function Flaky(): React.JSX.Element {
    if (flakyLeft > 0) {
        flakyLeft -= 1;
        throw domMismatchError();
    }
    return <div>恢复了</div>;
}

/** 只炸一次的非 DOM 错误（普通 TypeError，不是 DOM 不一致） */
function FlakyTypeError(): React.JSX.Element {
    if (flakyLeft > 0) {
        flakyLeft -= 1;
        throw new TypeError("Cannot read properties of undefined (reading 'length')");
    }
    return <div>恢复了</div>;
}

/** 找容器里有没有「铺满整个视口的 fixed 遮罩」（全屏阻塞卡的判据） */
function fullscreenBlockers(container: HTMLElement): Element[] {
    return Array.from(container.querySelectorAll('*')).filter((el) => {
        const style = (el as HTMLElement).style;
        if (style.position !== 'fixed') return false;
        return style.inset === '0' || (style.top === '0' && style.right === '0' && style.bottom === '0' && style.left === '0');
    });
}

/** 推进 fake 时钟并让 React 处理 setState */
async function advance(ms: number): Promise<void> {
    await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
    });
}

describe('RootErrorBoundary', () => {
    let container: HTMLDivElement;
    let root: Root;
    let errorSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        vi.useFakeTimers();
        errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        resetDomIncidentsForTest();
        flakyLeft = 0;
        shouldFail = true;
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(() => {
        act(() => root.unmount());
        container.remove();
        errorSpy.mockRestore();
        vi.useRealTimers();
    });

    it('持续抛 DOM 不一致（removeChild）：无论重试多久都不出全屏卡，界面不被整页挡住', async () => {
        await act(async () => {
            root.render(
                <RootErrorBoundary>
                    <DomMismatchBomb />
                </RootErrorBoundary>,
            );
        });
        // 角落非阻断提示（带重试 / 重新加载）
        expect(container.querySelector('[data-root-error-boundary-notice]')).not.toBeNull();
        expect(container.textContent).toContain('重试');
        expect(container.textContent).toContain('重新加载');
        // 没有任何全屏遮罩 / 兜底错误卡
        expect(container.querySelector('[data-root-error-boundary]')).toBeNull();
        expect(fullscreenBlockers(container)).toEqual([]);
        // 连续重试好几轮（每轮至少 5s 退避上限），仍然不是全屏卡
        for (let i = 0; i < 10; i += 1) {
            await advance(MAX_RETRY_DELAY_MS);
            expect(container.querySelector('[data-root-error-boundary-notice]')).not.toBeNull();
            expect(container.querySelector('[data-root-error-boundary]')).toBeNull();
            expect(fullscreenBlockers(container)).toEqual([]);
        }
        expect(errorSpy).toHaveBeenCalled();
    });

    it('持续抛错也不放弃自动重试：错误消失后子树自己恢复', async () => {
        flakyLeft = 6;
        await act(async () => {
            root.render(
                <RootErrorBoundary>
                    <Flaky />
                </RootErrorBoundary>,
            );
        });
        expect(container.textContent).not.toContain('恢复了');
        for (let i = 0; i < 20 && !container.textContent?.includes('恢复了'); i += 1) {
            await advance(MAX_RETRY_DELAY_MS);
        }
        expect(container.textContent).toContain('恢复了');
        expect(container.querySelector('[data-root-error-boundary-notice]')).toBeNull();
    });

    it('非阻断提示的「重试」：清掉失败计数、立即重挂子树', async () => {
        shouldFail = true;
        await act(async () => {
            root.render(
                <RootErrorBoundary>
                    <Gate />
                </RootErrorBoundary>,
            );
        });
        expect(container.querySelector('[data-root-error-boundary-notice]')).not.toBeNull();
        const retry = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === '重试');
        expect(retry).toBeDefined();
        shouldFail = false;
        await act(async () => {
            retry?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        });
        expect(container.textContent).toContain('恢复了');
        expect(container.querySelector('[data-root-error-boundary-notice]')).toBeNull();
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
        expect(fullscreenBlockers(container)).toEqual([]);
        expect(errorSpy).toHaveBeenCalled();
        await advance(RETRY_DELAY_MS);
        expect(container.textContent).toContain('恢复了');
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

    it('重试退避：按连续失败次数指数增长、封顶，非法输入退回基础延迟', () => {
        expect(RETRY_DELAY_MS).toBe(50);
        expect(MAX_RETRY_DELAY_MS).toBe(5_000);
        expect(retryDelayFor(1)).toBe(50);
        expect(retryDelayFor(2)).toBe(100);
        expect(retryDelayFor(3)).toBe(200);
        expect(retryDelayFor(4)).toBe(400);
        expect(retryDelayFor(5)).toBe(800);
        expect(retryDelayFor(6)).toBe(1600);
        expect(retryDelayFor(7)).toBe(3200);
        expect(retryDelayFor(8)).toBe(5000);
        expect(retryDelayFor(20)).toBe(5000);
        expect(retryDelayFor(0)).toBe(50);
        expect(retryDelayFor(-3)).toBe(50);
    });

    it('判据：哪些算 DOM 不一致', () => {
        expect(isDomMismatchError(domMismatchError())).toBe(true);
        expect(
            isDomMismatchError(
                new Error(
                    "Failed to execute 'insertBefore' on 'Node': The node before which the new node is to be inserted is not a child of this node.",
                ),
            ),
        ).toBe(true);
        expect(isDomMismatchError(new Error('boom-123'))).toBe(false);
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
