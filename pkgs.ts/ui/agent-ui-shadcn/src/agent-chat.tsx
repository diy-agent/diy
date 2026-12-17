// @diy-agent/agent-ui-shadcn —— agent-ui 的 shadcn 皮肤（可选包）。
//
// 用 `@diy-agent/ui-shadcn` 的组件铺 `AgentChat` 的两个槽位（item 气泡 / composer 输入区）；
// 别的 app 可以不用它（`AgentProvider + AgentChat` headless，自带样式），diy2 的 shadcn 面复用它。

import { useState, type FormEvent, type ReactNode } from 'react';

import type { AgentItem } from '@diy-agent/agent-protocol';
import { AgentChat, type AgentChatProps, type AgentChatSlots } from '@diy-agent/agent-ui';
import { Button, Input, cn } from '@diy-agent/ui-shadcn';

export interface AgentChatShadcnProps extends Omit<AgentChatProps, 'slots'> {
    slots?: AgentChatSlots;
    className?: string;
}

/** shadcn 皮肤版 AgentChat：直接挂（需要外层有 <AgentProvider>） */
export function AgentChatShadcn(props: AgentChatShadcnProps = {}): ReactNode {
    const slots: AgentChatSlots = {
        item: ({ item }) => <ShadcnItem item={item} />,
        composer: ({ send, stop, running }) => (
            <ShadcnComposer send={send} stop={stop} running={running} placeholder={props.placeholder} />
        ),
        ...props.slots,
    };
    return (
        <div className={cn('agent-chat-shadcn flex min-h-0 flex-col gap-3', props.className)}>
            <AgentChat slots={slots} {...(props.placeholder === undefined ? {} : { placeholder: props.placeholder })} />
        </div>
    );
}

function ShadcnItem({ item }: { item: AgentItem }): ReactNode {
    const isHuman = item.author?.role === 'human';
    return (
        <div className={cn('flex w-full', isHuman ? 'justify-end' : 'justify-start')}>
            <div
                data-role={item.author?.role ?? 'unknown'}
                className={cn(
                    'max-w-prose rounded-lg px-3 py-2 text-sm whitespace-pre-wrap',
                    isHuman ? 'bg-primary text-primary-foreground' : 'bg-muted text-foreground',
                )}
            >
                <div className="text-xs opacity-70">{item.author?.name ?? ''}</div>
                <div>{item.text ?? ''}</div>
            </div>
        </div>
    );
}

function ShadcnComposer(props: {
    send(text: string): Promise<void>;
    stop(): Promise<void>;
    running: boolean;
    placeholder?: string;
}): ReactNode {
    const [draft, setDraft] = useState('');
    const onSubmit = (event: FormEvent<HTMLFormElement>): void => {
        event.preventDefault();
        if (props.running) return;
        const text = draft;
        setDraft('');
        void props.send(text);
    };
    return (
        <form onSubmit={onSubmit} className="flex items-center gap-2">
            <Input
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                placeholder={props.placeholder ?? '说点什么…'}
                aria-label="消息"
            />
            <Button type="submit" disabled={props.running}>
                发送
            </Button>
            {props.running ? (
                <Button type="button" variant="outline" onClick={() => void props.stop()}>
                    停止
                </Button>
            ) : null}
        </form>
    );
}
