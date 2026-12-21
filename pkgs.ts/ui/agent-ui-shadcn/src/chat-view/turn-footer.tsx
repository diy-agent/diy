// TurnFooter —— 轮次的**结算行**：这一轮干完了，结果怎么算。
//
// 分工（2026-12-09 重新划过一次，别并回去）：
//   · **运行中的状态行**由 `LiveStatusLine` 画，而它的宿主是**消息列表末尾那一条**
//     （timeline 里那条 `typing` 占位条目，见 `chat-core/timeline`）。以前它挂在
//     「本轮最后那条消息」底部 —— 没有内容时宿主是末尾占位条目、一有内容就换成正式回复，
//     于是同一行在一轮里要换两次宿主，有账本卡时正好夹在两种位置之间上下跳
//     （用户 2026-12-09：「状态栏会跳上跳下」）。现在**只有一个宿主**，位置固定。
//   · 这一行只画结束之后的事：`<状态图标>·3m12s·12.4k·$0.0031·2026-12-21 11:20`
//     （2026-12-21 紧凑化：去掉「完成」文字与 `tokens` 后缀，步数 / 工具次数 / 重试进悬停
//     title；结束时刻写完整年月日+时间），以及失败卡 / 结论正文那几个按钮。
//
// 数据全部来自服务端成对给出的 `turn.start` / `turn.end`（见 chat-core 的 `TurnSettlement`）：
// 前端自己不估开始时刻、不事后算耗时 —— 两处各算一次，界面上就会有两个时间。

import {
    settleCompactFactsOf,
    settleFactsOf,
    shouldOfferRetry,
    turnSettleOf,
    type TimelineEntry,
    type TurnSettle,
} from '@diy-agent/chat-core';
import * as React from 'react';

import { Button } from '@diy-agent/ui-shadcn';

import { CircleAlert, CircleCheck, CircleDot, CircleX, Code } from 'lucide-react';
import { formatAtAbsolute } from '../bot-avatar';
import { CopyButton } from '../copy-button';
import { MessageSourcePanel } from '../message-source-button';
import { useChatViewPorts } from './ports';

const TONE_CLASS: Record<'muted' | 'warn' | 'bad', string> = {
    muted: 'text-muted-foreground',
    warn: 'text-amber-500',
    // 自定义色板（red-400）在暗底上偏糊且不是 docs/standards/design.md 的状态色 —— 用语义变量
    bad: 'text-destructive',
};

/** 这一轮还在跑（还没结束）：状态行归 `LiveStatusLine`，结算行不出现 */
function isLiveOf(entry: TimelineEntry): boolean {
    return entry.streaming === true || entry.waiting === true;
}

/** 结算状态图标：完成 = 对勾圆；异常保留文字标签，图标只表色 */
function settleIconOf(settle: TurnSettle) {
    if (settle.tone === 'bad') return CircleX;
    if (settle.tone === 'warn') return CircleAlert;
    return settle.label === '完成' ? CircleCheck : CircleDot;
}

/** 正常完成只留图标（文字「完成」放 aria-label / title）；异常收尾仍显示标签文字 */
function showsSettleLabel(settle: TurnSettle): boolean {
    return !(settle.tone === 'muted' && settle.label === '完成');
}

