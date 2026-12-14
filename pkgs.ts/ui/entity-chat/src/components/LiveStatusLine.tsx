// LiveStatusLine —— 「这一轮正在跑」的唯一表达：在跑吗 / 跑得怎么样 / 已用多久 / 本轮花了多少。
//
// 为什么单独一个组件（2026-12-09，用户报「状态栏跳上跳下」）：
// 以前它画在**本轮最后那条消息**底部（`TurnFooter` 的 live 分支）。而"最后那条消息"在一轮里
// 会变：还没有内容时是 timeline 末尾那条 `typing` 占位条目，一有内容就换成正式回复条目，
// 再来一张账本卡又会换 —— 同一行每换一次宿主就上下挪一次，用户看到的就是"一会儿在账本上面、
// 一会儿在下面"。现在它只挂在**末尾那条占位条目**上（见 `chat-core/timeline` 的 typing 分支），
// 位置在一轮内固定不动；结算行（`TurnFooter`）只在结束后出现。
//
// 秒数只在右侧说一遍：「执行中」四个字不带秒（`RunningIndicator` 的 `runningLineOf`）——
// 两个计时器同时跑，用户看到的就是同一件事跳两个数字（2026-12-09 实测）。

import { elapsedText, isRetryingAt, liveUsageFactsOf, type TimelineEntry } from '@diy-agent/chat-core';
import { Square } from 'lucide-react';

import { Button } from '@diy-agent/ui-shadcn';

import { formatAtAbsolute } from '../model';
import { RetryingIndicator } from './RetryingIndicator';
import { RunningIndicator } from './RunningIndicator';
import { useBotRetry } from './useBotRetry';
import { useNow } from './useNow';

export function LiveStatusLine({
    entry,
    roomId,
    name,
    onStopBot,
}: {
    entry: TimelineEntry;
    roomId: string;
    /** 多成员的房间：在「执行中」前面写清楚是谁（单 bot 房间可以不传） */
    name?: string;
    /** 停这个成员（只有 live 时有意义：单停在这一行，全停在 composer 底栏） */
    onStopBot?: (botId: string) => void;
}) {
    // 「正在重试」是**这一轮还在继续**的一种形态（用户原话：「并未出错退出，还在重试」）——
    // 这时给「第 N/M 次 · 为什么 · 还要等多久」，而不是「正在等模型… 12s」这种废话。
    //
    // 但它只在**这次退避的窗口内**成立（`isRetryingAt`）：窗口过了就该交回 `RunningIndicator`。
    // 否则那行会一直挂到这一轮结束（`retrying` 只由 `turn.end` 清）—— 一轮跑几分钟，
    // 界面上就是「第 1/5 次重试 · 0s 后」永远不动（2026-12-11 用户报的那个 bug）。
    const retry = useBotRetry(roomId, entry.author?.id);
    const startedAt = entry.turn?.startedAt ?? entry.at;
    const now = useNow(true);
    const retrying = isRetryingAt(retry, now);
    // 本轮用量（用户 2026-12-08：会话中就要显示花费 / tokens）。服务端每步推 `turn.usage`，
    // 所以这里是**已经花掉的**；还没有那一步（刚开跑 / 卡在等首个字）就不写 ——
    // 0 不是事实，写上去会被读成「这轮免费」（2026-12-09 用户裁：只显示本轮，没有就不显示）。
    const liveFacts = liveUsageFactsOf(entry.turn);

    return (
        // 不再带 `mt-2` / `border-t` / `pt-1.5`（u104）：它已经不在消息列表里了，而是**输入框上沿的专条** ——
        // 放在输入框上方的插槽里，再多一道横线 + 一段空隙就变成了“屏幕中闔多了一条废线”。
        <div className="flex items-center justify-between gap-3 text-xs leading-4 text-muted-foreground">
            <div className="flex min-w-0 items-center gap-1.5">
                {onStopBot !== undefined && entry.author !== undefined && (
                    /* 图标而不是「停」这个字（2026-12-06 用户要求）。
                     * 为什么是方块：这是"停止"的通用符号（媒体播放器 / CI / 构建工具都用它），
                     * 一个汉字在只有 20px 的行高里比图标更抢眼，也读不出"这是个按钮"。
                     * `aria-label` 保留完整文字：读屏与悬停都要有说法。 */
                    <Button
                        variant="ghost"
                        size="icon-xs"
                        onClick={() => onStopBot(entry.author!.id)}
                        title="停这一轮"
                        aria-label="停这一轮"
                        className="size-5 shrink-0 text-muted-foreground"
                    >
                        <Square className="size-3 fill-current" aria-hidden="true" />
                    </Button>
                )}
                {retrying ? (
                    <RetryingIndicator retry={retry} />
                ) : (
                    /* `stallable`：这一行的起点是**本轮开始**（typing 占位），秒数就是"多久没产出"，
                       可以拿来报「疑似卡住 · 可中止」；waiting 那种挂在回复上的情形不会走到这里 */
                    <RunningIndicator
                        roomId={roomId}
                        botId={entry.author?.id}
                        since={startedAt}
                        stallable
                        {...(name === undefined ? {} : { name })}
                    />
                )}
            </div>
            {/* 右端是**纯视觉**读数：消息流外层是 `role="log" aria-live="polite" aria-relevant="text"`，
                「已用 3m33s」每秒都变 ⇒ 读屏会每秒播报一次。统计数字不进可访问树
                （真需要时读屏用户追问即可；行本身由左边的 `执行中` + hint 表达）。 */}
            <div className="ml-auto flex shrink-0 items-center gap-0.5 tabular-nums" aria-hidden="true">
                <span title={titleOf(entry, startedAt)}>
                    {`已用 ${elapsedText(Math.max(0, now - startedAt))}${liveFacts.length === 0 ? '' : ` · ${liveFacts.join(' · ')}`}`}
                </span>
            </div>
        </div>
    );
}

function titleOf(entry: TimelineEntry, startedAt: number): string {
    return `这一轮开始于 ${formatAtAbsolute(startedAt)}${
        entry.turn?.modelKey === undefined ? '' : ` · 模型 ${entry.turn.modelKey}`
    }`;
}
