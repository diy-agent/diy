// error-card.tsx —— 共享错误卡（批 16 / u39）：运行失败 / 错误条目在界面上的可见展示。
//
// 以前 chat-view 的 ErrorCard 是宿主端口，demo 没提供 → 错误条目只剩一行系统横线；
// AgentChatShadcn 的 error 槽位也没铺 → 无皮肤版直接 null（无声）。
// 这里给一份 shadcn 皮肤的缺省卡：Alert destructive + 人话 + 机器码 / 归因 / 可重试。
//
// 纪律：「已自愈 / 进行中」不走这里（那是 notice / 状态行），失败卡只在真失败时出现。

import type { ReactNode } from 'react';

import { AlertTriangle } from 'lucide-react';

import type { ErrorFacts } from '@diy-agent/chat-core';
import { Alert, AlertDescription, AlertTitle } from '@diy-agent/ui-shadcn';

const ORIGIN_LABEL: Record<ErrorFacts['origin'], string> = {
    network: '网络',
    gateway: '网关',
    provider: '上游',
    context: '上下文',
    app: '本地',
};

export function ErrorCard({
    message,
    facts,
    density = 'card',
    action,
}: {
    message: string;
    facts?: ErrorFacts;
    modelKey?: string;
    density?: 'card' | 'inline';
    action?: ReactNode;
}): ReactNode {
    const text = message !== '' ? message : '运行失败（没有错误信息）';

    if (density === 'inline') {
        return (
            <div
                role="alert"
                data-error-card="inline"
                className="flex items-start gap-2 border-b border-destructive/40 bg-destructive/15 px-3 py-1.5 text-sm text-destructive"
            >
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                <span className="min-w-0 flex-1 break-words">{text}</span>
                {action}
            </div>
        );
    }

    return (
        <Alert variant="destructive" data-error-card="card" className="my-1.5 items-start px-3 py-2">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
            <AlertTitle>运行失败</AlertTitle>
            <AlertDescription className="space-y-1 break-words">
                <div className="text-foreground">{text}</div>
                {facts !== undefined ? (
                    <div className="flex flex-wrap items-center gap-1.5 font-mono text-xs">
                        <span title="错误码">{facts.code}</span>
                        <span>· {ORIGIN_LABEL[facts.origin]}</span>
                        <span>· {facts.retryable ? '可重试' : '不可重试'}</span>
                    </div>
                ) : null}
            </AlertDescription>
            {action}
        </Alert>
    );
}
