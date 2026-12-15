// fences —— A2UI 包对外的「围栏渲染器」出口：
// 宿主（entity-chat）的 Markdown 只认语言 → 注册表，具体语言怎么渲染是这里的事。

import * as React from 'react';

import { A2uiBlock, parseA2uiMessages } from './A2uiBlock';
import { A2uiExpressBlock } from './A2uiExpressBlock';
import { MermaidBlock } from './MermaidBlock';
import type { FenceAction, FenceProps } from './types';

export type { FenceAction, FenceProps } from './types';

/**
 * `a2ui` / `a2ui-json` 围栏：
 * - JSON（A2UI 1.0 消息数组）→ A2uiBlock；
 * - 不是 JSON 的（以 `{` / `[` 之外的字符开头）先当 Express 试；
 * - 失败 / 流式途中不完整 → 退回原代码块（fallback）。
 */
export function A2uiJsonFence({ code, fallback, onAction }: FenceProps) {
    // 空围栏（流式输出刚写出 ```a2ui 那一帧）→ 原样退回代码块，别闪一下 Express 编译错误。
    const empty = code.trim() === '';
    const messages = React.useMemo(() => (empty ? undefined : parseA2uiMessages(code)), [code, empty]);
    if (messages !== undefined) {
        return (
            <A2uiBlock
                messages={messages}
                {...(onAction === undefined ? {} : { onAction })}
                {...(fallback === undefined ? {} : { fallback })}
            />
        );
    }
    if (empty) return <>{fallback}</>;
    if (!/^\s*[[{]/.test(code)) {
        return (
            <A2uiExpressBlock
                source={code}
                {...(onAction === undefined ? {} : { onAction })}
                {...(fallback === undefined ? {} : { fallback })}
            />
        );
    }
    return <>{fallback}</>;
}

/** `a2ui-express` 围栏：Express 紧凑 DSL → @a2ui/agent 编译成 1.0 消息。 */
export function A2uiExpressFence({ code, fallback, onAction }: FenceProps) {
    return (
        <A2uiExpressBlock
            source={code}
            {...(onAction === undefined ? {} : { onAction })}
            {...(fallback === undefined ? {} : { fallback })}
        />
    );
}

/** `mermaid` 围栏：流程图 / 结构图 / 时序图 / 脑图 → SVG（图形走 Markdown 层，不走 A2UI）。 */
export function MermaidFence({ code, fallback }: FenceProps) {
    return <MermaidBlock code={code} {...(fallback === undefined ? {} : { fallback })} />;
}
