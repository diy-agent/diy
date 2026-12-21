// message-source-button.tsx —— 「看源码」按钮 + 内联展开块：显示消息发给模型的原文（2026-12-20 u36 / u43）
//
// 放在消息（用户消息）底栏、CopyButton 旁边。行为与 tool 条目的「调用原文」、助理的
// 「看这一轮的结论正文」一致：点一下在消息下方内联展开文本块，再点收起（不再弹层，u43）。

'use client';

import * as React from 'react';

import { Code2 } from 'lucide-react';

import {
    Button,
    CodeBlock,
    CodeBlockActions,
    CodeBlockContent,
    CodeBlockCopyButton,
    CodeBlockHeader,
    CodeBlockTitle,
} from '@diy-agent/ui-shadcn';

export function MessageSourceButton({
    open,
    onToggle,
    title = '看源码（发给模型的消息）',
}: {
    /** 展开态（由消息自身持有，内联块挂在消息下方） */
    open: boolean;
    onToggle: () => void;
    title?: string;
}): React.JSX.Element {
    return (
        <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-scroll-hold=""
            onClick={onToggle}
            title={open ? `${title}（收起）` : title}
            aria-label={title}
            aria-expanded={open}
        >
            <Code2 className="size-3" />
        </Button>
    );
}

/** 内联展开的源码块（消息下方；与 tool 的「调用原文」同为 CodeBlock） */
export function MessageSourcePanel({
    source,
    heading = '消息源码',
}: {
    source: string;
    heading?: string;
}): React.JSX.Element {
    return (
        <CodeBlock size="sm" className="mt-1 text-left">
            <CodeBlockHeader>
                <CodeBlockTitle>{heading}</CodeBlockTitle>
                <CodeBlockActions>
                    <CodeBlockCopyButton value={source} />
                </CodeBlockActions>
            </CodeBlockHeader>
            <CodeBlockContent wrap className="max-h-64">
                {source}
            </CodeBlockContent>
        </CodeBlock>
    );
}
