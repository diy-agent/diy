// RetryButton —— 失败卡上的「重试」：把**这一轮人说的话**再发一遍。
//
// 为什么不是「重新生成」（2026-11-30）：失败发生在拿到任何内容之前（连不上 / 429 / 停摆），
// 那一轮的上下文就是「人说的那句话 + 之前的历史」—— 重发同一句等于重跑同一轮，
// 而后端并没有「回滚到上一轮再跑」的能力。重发的代价只是历史里多一条同样的发言。
//
// 纪律：**发不出去要说出来**（title + 文案），不能点了没反应。

import * as React from 'react';
import { RotateCw } from 'lucide-react';

import { Button } from '@diy-agent/ui-shadcn';

import { conversationOf } from '../store';

type State = 'idle' | 'sending' | 'sent' | 'failed';

export function RetryButton({
    chatId,
    text,
    label = '重试',
    className,
}: {
    chatId: string;
    /** 要重发的那句话（`retryTextOf` 给的） */
    text: string;
    label?: string;
    className?: string;
}) {
    const [state, setState] = React.useState<State>('idle');
    const [error, setError] = React.useState<string | undefined>(undefined);

    const click = () => {
        if (state === 'sending' || state === 'sent') return;
        setState('sending');
        setError(undefined);
        conversationOf(chatId)
            .send(text)
            .then(() => setState('sent'))
            .catch((cause: unknown) => {
                setState('failed');
                setError(cause instanceof Error ? cause.message : String(cause));
            });
    };

    const title =
        state === 'sent'
            ? '已经重发，看下面这一轮'
            : state === 'failed'
              ? `重发失败：${error ?? '未知原因'}`
              : '把这一轮你说的话再发一遍';

    return (
        <Button
            type="button"
            // 2026-12-22 用户：重试按钮用设计 token 一级主行动档（实心 primary）
            variant="default"
            size="xs"
            onClick={click}
            disabled={state === 'sending' || state === 'sent'}
            title={title}
            aria-label={title}
            className={className}
        >
            <RotateCw className={state === 'sending' ? 'size-3 animate-spin' : 'size-3'} />
            {state === 'sending' ? '重发中' : state === 'sent' ? '已重发' : state === 'failed' ? '重发失败' : label}
        </Button>
    );
}
