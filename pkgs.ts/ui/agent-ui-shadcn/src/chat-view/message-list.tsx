// message-list.tsx —— 消息列表 + 滚动视口（批 19 / u63-b：从 legacy Surface.tsx 原样提取）。
//
// 分组/锚点/定位/重试文案表与 legacy 一致；宿主差异（takeLocate / ask 跳转注册 / OriginTag）
// 经 `useChatViewPorts()` 注入。

import * as React from 'react';

import { CONTINUE_TEXT, type TimelineEntry } from '@diy-agent/chat-core';
import {
    MessageScrollerContent,
    MessageScrollerItem,
    MessageScrollerViewport,
    useMessageScroller,
} from '@diy-agent/ui-shadcn';

import { EntryView } from './entry';
import { useChatViewPorts } from './ports';

/** 空对话缺省提示（各 app 可经 `ChatViewSurface.emptyPrompt` 换成自己的） */
export const DEFAULT_EMPTY_PROMPT = '还没有消息。发一句，或 @ 一个 bot。';

export const MessageList = React.memo(function MessageList({
    entries,
    chatId,
    onStopBot,
    locate,
    olderHint,
}: {
    entries: readonly TimelineEntry[];
    chatId: string;
    onStopBot?: (botId: string) => void;
    /** 外部要求「滚到某条 + 高亮」：seq 变了就执行一次 */
    locate?: { itemId: string; seq: number } | undefined;
    /** 「上面还有 N 条更早的消息」提示：必须画在第一条 MessageScrollerItem 里面，不能当 Content 的直接子节点（见下） */
    olderHint?: React.ReactNode;
}) {
    const ports = useChatViewPorts();
    const takeLocate = ports.takeLocate;
    const OriginTag = ports.OriginTag;
    const lastLocateSeq = React.useRef(-1);
    React.useEffect(() => {
        const pending = takeLocate?.(chatId);
        const external = locate !== undefined && locate.seq !== lastLocateSeq.current ? locate.itemId : undefined;
        if (locate !== undefined) lastLocateSeq.current = locate.seq;
        const itemId = pending ?? external;
        if (itemId === undefined) return;
        const attempt = (tryCount: number): void => {
            const key = entries.find((entry) => entry.itemIds?.includes(itemId))?.key;
            const element =
                key === undefined
                    ? undefined
                    : [...document.querySelectorAll<HTMLElement>(`[data-message-id="${key}"]`)].find(
                          (candidate) => candidate.getClientRects().length > 0,
                      );
            if (element === undefined) {
                if (tryCount < 6) window.setTimeout(() => attempt(tryCount + 1), 120);
                return;
            }
            element.scrollIntoView({ block: 'center', behavior: 'smooth' });
            element.classList.add('ring-2', 'ring-sky-400');
            window.setTimeout(() => {
                element.classList.remove('ring-2', 'ring-sky-400');
            }, 1600);
        };
        attempt(0);
    }, [chatId, entries, locate?.seq, takeLocate]);

    const retryTexts = React.useMemo(() => {
        const map = new Map<string, string>();
        // 优先「同一轮里人说的话」（重发那句）；没有（自动 / 通知触发的轮）→ 「继续」
        // （Work #331 u1：失败的轮总有续跑入口，不能因为没有人类发言就不给按钮）。
        const userTextByTurn = new Map<string, string>();
        let lastUser: string | undefined;
        for (const entry of entries) {
            if (entry.kind !== 'user') continue;
            const text = entry.parts
                .map((part) => (part.kind === 'text' ? part.text : ''))
                .join('')
                .trim();
            if (text !== '') {
                lastUser = text;
                if (!userTextByTurn.has(entry.turnId)) userTextByTurn.set(entry.turnId, text);
            }
        }
        for (const entry of entries) {
            if (entry.kind === 'user') continue;
            map.set(entry.key, userTextByTurn.get(entry.turnId) ?? lastUser ?? CONTINUE_TEXT);
        }
        return map;
    }, [entries]);

    const lastUserKey = React.useMemo(() => {
        for (let index = entries.length - 1; index >= 0; index -= 1) {
            if (entries[index]!.kind === 'user') return entries[index]!.key;
        }
        return undefined;
    }, [entries]);

    return (
        <>
            {/*
             * olderHint 必须放在第一条 Item **里面**：MessageScroller 把 Content 的直接子节点都当消息条目数
             * （`itemCount` / 自身第一项身份判 prepend）。它当直接子节点时永远是第一项（index 0），
             * 新条目 prepend 后判不出「前面多了东西」→ 落到「append」分支滚到最后一个人说的话题（底部）
             * （批 17 / u46：点「再加载一倍」跳到底部）。
             */}
            {entries.map((entry, index) => (
                <MessageScrollerItem key={entry.key} messageId={entry.key} scrollAnchor={entry.key === lastUserKey}>
                    <div data-message-id={entry.key}>
                        {index === 0 && olderHint}
                        {entry.origin !== undefined && OriginTag !== undefined && <OriginTag origin={entry.origin} />}
                        <EntryView
                            entry={entry}
                            chatId={chatId}
                            {...(onStopBot === undefined ? {} : { onStopBot })}
                            {...(retryTexts.get(entry.key) === undefined
                                ? {}
                                : { retryText: retryTexts.get(entry.key)! })}
                        />
                    </div>
                </MessageScrollerItem>
            ))}
        </>
    );
});

