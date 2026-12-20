// message-source-button.tsx —— 「看源码」按钮 + 弹层：显示消息发给模型的原文（2026-12-20 u36）
//
// 放在消息（用户消息）底栏、CopyButton 旁边。弹层里就是模型真正读到的那份文本
// （信封 YAML / 原始消息），带复制键；长文本在弹层里滚动，不把页面撑高。

'use client';

import * as React from 'react';

import { Code2 } from 'lucide-react';

import { Button, Dialog, DialogContent, DialogHeader, DialogTitle } from '@diy-agent/ui-shadcn';

import { useCopyFeedback } from './copy-button';

export function MessageSourceButton({
    source,
    title = '看源码（发给模型的消息）',
    heading = '消息源码',
}: {
    source: string;
    title?: string;
    heading?: string;
}): React.JSX.Element {
    const [open, setOpen] = React.useState(false);
    const { copied, copy } = useCopyFeedback();
    return (
        <>
            <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                onClick={() => setOpen(true)}
                title={title}
                aria-label={title}
            >
                <Code2 className="size-3" />
            </Button>
            <Dialog open={open} onOpenChange={setOpen}>
                <DialogContent className="sm:max-w-2xl">
                    <DialogHeader>
                        <DialogTitle>{heading}</DialogTitle>
                    </DialogHeader>
                    <pre className="max-h-96 overflow-auto rounded-md border border-border bg-muted/40 p-3 font-mono text-xs whitespace-pre-wrap break-words">
                        {source}
                    </pre>
                    <div className="flex justify-end">
                        <Button type="button" variant="outline" size="sm" onClick={() => copy(source)}>
                            {copied ? '已复制' : '复制'}
                        </Button>
                    </div>
                </DialogContent>
            </Dialog>
        </>
    );
}
