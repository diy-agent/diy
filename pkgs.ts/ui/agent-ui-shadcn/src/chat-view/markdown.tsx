// markdown.tsx —— chat-view 的通用 Markdown 端口：react-markdown（prose）+ 注册的围栏渲染器（agent-ui）。
//
// diy2 的域版本（实体链 / 引用 / 高亮 code block）在 entity-chat 的 components/Markdown；
// 这里是不依赖任何域包的通用版，demo 等宿主直接当 `ChatViewPorts.Markdown` 用。

import * as React from 'react';

import { getFenceRenderer, splitFences, type FenceAction } from '@diy-agent/agent-ui';
import type { MouseEvent } from 'react';

import { ShadcnMarkdown } from '../shadcn-markdown';

export interface ChatViewMarkdownProps {
    text: string;
    onLinkClick?: (href: string, event: MouseEvent<HTMLAnchorElement>) => false | void;
    onFenceAction?: (action: FenceAction) => void;
    className?: string;
}

/** 文本 → prose + ```围栏（`registerFenceRenderer` 注册过的交给渲染器，其余走代码块） */
export function ChatViewMarkdown({ text, onFenceAction, className }: ChatViewMarkdownProps): React.ReactElement {
    const blocks = React.useMemo(() => splitFences(text), [text]);
    if (blocks.every((block) => block.kind === 'text')) {
        return (
            <div className={className}>
                <ShadcnMarkdown text={text} />
            </div>
        );
    }
    return (
        <div className={className}>
            {blocks.map((block, index) => {
                if (block.kind === 'text') {
                    return block.text.trim() === '' ? null : <ShadcnMarkdown key={index} text={block.text} />;
                }
                const fallback = (
                    <pre className="my-1 overflow-auto rounded-lg bg-muted p-2 font-mono text-xs">
                        <code>{block.code}</code>
                    </pre>
                );
                const renderer = getFenceRenderer(block.language);
                const node =
                    renderer === undefined
                        ? fallback
                        : renderer({
                              code: block.code,
                              language: block.language,
                              fallback,
                              ...(onFenceAction === undefined ? {} : { onAction: onFenceAction }),
                          });
                return <React.Fragment key={index}>{node}</React.Fragment>;
            })}
        </div>
    );
}