/** 视口 + 内容：必须在 MessageScrollerProvider 内部才拿得到 useMessageScroller。 */
export function ThreadViewport({
    entries,
    chatId,
    onStopBot,
    olderHint,
    emptyPrompt,
    extra,
}: {
    entries: readonly TimelineEntry[];
    chatId: string;
    onStopBot?: (botId: string) => void;
    locate?: { itemId: string; seq: number } | undefined;
    olderHint?: React.ReactNode;
    /** 空对话提示（可配；缺省 DEFAULT_EMPTY_PROMPT） */
    emptyPrompt?: React.ReactNode;
    /** 批 15：注入到消息流里的附加条目（Work 事件卡等；在消息之后显示成一个 item） */
    extra?: React.ReactNode;
}) {
    const ports = useChatViewPorts();
    const scroller = useMessageScroller();
    const register = ports.registerAskJumper;
    const flashAskCard = ports.flashAskCard;

    React.useEffect(() => {
        const dispose = register?.((askId) => {
            const hit = entries.find((entry) =>
                entry.parts.some((part) => part.kind === 'ask' && part.request.askId === askId),
            );
            if (hit !== undefined) scroller.scrollToMessage(hit.key, { align: 'center' });
            flashAskCard?.(askId, 20);
        });
        return () => {
            if (typeof dispose === 'function') dispose();
        };
    }, [entries, scroller, register, flashAskCard]);

    return (
        <MessageScrollerViewport
            role="log"
            aria-live="polite"
            aria-relevant="additions text"
            preserveScrollOnPrepend
            className="px-4 py-4"
            onClickCapture={(event) => {
                // 源码/结论这类内联展开按钮：点了后内容会在下方撑高。滚动器在 following-bottom 时
                // 会因为高度变化自动滚到底 → 刚点的按钮被挤走（批 18 / u47）。这里借一个零位移的
                // wheel 事件调它的 userScrollIntent，先退出 following-bottom；展开内容向下延伸、按钮不动。
                const target = event.target;
                if (!(target instanceof Element) || target.closest('[data-scroll-hold]') === null) return;
                if (typeof WheelEvent !== 'function') return;
                event.currentTarget.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
            }}
        >
            <MessageScrollerContent>
                {entries.length === 0 ? (
                    <div className="mt-16 text-center text-sm text-muted-foreground">
                        {emptyPrompt ?? DEFAULT_EMPTY_PROMPT}
                    </div>
                ) : (
                    <MessageList
                        entries={entries}
                        chatId={chatId}
                        onStopBot={onStopBot}
                        {...(olderHint === undefined ? {} : { olderHint })}
                    />
                )}
                {extra === undefined ? null : (
                    <MessageScrollerItem key="__work_events__" messageId="__work_events__">
                        <div data-work-events>{extra}</div>
                    </MessageScrollerItem>
                )}
            </MessageScrollerContent>
        </MessageScrollerViewport>
    );
}
