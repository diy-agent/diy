// chat.tsx —— AgentChat：无皮肤（语义化 DOM）的聊天组件 + 槽位。
//
// 皮肤（@diy-agent/agent-ui-shadcn）在阶段 4 用它铺样式；别的 app 也可以只用自己的 CSS 或槽位。
// 只渲染通用条目：type === 'chat' 的气泡 + 流式文本 + composer；域条目（tool / ask / notice）
// 由宿主用 `slots.item` 接管。

import { useState, type FormEvent, type ReactNode } from 'react';

import type { AgentItem } from '@diy-agent/agent-protocol';

import { useAgent } from './hooks';

export interface AgentChatSlots {
    /** 接管一条条目的渲染（默认：`作者：文本`） */
    item?(props: { item: AgentItem }): ReactNode;
    /** 接管输入区（默认：input + 发送 + 运行中时的停止按钮） */
    composer?(props: { send(text: string): Promise<void>; stop(): Promise<void>; running: boolean }): ReactNode;
}

export interface AgentChatProps {
    slots?: AgentChatSlots;
    /** 输入框占位符（缺省「说点什么…」） */
    placeholder?: string;
}

export function AgentChat(props: AgentChatProps = {}): ReactNode {
    const { items, running, streaming, send, stop } = useAgent();
    const [draft, setDraft] = useState('');
    const slots = props.slots;

    const onSubmit = (event: FormEvent<HTMLFormElement>): void => {
        event.preventDefault();
        const text = draft;
        setDraft('');
        void send(text);
    };

    return (
        <div className="agent-chat" data-running={running ? 'true' : 'false'}>
            <div className="agent-chat-items">
                {items
                    .filter((item) => item.type === 'chat')
                    .map((item) => (
                        <div key={item.id} className="agent-chat-item" data-role={item.author?.role ?? 'unknown'}>
                            {slots?.item !== undefined ? (
                                slots.item({ item })
                            ) : (
                                <span>
                                    {item.author?.name ?? ''}：{item.text ?? ''}
                                </span>
                            )}
                        </div>
                    ))}
                {streaming !== undefined && streaming !== '' ? (
                    <div className="agent-chat-streaming">{streaming}</div>
                ) : null}
            </div>
            {slots?.composer !== undefined ? (
                slots.composer({ send, stop, running })
            ) : (
                <form className="agent-chat-composer" onSubmit={onSubmit}>
                    <input
                        value={draft}
                        onChange={(event) => setDraft(event.target.value)}
                        placeholder={props.placeholder ?? '说点什么…'}
                        aria-label="消息"
                    />
                    <button type="submit" disabled={running}>
                        发送
                    </button>
                    {running ? (
                        <button type="button" onClick={() => void stop()}>
                            停止
                        </button>
                    ) : null}
                </form>
            )}
        </div>
    );
}
