// CopyButton.tsx —— 「复制这段正文」+ 1.5 秒的「已复制」反馈（从 entity-chat 抽到共享层）。
//
// 为什么抽成共用件：聊天界面最常被点的一次操作；AgentChatShadcn 与 entity-chat 共用同一份。

import { Check, Copy } from 'lucide-react';
import * as React from 'react';

import { Button } from '@diy-agent/ui-shadcn';

export function useCopyFeedback(): { copied: boolean; copy: (text: string) => void } {
    const [copied, setCopied] = React.useState(false);
    const timer = React.useRef<number | undefined>(undefined);
    React.useEffect(
        () => () => {
            if (timer.current !== undefined) window.clearTimeout(timer.current);
        },
        [],
    );
    const copy = React.useCallback((text: string) => {
        void navigator.clipboard?.writeText(text);
        setCopied(true);
        if (timer.current !== undefined) window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setCopied(false), 1500);
    }, []);
    return { copied, copy };
}

export function CopyButton({
    text,
    className,
    iconClassName = 'size-3',
    title = '复制这段回复',
}: {
    text: string;
    className?: string;
    iconClassName?: string;
    title?: string;
}) {
    const { copied, copy } = useCopyFeedback();
    return (
        <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            onClick={() => copy(text)}
            title={copied ? '已复制' : title}
            aria-label={copied ? '已复制' : title}
            className={className}
        >
            {copied ? <Check className={iconClassName} /> : <Copy className={iconClassName} />}
        </Button>
    );
}
