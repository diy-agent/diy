// ErrorCard —— 时间线里的一轮失败（**卡片密度**，三密度里的主战场）。
//
// 为什么不是一句话：`message` 是翻译过的人话，用户看不出「谁的锅、要不要重试、原始错误长什么样」。
// 2026-11-30 的真实例子：网关 429 过载的 message 里连 "429" 都没有，界面只能把英文原文甩出来。
//
// 三层信息，默认只露前两层（第三层是「原始」开关）：
//   ① 一句人话（`message`，永远有）
//   ② 机器码 + 归因 + 可重试（`facts`，新数据；老数据没有就不画）
//   ③ 原始错误：type / message / stack / responseBody（折叠）
//
// 纪律：**「已自愈 / 进行中」不该走这里** —— 那不叫失败，别用 destructive 糊一脸
// （`retry` / `stall-retry` 那些走 notice，颜色按状态档位来）。

import * as React from 'react';
import { AlertTriangle } from 'lucide-react';

import type { ErrorFacts, TurnRetries } from '@diy-agent/chat-core';
import { Alert, AlertAction, AlertDescription, AlertTitle, Button } from '@diy-agent/ui-shadcn';

/** 归因 → 人话（和机器码并排显示，扫一眼就知道该找谁） */
const ORIGIN_LABEL: Record<ErrorFacts['origin'], string> = {
    network: '网络',
    gateway: '网关',
    provider: '上游',
    context: '上下文',
    app: '本地',
};

/**
 * 三档密度（同一套令牌，只是信息量与位置不同）：
 *   · `card`（缺省）：时间线里的一轮失败 —— 人话 + 机器码 + 归因 + 「原始」开关
 *   · `inline`：**整块区域**坏了但页面还能用（拉历史失败 / 订阅断）—— 一行，右侧带动作
 *   · `banner`：页面级阻塞（迁移失败 / 配置缺失）—— 待做，见账本 `error-card-rest`
 */
export type ErrorDensity = 'card' | 'inline';

export function ErrorCard({
    message,
    facts,
    modelKey,
    retries,
    density = 'card',
    action,
}: {
    message: string;
    facts?: ErrorFacts;
    /** 这一轮用的模型（排障时最常被问的一句是「哪个模型出的问题」） */
    modelKey?: string;
    /**
     * 这一轮重试过什么（2026-12-06）。
     *
     * 为什么要摊在卡上而不是只写「失败」：连着 5 次 `gateway/500` = 上游在炸，
     * 等就好；5 次 `rate-limit` = 额度/限流，该换模型；一次都没有 = 它压根没被重试
     * （未知错误 / 401），人点「重试」也没用。这三种人的下一步动作完全不同，
     * 不给这个列表，人只能靠猜。
     */
    retries?: TurnRetries;
    density?: ErrorDensity;
    /** 右侧动作（inline 密度的「重试」之类） */
    action?: React.ReactNode;
}) {
    const [open, setOpen] = React.useState(false);
    const raw = facts?.raw;
    const rawText = raw === undefined ? undefined : formatRaw(raw);

    // inline：一行，贴着它出问题的区域（border-b + 淡底），不抢视觉
    if (density === 'inline') {
        return (
            <div
                role="alert"
                className="flex items-start gap-2 border-b border-destructive/40 bg-destructive/15 px-3 py-1.5 text-sm text-destructive"
            >
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                <span className="min-w-0 flex-1 break-words">{message}</span>
                {action}
            </div>
        );
    }

    return (
        <Alert variant="destructive" className="my-1.5 items-start px-3 py-2">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
            <AlertTitle className="text-sm">{message}</AlertTitle>
            {/* 动作在右上角（官方 Alert 的 alert-action 槽）：可重试的失败把「重试」放这儿，
                人不用自己回去把上一条重打一遍 */}
            {action !== undefined && <AlertAction>{action}</AlertAction>}
            {/* 描述区用**满色**（以前 /90 在暗底上偏糊）；次要信息（可重试 / HTTP / 模型）走
                muted-foreground —— 这不是自己发明颜色，是 DESIGN.md §1 的两个语义角色 */}
            {facts !== undefined && (
                <AlertDescription className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-destructive">
                    <span className="rounded border border-destructive/50 bg-destructive/15 px-1.5 py-px font-mono">
                        {facts.code}
                    </span>
                    <span>{ORIGIN_LABEL[facts.origin]}</span>
                    <span className="text-muted-foreground">{facts.retryable ? '可重试' : '不值得重试'}</span>
                    {facts.httpStatus !== undefined && <span className="text-muted-foreground">HTTP {facts.httpStatus}</span>}
                    {modelKey !== undefined && modelKey !== '' && (
                        <span className="truncate font-mono text-muted-foreground">{modelKey}</span>
                    )}
                    {rawText !== undefined && (
                        // 不用 Collapsible：Base UI 的 Trigger 没有 asChild，按钮得自己切状态
                        <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            className="ml-auto h-5 px-1.5 text-[11px]"
                            onClick={() => setOpen((prev) => !prev)}
                        >
                            {open ? '收起' : '原始'}
                        </Button>
                    )}
                </AlertDescription>
            )}
            {retries !== undefined && retries.used > 0 && (
                // 重试史：一行一次，`第 N 次 · 原因 · 等多久`。用 appendix 而不是折叠区 ——
                // 5 行以内，且它正是「为什么失败」的答案，不该再点一次才看得见。
                <ul className="mt-1 space-y-0.5 text-xs text-muted-foreground">
                    {retries.items.map((item) => (
                        <li key={`${String(item.attempt)}-${item.code}`} className="flex items-center gap-1.5">
                            <span className="shrink-0 tabular-nums">
                                第 {item.attempt}/{item.max} 次
                            </span>
                            <span className="truncate">{item.reason}</span>
                            <span className="shrink-0 font-mono opacity-70">{item.code}</span>
                            {item.delayMs > 0 && (
                                <span className="shrink-0 tabular-nums opacity-70">
                                    等 {Math.round(item.delayMs / 1000)}s
                                </span>
                            )}
                        </li>
                    ))}
                </ul>
            )}
            {rawText !== undefined && open && (
                <pre className="col-span-full mt-1 max-h-56 overflow-auto rounded border border-destructive/25 bg-background/60 p-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-all">
                    {rawText}
                </pre>
            )}
        </Alert>
    );
}

/** 原始错误 → 可读文本（只留有用的字段，不 dump 整个对象） */
function formatRaw(raw: NonNullable<ErrorFacts['raw']>): string {
    return [
        raw.type === undefined ? undefined : `type: ${raw.type}`,
        `message: ${raw.message}`,
        raw.responseBody === undefined ? undefined : `responseBody: ${raw.responseBody}`,
        raw.stack === undefined ? undefined : `stack:\n${raw.stack}`,
    ]
        .filter((line): line is string => line !== undefined)
        .join('\n');
}
