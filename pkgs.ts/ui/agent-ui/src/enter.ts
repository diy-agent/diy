// enter.ts —— 输入框键盘提交的公共判定（headless）：Enter 提交 / Esc 取消 / IME 组合态不提交。
//
// 为什么单抽一份：只判 `event.key === 'Enter'` 会让中文输入法选词那一下回车误触发提交
// （用户实测，PR #1049）；这条守卫在 ChatName / Dialogs / BatchPanel / ModelConfigView
// 各写了一遍（有的还漏了）。统一口径：
//   · IME 组合态（`nativeEvent.isComposing`，或 compositionstart 到 compositionend 之间）先让给输入法；
//   · 单行输入：Enter 提交、Esc 取消（可选）；
//   · 多行输入：Enter 提交、Shift+Enter 换行；`modifierOnly` 时只认 Cmd/Ctrl+Enter 提交。
// 对话输入区另有 `useComposer`（带草稿 / 发送 / 停止），别拿这个 hook 去替它。

import { useRef, type KeyboardEvent } from 'react';

export type EnterSubmitTarget = HTMLInputElement | HTMLTextAreaElement;

export interface EnterSubmitHandlers {
    onKeyDown(event: KeyboardEvent<EnterSubmitTarget>): void;
    onCompositionStart(): void;
    onCompositionEnd(): void;
}

export interface EnterSubmitOptions {
    /** 按 Enter 要提交时调用（已经排除 IME 组合态与换行键） */
    onSubmit(): void;
    /** 按 Esc 时调用；不给则 Esc 照常冒泡给外层（如弹窗自己处理） */
    onCancel?(): void;
    /** 多行输入（textarea）：Shift+Enter 是换行，不提交；缺省 false = 单行，Enter 直接提交 */
    multiline?: boolean;
    /** 多行输入里只认 Cmd/Ctrl+Enter 提交（裸 Enter / Shift+Enter 都是换行） */
    modifierOnly?: boolean;
}

/**
 * 键盘事件是否处于 IME 组合态。
 *
 * React 合成事件把原生事件放在 `nativeEvent` 里；Lexical 之类拿到的原生事件直接看自身。
 */
export function isImeComposing(event: { nativeEvent?: { isComposing?: boolean }; isComposing?: boolean }): boolean {
    return (event.nativeEvent?.isComposing ?? event.isComposing) === true;
}

/** 输入框的 Enter 提交 / Esc 取消 / IME 组合态守护（headless，返回给 onKeyDown / onComposition*） */
export function useEnterSubmit(options: EnterSubmitOptions): EnterSubmitHandlers {
    // 有些环境在 compositionstart 之后 `isComposing` 仍为 false：自己记一份
    const composing = useRef(false);
    return {
        onCompositionStart: () => {
            composing.current = true;
        },
        onCompositionEnd: () => {
            composing.current = false;
        },
        onKeyDown: (event) => {
            if (composing.current || isImeComposing(event)) return;
            if (event.key === 'Escape') {
                if (options.onCancel === undefined) return;
                event.preventDefault();
                options.onCancel();
                return;
            }
            if (event.key !== 'Enter') return;
            const modifier = event.metaKey === true || event.ctrlKey === true;
            if (options.modifierOnly === true) {
                if (!modifier) return;
            } else if (options.multiline === true && event.shiftKey === true) {
                return;
            }
            event.preventDefault();
            options.onSubmit();
        },
    };
}
