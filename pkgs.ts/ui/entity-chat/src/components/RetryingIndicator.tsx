// RetryingIndicator —— 「这一轮没出错、还在自己重试」的唯一表达。
//
// 用户 2026-12-06 的原话：
//   「重试策略可以指数退避策略重试 5 次，但需要显性化 UI 体现，比如『第 1 次重试...』这种，
//     并且显示特殊标志，代表并未出错退出，还在重试」
//
// 三条由此定下来的形态：
//
//   ① **它是「进行中」的颜色，不是「失败」的颜色**。用琥珀（`text-amber-500`，与
//      `TurnFooter` 的 warn 档同一支），不用 destructive：destructive 的意思是「这轮完了、
//      要你管」，而重试的语义恰好相反 —— 它自己还在动，人不用管。
//   ② **必须说第几次、为什么、还要等多久**。三个数各有各的用处：第几次 = 还要忍多久；
//      为什么 = 是不是我配错了（一直限流 ⇒ 换模型，一直 500 ⇒ 等上游）；
//      等多久 = 要不要现在走开去倒杯水。
//   ③ **秒数自走，不靠服务端每秒推**。服务端只在「开始重试」那一刻发一条事实
//      （`at` = 客户端收到的时刻，`delayMs` = 它要等多久），这里用本地时钟减 ——
//      网络抖动不会让倒计时忽快忽慢，也不会有每秒一条事件的成本。
//
// 与 `RunningIndicator` 的分工（别合并）：
//   · `RunningIndicator` 回答「在跑吗、卡没卡」（progress 事实：在等谁 / 多久没动）；
//   · 本组件回答「它正在第 N 次重来」（retry 事实）。
//   重试期间两者的时间尺度不同（一个按退避秒数走，一个按无产出时长走），
//   混进一个档位里就会出现「疑似卡住」与「正在重试」同时显示的自相矛盾。

import { RotateCw } from 'lucide-react';
import * as React from 'react';

import { retryCountdownText, retryLineOf, retryRemainMsOf, type TurnRetryState } from '@diy-agent/chat-core';

import { useNow } from './useNow';

export function RetryingIndicator({ retry }: { retry: TurnRetryState | undefined }) {
    // 只有真的要等才起定时器（超窗那条 `delayMs === 0` 不需要倒计时）
    const ticking = retry !== undefined && retry.delayMs > 0;
    const now = useNow(ticking);
    if (retry === undefined) return null;

    const remain = retryRemainMsOf(retry, now);
    // 文案只在 chat-core 拼一处（`retryLineOf`）：悬停的完整句与行内那三段用的是**同一份**，
    // 不各拼一遍 —— 各拼一遍的下场就是「行内说 上游服务端错误、悬停说 上游限流」那种漂移。
    const line = retryLineOf(retry, remain);
    const label = `第 ${String(retry.attempt)}/${String(retry.max)} 次重试`;

    return (
        <span
            className="inline-flex min-w-0 items-center gap-1.5 text-xs text-amber-500"
            // 悬停加机器码与总等待（底行只有一格宽，这两样塞不进正文）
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
