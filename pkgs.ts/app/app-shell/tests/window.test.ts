// tests/window.test.ts —— 窗口强引用 + ready-to-show / did-finish-load 兜底 show（纯函数层，假窗口）。

import { describe, expect, it } from 'vitest';

import { retainedWindowCount, retainWindow, showWhenReady, type ShowableWindow } from '../src/window';

function fakeWindow(state: { visible?: boolean; destroyed?: boolean } = {}) {
    const handlers = new Map<string, Array<() => void>>();
    const webHandlers = new Map<string, Array<() => void>>();
    const win = {
        shown: 0,
        visible: state.visible ?? false,
        destroyed: state.destroyed ?? false,
        once(event: string, listener: () => void) {
            const list = handlers.get(event) ?? [];
            list.push(listener);
            handlers.set(event, list);
        },
        isDestroyed: () => win.destroyed,
        isVisible: () => win.visible,
        show() {
            win.shown += 1;
            win.visible = true;
        },
        webContents: {
            once(event: string, listener: () => void) {
                const list = webHandlers.get(event) ?? [];
                list.push(listener);
                webHandlers.set(event, list);
            },
        },
        emit(event: string) {
            for (const fn of handlers.get(event) ?? []) fn();
        },
        emitWeb(event: string) {
            for (const fn of webHandlers.get(event) ?? []) fn();
        },
    };
    return win;
}

describe('retainWindow（窗口强引用直到 closed）', () => {
    it('持有引用、幂等；closed 后释放', () => {
        const before = retainedWindowCount();
        const win = fakeWindow();
        expect(retainWindow(win)).toBe(win);
        retainWindow(win); // 幂等
        expect(retainedWindowCount()).toBe(before + 1);
        win.emit('closed');
        expect(retainedWindowCount()).toBe(before);
    });
});

describe('showWhenReady（ready-to-show 再 show + did-finish-load 兜底）', () => {
    it('ready-to-show 触发 → show 一次；did-finish-load 再来不重复 show', () => {
        const win = fakeWindow() as unknown as ShowableWindow & ReturnType<typeof fakeWindow>;
        showWhenReady(win);
        expect(win.shown).toBe(0);
        win.emit('ready-to-show');
        expect(win.shown).toBe(1);
        win.emitWeb('did-finish-load');
        expect(win.shown).toBe(1);
    });

    it('ready-to-show 不触发 → did-finish-load 兜底 show', () => {
        const win = fakeWindow() as unknown as ShowableWindow & ReturnType<typeof fakeWindow>;
        showWhenReady(win);
        expect(win.shown).toBe(0);
        win.emitWeb('did-finish-load');
        expect(win.shown).toBe(1);
        win.emit('ready-to-show');
        expect(win.shown).toBe(1);
    });

    it('已销毁 / 已显示 → 不 show', () => {
        const destroyed = fakeWindow({ destroyed: true }) as unknown as ShowableWindow & ReturnType<typeof fakeWindow>;
        showWhenReady(destroyed);
        destroyed.emit('ready-to-show');
        destroyed.emitWeb('did-finish-load');
        expect(destroyed.shown).toBe(0);

        const visible = fakeWindow({ visible: true }) as unknown as ShowableWindow & ReturnType<typeof fakeWindow>;
        showWhenReady(visible);
        visible.emit('ready-to-show');
        visible.emitWeb('did-finish-load');
        expect(visible.shown).toBe(0);
    });
});