export function TurnFooter({
    entry,
    chatId,
    retryText,
}: {
    entry: TimelineEntry;
    chatId: string;
    /** 这一轮人说的话：失败（失联 / 不明原因 / 报错）时卡上的「重试」重发它 */
    retryText?: string;
}) {
    const ports = useChatViewPorts();
    const RetryButton = ports.RetryButton;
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
    // 跨 bot 消息（u45）：不另加头部源码图标，底部这一颗改成看结构化源码（发给模型的信封）
    const source = entry.kind === 'assistant' ? ports.userMessageSource?.(entry) : undefined;
    const [showSource, setShowSource] = React.useState(false);

    // 还在跑、或者既没在跑也没有结算事实（老数据 / 快照重放）：这一行不出现 ——
    // 空行比假数据更吵
    if (live || settle === undefined) return null;

    const facts = settleFactsOf(entry.turn);
    const compactFacts = settleCompactFactsOf(entry.turn);
    const endedAt = entry.turn?.endedAt;
    const endedAtText = endedAt === undefined ? undefined : formatAtAbsolute(endedAt);
    // 可见行：`<图标>·2m16s·870k·$0.044·2026-12-21 11:20`；完整事实（步数 / 工具次数 / 重试）进悬停 title
    const compactTail = [...compactFacts, ...(endedAtText === undefined ? [] : [endedAtText])];
    const detailTitle = [
        settle.label,
        ...(settle.detail === undefined ? [] : [settle.detail]),
        ...facts,
        ...(endedAtText === undefined ? [] : [`结束于 ${endedAtText}`]),
    ].join(' · ');
    const SettleIcon = settleIconOf(settle);

    /*
     * 「重试」这一颗跟着**底行**走，不另起一张卡（2026-12-10 用户：失败与成功的底栏要同构，
     * 按钮位置固定放左边、文本放右边）。判据在 chat-core 的 `shouldOfferRetry`：
     * 额度不足 / 429 / 超窗这类「再点也一样」的错不给按钮。
     */
    const errorPart = entry.parts.find((part) => part.kind === 'error');
    const errorText = errorPart !== undefined && errorPart.kind === 'error' ? errorPart.message : '';
    // 只有**失败**的轮次才谈得上重试（成功轮也挂着就是纯噪音 —— 第一版漏了这个条件）
    const canRetry =
        settle.tone === 'bad' &&
        shouldOfferRetry(errorPart?.kind === 'error' ? errorPart.facts : undefined, errorText, retryText);

    return (
        <>
            {/*
             * 一条底行，成功与失败**同构**（用户 2026-12-10）：左边永远是按钮组、右边永远是文本。
             * 失败只是在这组里多一颗「重试」，位置不变 —— 之前失败会在下面再加一张错误卡，
             * 于是同一轮在两种结局下长得完全不一样。
             */}
            <div className="mt-2 flex items-center gap-2 border-t border-border pt-1.5 text-xs leading-4">
                <div className="flex shrink-0 items-center gap-0.5">
                    {canRetry && retryText !== undefined && RetryButton !== undefined && (
                        <RetryButton chatId={chatId} text={retryText} />
                    )}
                    {conclusion !== '' && (
                        <CopyButton
                            text={conclusion}
                            title="复制这一轮的结论正文"
                            className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                        />
                    )}
                    {source !== undefined ? (
                        <Button
                            variant="ghost"
                            size="icon-xs"
                            data-scroll-hold=""
                            onClick={() => setShowSource((value) => !value)}
                            title={showSource ? '看源码（发给模型的消息）（收起）' : '看源码（发给模型的消息）'}
                            aria-label="看源码（发给模型的消息）"
                            aria-expanded={showSource}
                            className="text-muted-foreground"
                        >
                            <Code className="size-3" />
                        </Button>
                    ) : (
                        conclusion !== '' && (
                            <Button
                                variant="ghost"
                                size="icon-xs"
                                data-scroll-hold=""
                                onClick={() => setShowConclusion((value) => !value)}
                                title={showConclusion ? '收起结论' : '看这一轮的结论正文'}
                                aria-label="看这一轮的结论正文"
                                aria-expanded={showConclusion}
                                className="text-muted-foreground"
                            >
                                <Code className="size-3" />
                            </Button>
                        )
                    )}
                </div>
                <div
                    className={`ml-auto flex min-w-0 items-center tabular-nums ${TONE_CLASS[settle.tone]}`}
                    title={detailTitle}
                >
                    <span
                        className={`inline-flex shrink-0 items-center ${settle.tone === 'muted' && settle.label === '完成' ? 'opacity-70' : ''}`}
                        role="img"
                        aria-label={settle.label}
                    >
                        <SettleIcon className="size-3" aria-hidden="true" />
                    </span>
                    {showsSettleLabel(settle) && <span className="ml-1 shrink-0">{settle.label}</span>}
                    {compactTail.length > 0 && (
                        <span className="truncate opacity-80">·{compactTail.join('·')}</span>
                    )}
                </div>
            </div>
            {showConclusion && (
                <div className="mt-1 max-h-72 overflow-auto rounded border border-border bg-muted/40 p-2 text-xs leading-5 whitespace-pre-wrap break-words select-text">
                    {conclusion}
                </div>
            )}
            {showSource && source !== undefined && <MessageSourcePanel source={source} />}
        </>
    );
}

