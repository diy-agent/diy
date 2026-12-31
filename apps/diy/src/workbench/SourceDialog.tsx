// SourceDialog.tsx —— 「显示源码」的全局弹窗（YAML 原始数据视图）。
//
// 为什么挂成全局而不是各视图自己管：入口都在菜单里（Work 卡 ⋮ / 区域 ⋯），
// 点菜单项后菜单内容会卸载 —— 弹窗跟着卸载就闪没了。这里用模块级 store +
// 全局 host（App 里只挂一份）：任何地方 openSource({ title, load }) 都能开。
import * as React from 'react';
import { CodePane, Modal, toYamlDisplay } from '@diy-agent/entity-chat';

export interface SourceRequest {
    title: string;
    /** 取原始数据（对象 / 数组）；弹窗里转成 YAML 展示 */
    load: () => Promise<unknown> | unknown;
}

let current: SourceRequest | null = null;
const listeners = new Set<() => void>();
function emit(): void {
    for (const listener of [...listeners]) listener();
}

/** 打开源码弹窗（全局一份；后开的顶掉前一个） */
export function openSource(request: SourceRequest): void {
    current = request;
    emit();
}

function closeSource(): void {
    current = null;
    emit();
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

/** 全局源码弹窗宿主（App 挂一份） */
export function SourceDialogHost(): React.JSX.Element | null {
    const request = React.useSyncExternalStore(
        subscribe,
        () => current,
        () => current,
    );
    const [text, setText] = React.useState<string | null>(null);
    const [error, setError] = React.useState<string | null>(null);
    React.useEffect(() => {
        if (request === null) {
            setText(null);
            setError(null);
            return;
        }
        let alive = true;
        setText(null);
        setError(null);
        void Promise.resolve()
            .then(() => request.load())
            .then((value) => {
                if (alive) setText(toYamlDisplay(value));
            })
            .catch((cause: unknown) => {
                if (alive) setError(cause instanceof Error ? cause.message : String(cause));
            });
        return () => {
            alive = false;
        };
    }, [request]);
    if (request === null) return null;
    return (
        <Modal title={request.title} size="wide" onClose={closeSource}>
            {error !== null ? (
                <div className="whitespace-pre-wrap break-words text-xs text-destructive">{error}</div>
            ) : text === null ? (
                <div className="text-xs text-muted-foreground">读取中…</div>
            ) : (
                <div className="min-w-0 overflow-hidden rounded-md border border-border" data-source-yaml>
                    <CodePane text={text} empty="（没有数据）" height="max-h-96" yaml />
                </div>
            )}
        </Modal>
    );
}
