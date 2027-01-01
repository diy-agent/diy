// WorkPlaceholderChat.tsx —— 没配置执行者（worker 会话）的 Work：点卡片后打开的**禁用占位聊天窗**。
//
// 2027-01-01 用户（#312 u2）：「点击后不管有没有配置 worker 都打开聊天窗口，没有配置的，
// 显示一个特殊状态的聊天窗口，暂时禁用的窗口，告诉用户发生了什么，后面等 work 的执行者
// 关系理顺后再来看怎么弄」。
//
// 形态：中间对话区里一个不能发消息的会话窗 —— 顶上显示 Work 编号 + 标题，中间一句话解释
// 为什么没有会话，底部是禁用的输入区（照 ChatViewComposer 的 disabled 态，不手写可交互按钮）。
import * as React from 'react';

import { InputGroup } from '@diy-agent/ui-shadcn';

import type { WorkPlaceholderChat as PlaceholderChat } from './workView';

export function WorkPlaceholderChat({ placeholder }: { placeholder: PlaceholderChat }): React.JSX.Element {
    const { workId, workTitle, number, reason } = placeholder;
    const heading = `${typeof number === 'number' ? `#${String(number)} ` : ''}${workTitle}`.trim();
    return (
        <div
            className="flex h-full min-h-0 flex-col bg-background text-foreground"
            data-work-placeholder-chat={workId}
            data-work-placeholder-disabled="true"
        >
            <div className="flex min-w-0 items-baseline gap-2 border-b border-border px-4 py-2">
                {typeof number === 'number' ? (
                    <span className="shrink-0 font-mono text-xs text-muted-foreground">
                        #{String(number)}
                    </span>
                ) : null}
                <span className="min-w-0 flex-1 truncate text-sm font-medium" data-work-placeholder-title>
                    {workTitle}
                </span>
                <span className="shrink-0 text-xs text-muted-foreground">占位聊天窗（禁用）</span>
            </div>
            <div className="flex min-h-0 flex-1 flex-col justify-center gap-2 px-4 py-6">
                <div className="rounded-lg border border-dashed border-border bg-card px-3 py-2.5 text-sm">
                    <div className="font-medium" data-work-placeholder-heading>
                        这个 Work 还没有可用的聊天窗口
                    </div>
                    <p className="mt-1 text-xs leading-relaxed text-muted-foreground" data-work-placeholder-reason>
                        {reason}
                    </p>
                    <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                        {`「${heading}」目前只能展开看 WorkItem 列表 / 步骤 / 事件；等 work/worker/bot 执行者关系理顺后，再决定这里怎么对话。`}
                    </p>
                </div>
            </div>
            {/* 禁用的输入区：与 ChatViewComposer disabled 态同一套视觉（不可输入、不可发送） */}
            <div className="border-t border-border px-4 py-3" data-composer-disabled>
                <InputGroup className="pointer-events-none opacity-60">
                    <div className="flex w-full items-center px-2 py-2.5 text-sm text-muted-foreground">
                        这个 Work 还没有配置执行者 —— 聊天暂时禁用
                    </div>
                </InputGroup>
            </div>
        </div>
    );
}
