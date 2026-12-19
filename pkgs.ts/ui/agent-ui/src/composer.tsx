// composer.tsx —— 通用输入区（无皮肤）：多行输入 + 回车/IME + 发送/停止 + 禁用态 + extras 插槽。
//
// 行为抽在 `useComposer` 里（皮肤 `@diy-agent/agent-ui-shadcn` 的 `AgentComposerShadcn` 复用同一个
// hook，只换外观）：Enter 发送 / Shift+Enter 换行 / IME 组合态回车不提交 / 空白不可发 /
// running 时显示停止 / disabled 时全禁用 / extras 渲染在输入框下方（模型 chip 等）。

import { useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

/** Enter 提交判定：Enter 且没按 Shift，且不在 IME 组合态（中文选词回车不提交） */
export function isSubmitKey(input: { key: string; shiftKey?: boolean; isComposing?: boolean }): boolean {
    return input.key === 'Enter' && input.shiftKey !== true && input.isComposing !== true;
}

export interface ComposerOptions {
    onSend(text: string): unknown;
    running?: boolean;
    disabled?: boolean;
    /** 空正文也能提交（配了待发附件时） */
    allowEmptySubmit?: boolean;
}

export interface ComposerState {
    draft: string;
    setDraft(value: string): void;
    canSubmit: boolean;
    submit(): void;
    onCompositionStart(): void;
    onCompositionEnd(): void;
    onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void;
}

export function useComposer(options: ComposerOptions): ComposerState {
    const [draft, setDraft] = useState('');
    const composing = useRef(false);
    const canSubmit =
        options.disabled !== true &&
        options.running !== true &&
        (draft.trim() !== '' || options.allowEmptySubmit === true);
    const submit = (): void => {
        if (!canSubmit) return;
        const text = draft;
        setDraft('');
        void options.onSend(text);
    };
    return {
        draft,
        setDraft,
        canSubmit,
        submit,
        onCompositionStart: () => {
            composing.current = true;
        },
        onCompositionEnd: () => {
            composing.current = false;
        },
        onKeyDown: (event) => {
            const composingNow = composing.current || event.nativeEvent.isComposing === true;
            if (!isSubmitKey({ key: event.key, shiftKey: event.shiftKey, isComposing: composingNow })) return;
            event.preventDefault();
            submit();
        },
    };
}

export interface AgentComposerProps {
    onSend(text: string): unknown;
    onStop?(): unknown;
    running?: boolean;
    disabled?: boolean;
    placeholder?: string;
    /** 输入框下方的额外内容：模型 chip、上下文信息… */
    extras?: ReactNode;
    className?: string;
    rows?: number;
}

/** 无皮肤输入区（多行 textarea） */
export function AgentComposer(props: AgentComposerProps): ReactNode {
    const composer = useComposer({ onSend: props.onSend, running: props.running, disabled: props.disabled });
    return (
        <form
            className={props.className ?? 'agent-chat-composer'}
            onSubmit={(event) => {
                event.preventDefault();
                composer.submit();
            }}
        >
            <textarea
                value={composer.draft}
                rows={props.rows ?? 2}
                onChange={(event) => composer.setDraft(event.target.value)}
                onKeyDown={composer.onKeyDown}
                onCompositionStart={composer.onCompositionStart}
                onCompositionEnd={composer.onCompositionEnd}
                placeholder={props.placeholder ?? '说点什么…'}
                aria-label="消息"
                disabled={props.disabled}
            />
            <button type="submit" disabled={composer.canSubmit !== true}>
                发送
            </button>
            {props.running === true && props.onStop !== undefined ? (
                <button type="button" onClick={() => void props.onStop?.()}>
                    停止
                </button>
            ) : null}
            {props.extras !== undefined ? <div className="agent-composer-extras">{props.extras}</div> : null}
        </form>
    );
}
