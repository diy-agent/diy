// A2uiExpressBlock —— `a2ui-express` 围栏：Express DSL → A2UI 1.0 消息 → A2uiBlock。
//
// 编译放在 useMemo（渲染期同步完成），所以流式输出时：正文还不完整 → 编译报错 →
// 显示错误 + 原代码块；写完整 → 直接变成 UI。和 JSON 版 `a2ui` 围栏同一套渲染。

import * as React from 'react';
import type { FenceAction } from './types';

import { A2uiBlock } from './A2uiBlock';
import { compileA2uiExpress } from './a2uiExpress';

export function A2uiExpressBlock({
    source,
    onAction,
    fallback,
}: {
    source: string;
    onAction?: (action: FenceAction) => void;
    /** 编译失败时一起显示的内容（原代码块） */
    fallback?: React.ReactNode;
}) {
    // useId 生成的 `:r0:` 里带冒号；surfaceId 用纯标识符更省事
    const id = React.useId().replace(/[^A-Za-z0-9_]/g, '');
    const empty = source.trim() === '';
    const result = React.useMemo(
        () => (empty ? ({ error: '' } as const) : compileA2uiExpress(source, `expr_${id}`)),
        [source, id, empty],
    );

    // 空围栏（流式途中刚写出 ```a2ui-express 那一帧）→ 只画原代码块，不报错
    if (empty) return <>{fallback}</>;
    if ('error' in result) {
        return (
            <>
                <div className="my-2 rounded-md border border-destructive/50 bg-destructive/5 px-2 py-1.5 text-xs text-destructive">
                    A2UI Express 编译失败：{result.error}
                </div>
                {fallback}
            </>
        );
    }

    return (
        <A2uiBlock
            messages={result.messages}
            {...(onAction === undefined ? {} : { onAction })}
            {...(fallback === undefined ? {} : { fallback })}
        />
    );
}
