// TurnFooter —— 轮次的**结算行**：这一轮干完了，结果怎么算。
//
// 分工（2026-12-09 重新划过一次，别并回去）：
//   · **运行中的状态行**由 `LiveStatusLine` 画，而它的宿主是**消息列表末尾那一条**
//     （timeline 里那条 `typing` 占位条目，见 `chat-core/timeline`）。以前它挂在
//     「本轮最后那条消息」底部 —— 没有内容时宿主是末尾占位条目、一有内容就换成正式回复，
//     于是同一行在一轮里要换两次宿主，有账本卡时正好夹在两种位置之间上下跳
//     （用户 2026-12-09：「状态栏会跳上跳下」）。现在**只有一个宿主**，位置固定。
//   · 这一行只画结束之后的事：`完成 · 3m12s · 12.4k tokens · 7 步 · 2 次工具`
//     + 右侧 `结束于 22:20`，以及失败卡 / 结论正文那几个按钮。
//
// 数据全部来自服务端成对给出的 `turn.start` / `turn.end`（见 chat-core 的 `TurnSettlement`）：
// 前端自己不估开始时刻、不事后算耗时 —— 两处各算一次，界面上就会有两个时间。

import { settleFactsOf, turnSettleOf, type TimelineEntry } from '@diy-agent/chat-core';
import * as React from 'react';

import { Button } from '@diy-agent/ui-shadcn';

import { Code } from 'lucide-react';
import { ErrorCard } from './ErrorCard';
import { RetryButton } from './RetryButton';
import { formatAtAbsolute, formatClock } from '../model';
import { CopyButton } from './CopyButton';

const TONE_CLASS: Record<'muted' | 'warn' | 'bad', string> = {
    muted: 'text-muted-foreground',
    warn: 'text-amber-500',
    // 自定义色板（red-400）在暗底上偏糊且不是 DESIGN.md 的状态色 —— 用语义变量
    bad: 'text-destructive',
};

/** 这一轮还在跑（还没结束）：状态行归 `LiveStatusLine`，结算行不出现 */
function isLiveOf(entry: TimelineEntry): boolean {
    return entry.streaming === true || entry.waiting === true;
}

export function TurnFooter({
    entry,
    roomId,
    retryText,
    failureCard = true,
}: {
    entry: TimelineEntry;
    roomId: string;
    /** 这一轮人说的话：失败（失联 / 不明原因 / 报错）时卡上的「重试」重发它 */
    retryText?: string;
    /**
     * 要不要在这行下面补一张失败卡。缺省补（失联 / 不明原因 / 报错都该有卡）；
     * 但**这一轮正文里已经有 error 条目**时传 false —— 那种情况卡已经画在正文里，
     * 再补一张就是同一件事说两遍（2026-11-30 429 实测：两张卡一上一下）。
     */
    failureCard?: boolean;
}) {
    // 还在跑：这一行不出现（运行中的状态在 LivesStatusLine 那一行，宿主固定在列表末尾）
    const live = isLiveOf(entry);
    const settle = turnSettleOf(entry.turn);
    // 这一轮的**结论正文**（用户 2026-11-28 澄清：「源代码按钮不是显示轮次源代码，
    // 只是需要当前结论的内容，用来做沟通交流用的」）—— 就是把本轮 bot 说的话拼起来，
    // 不带 tool 调用、不带 usage / turnId 那些元数据：它要能直接粘给别人看。
    const conclusion = React.useMemo(
        () =>
            entry.parts
                .filter((part): part is Extract<typeof part, { kind: 'text' }> => part.kind === 'text')
                .map((part) => part.text)
                .join('\n\n'),
        [entry],
    );
    const [showConclusion, setShowConclusion] = React.useState(false);

    // 还在跑、或者既没在跑也没有结算事实（老数据 / 快照重放）：这一行不出现 ——
    // 空行比假数据更吵
    if (live || settle === undefined) return null;

    const facts = settleFactsOf(entry.turn);

    return (
        <>
            <div className="mt-2 flex items-center justify-between gap-3 border-t border-dashed pt-1.5 text-xs leading-4">
                <div className={`flex min-w-0 items-center gap-1.5 ${TONE_CLASS[settle.tone]}`}>
                    <span
                        className={`inline-block size-1.5 shrink-0 rounded-full bg-current ${settle.tone === 'muted' ? 'opacity-60' : ''}`}
                        aria-hidden="true"
                    />
                    <span className="shrink-0" title={settle.detail ?? settle.label}>
                        {settle.label}
                    </span>
                    {facts.length > 0 && <span className="truncate opacity-80">· {facts.join(' · ')}</span>}
                </div>
                {/* 操作在**左**、统计在**右**（用户 2026-11-28：按钮放最左边，统计信息放右侧）——
                    按钮是可点的东西，贴着这一轮的正文左缘更容易找到；数字是阅读信息，靠右不挡眼。 */}
                {conclusion !== '' && (
                    <div className="flex shrink-0 items-center gap-0.5">
                        <CopyButton
                            text={conclusion}
                            title="复制这一轮的结论正文"
                            className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                        />
                        <Button
                            variant="ghost"
                            size="icon-xs"
                            onClick={() => setShowConclusion((value) => !value)}
                            title={showConclusion ? '收起结论' : '看这一轮的结论正文'}
                            aria-label="看这一轮的结论正文"
                            aria-expanded={showConclusion}
                            className="text-muted-foreground"
                        >
                            <Code className="size-3" />
                        </Button>
                    </div>
                )}
                <div className="ml-auto flex shrink-0 items-center gap-0.5 tabular-nums text-muted-foreground">
                    <span title={endTitleOf(entry)}>
                        {/* 基准时间就用 `endedAt` 自己：`useNow(false)` 不起定时器、`now` 是
                            「挂载那一刻」的值 —— 拿它判跨天，跨过零点后还在开着的页面会把
                            本该写「22:20」的写成「11-24 22:20」。 */}
                        {entry.turn?.endedAt === undefined ? '' : `结束于 ${formatClock(entry.turn.endedAt, entry.turn.endedAt)}`}
                    </span>
                </div>
            </div>
            {/* 失败不能只有一行灰红字（用户 2026-11-30：「本轮失联 · 5m23s · 7 次工具」看不出该干嘛）：
                失联 / 不明原因 / 报错统一补一张错误卡，能重试的直接给按钮。
                重试史**不进卡**（2026-12-06 用户裁）：那是过程，状态行已经实时说过；
                卡里只留「什么错 + 要不要重试」。 */}
            {failureCard && settle.tone === 'bad' && (
                <ErrorCard
                    message={settle.detail ?? settle.label}
                    {...(retryText === undefined ? {} : { action: <RetryButton roomId={roomId} text={retryText} /> })}
                />
            )}
            {showConclusion && (
                <div className="mt-1 max-h-72 overflow-auto rounded border border-border bg-muted/40 p-2 text-xs leading-5 whitespace-pre-wrap break-words select-text">
                    {conclusion}
                </div>
            )}
        </>
    );
}

function endTitleOf(entry: TimelineEntry): string | undefined {
    const endedAt = entry.turn?.endedAt;
    return endedAt === undefined ? undefined : `结束于 ${formatAtAbsolute(endedAt)}`;
}
