// live-status.tsx —— 运行中那一条状态行（批 22 / u72：从 entity-chat 原样提取到共享 chat-view，单一实现）。
//
// 「这一轮正在跑」的唯一表达：在跑吗 / 跑得怎么样 / 已用多久 / 本轮花了多少。
// 它挂在**本轮末尾 typing 条目的上方（输入框上沿专条）**，位置在一轮内固定不动；
// 结算行（TurnFooter）只在结束后出现。
//
// 事实由宿主用 props 注入（域 store 的订阅留在各自的薄包装里）：
//   · progress：progress 事件的事实（在等谁 / 多久没动 / 有没有心跳；结构与 chat-core BotProgress 同形）
//   · retry：retry 事件的事实（第 N/M 次重试 · 为什么 · 还剩多久）—— 没有重试就传 undefined
//
// 秒数只在右侧说一遍：「执行中」四个字不带秒 —— 两个计时器同时跑，用户看到的就是同一件事跳两个数字
//（2026-12-09 实测）。

import {
    elapsedText,
    isRetryingAt,
    liveUsageFactsOf,
    progressLineOf,
    retryCountdownText,
    retryLineOf,
    retryRemainMsOf,
    type BotProgress,
    type TimelineEntry,
    type TurnRetryState,
} from '@diy-agent/chat-core';
import { Loader2, RotateCw, Square } from 'lucide-react';
import * as React from 'react';

import { Button } from '@diy-agent/ui-shadcn';

/** 悬停用的绝对时刻（本地时区，精确到分钟）—— 与 entity-chat model.ts 的 formatAtAbsolute 同口径 */
function formatAtAbsolute(at: number | undefined): string | undefined {
    if (at === undefined) return undefined;
    const date = new Date(at);
    const pad = (n: number): string => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 每秒一次的本地时钟，只在真需要它时跑（active=false 不起定时器） */
export function useNow(active: boolean): number {
    const [now, setNow] = React.useState(() => Date.now());
    React.useEffect(() => {
        if (!active) return;
        setNow(Date.now());
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
    }, [active]);
    return now;
}

/** 多少秒没有任何产出就报一声。比看门狗的 30 分钟早得多 —— 这条是给人看的，不是判定 */
const STUCK_AFTER_SECONDS = 180;

export function stuckHintOf(elapsed: number | undefined, stallable?: boolean): string | undefined {
    if (stallable !== true) return undefined;
    if (elapsed === undefined || elapsed < STUCK_AFTER_SECONDS) return undefined;
    return '疑似卡住 · 可中止';
}

export function runningLineOf(progress: BotProgress | undefined, now: number, name?: string): string {
    const who = name === undefined || name === '' ? '' : `${name} `;
    return progress !== undefined ? `${who}${progressLineOf(progress, now)}` : `${who}执行中`;
}

function useElapsedSeconds(since: number | undefined): number | undefined {
    const [elapsed, setElapsed] = React.useState<number | undefined>(undefined);

    React.useEffect(() => {
        if (since === undefined) {
            setElapsed(undefined);
            return;
        }
        const tick = (): void => setElapsed(Math.max(0, Math.floor((Date.now() - since) / 1000)));
        tick();
        const timer = setInterval(tick, 1000);
        return () => clearInterval(timer);
    }, [since]);

    return since === undefined ? undefined : elapsed;
}

export function RunningIndicator({
    name,
    progress,
    since,
    stallable,
}: {
    name?: string;
    /** progress 事件的事实（缺省 = 刚刷新 / 还没到第一条 tick：只显示「执行中」） */
    progress?: BotProgress;
    /** 没有 progress 时的兜底秒数起点 */
    since?: number;
    stallable?: boolean;
}): React.JSX.Element {
    const now = useNow(progress !== undefined);
    const elapsed = useElapsedSeconds(progress === undefined ? since : undefined);
    const line = runningLineOf(progress, now, name);
    const color = progress?.stage === 'stalled' ? 'var(--destructive, #dc2626)' : undefined;
    const hint = progress === undefined ? stuckHintOf(elapsed, stallable) : undefined;

    return (
        <span
            style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 8,
                fontSize: 13,
                opacity: 0.72,
                ...(color === undefined ? {} : { color }),
            }}
        >
            <span
                aria-hidden="true"
                style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 8 }}
            >
                <Loader2 className="size-3 animate-spin" />
                <span>{line}</span>
            </span>
            {hint === undefined ? null : (
                <span role="status" style={{ color: '#b45309', fontWeight: 500 }}>
                    · {hint}
                </span>
            )}
        </span>
    );
}

export function RetryingIndicator({ retry }: { retry: TurnRetryState | undefined }): React.JSX.Element | null {
    const ticking = retry !== undefined && retry.delayMs > 0;
    const now = useNow(ticking);
    if (retry === undefined) return null;

    const remain = retryRemainMsOf(retry, now);
    const line = retryLineOf(retry, remain);
    const label = `第 ${String(retry.attempt)}/${String(retry.max)} 次重试`;

    return (
        <span
            className="inline-flex min-w-0 items-center gap-1.5 text-xs text-amber-500"
            title={`${line}（${retry.code}）${retry.delayMs > 0 ? ` · 共等 ${String(Math.round(retry.delayMs / 1000))}s` : ''}`}
            aria-live="polite"
            data-retrying={retry.code}
        >
            <RotateCw className="size-3 shrink-0 animate-spin" aria-hidden="true" />
            <span className="shrink-0">{label}</span>
            <span className="truncate opacity-80">· {retry.reason}</span>
            {retry.delayMs > 0 && (
                <span className="shrink-0 tabular-nums opacity-80">· {retryCountdownText(remain)} 后</span>
            )}
        </span>
    );
}

export function LiveStatusLine({
    entry,
    name,
    onStopBot,
    progress,
    retry,
}: {
    entry: TimelineEntry;
    chatId?: string;
    /** 多成员的房间：在「执行中」前面写清楚是谁（单 bot 房间可以不传） */
    name?: string;
    /** 停这个成员（只有 live 时有意义：单停在这一行，全停在 composer 底栏） */
    onStopBot?: (botId: string) => void;
    progress?: BotProgress;
    retry?: TurnRetryState;
}): React.JSX.Element {
    const startedAt = entry.turn?.startedAt ?? entry.at;
    const now = useNow(true);
    const retrying = isRetryingAt(retry, now);
    const liveFacts = liveUsageFactsOf(entry.turn);

    return (
        <div className="flex items-center justify-between gap-3 text-xs leading-4 text-muted-foreground">
            <div className="flex min-w-0 items-center gap-1.5">
                {onStopBot !== undefined && entry.author !== undefined && (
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
                    <RunningIndicator
                        {...(progress === undefined ? {} : { progress })}
                        since={startedAt}
                        stallable
                        {...(name === undefined ? {} : { name })}
                    />
                )}
            </div>
            <div className="ml-auto flex shrink-0 items-center gap-0.5 tabular-nums" aria-hidden="true">
                <span title={titleOf(entry, startedAt)}>
                    {`已用 ${elapsedText(Math.max(0, now - startedAt))}${liveFacts.length === 0 ? '' : ` · ${liveFacts.join(' · ')}`}`}
                </span>
            </div>
        </div>
    );
}

function titleOf(entry: TimelineEntry, startedAt: number): string {
    return `这一轮开始于 ${formatAtAbsolute(startedAt)}${entry.turn?.modelKey === undefined ? '' : ` · 模型 ${entry.turn.modelKey}`}`;
}
