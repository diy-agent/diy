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
//
// **不列重试史**（2026-12-06 用户裁，试过一版又删了）：重试是过程，不是这次失败的组成部分。
// 卡上写「第 1/5 次 · 2s / 第 2/5 次 · 4s …」五行，人真正要看的（一句人话、什么错、要不要重试）
// 被顶到看不见。过程已经由轮次底行那一行实时说过（「第 2/5 次重试 · 上游服务端错误 · 3s 后」），
// 结束后也不该再翻出来复盘 —— 想知道几次，看结算行的「重试 N 次」就够。
// 仍留在数据里（`turn_settlements.retries`）：它是「这轮为什么花了 3 分钟」的答案，
// 只是不该出现在**错误卡**这一屏。

import * as React from 'react';
import { AlertTriangle } from 'lucide-react';

import type { ErrorFacts } from '@diy-agent/chat-core';
import { Alert, AlertAction, AlertDescription, AlertTitle, Button } from '@diy-agent/ui-shadcn';

import { modelConfig } from '../modelConfig';
import { useProviders } from '../store';

/** 归因 → 人话（和机器码并排显示，扫一眼就知道该找谁） */
/** 归因的中文标签（系统行摘要也要用：「系统: 网关」比「系统: bot」有信息量） */
export const ORIGIN_LABEL: Record<ErrorFacts['origin'], string> = {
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

/**
 * 模型不可用（未启用 / 目录里没有）时的动作：去模型设置页 + 一键启用。
 *
 * 启用 = 重写这家 provider 的 `filter.exclude`（与模型面板的开关同一套写面）：把目标从排除名单里拿掉、
 * 其余保持原状。写成功后 `modelConfig.saveProvider` 会刷新目录，错卡上的按钮变成「已启用」。
 */
function ModelUnavailableActions({
    model,
    onOpenModelSettings,
}: {
    model: NonNullable<ErrorFacts['model']>;
    onOpenModelSettings?: () => void;
}) {
    const providers = useProviders();
    const [saving, setSaving] = React.useState(false);
    const [done, setDone] = React.useState(false);
    const [error, setError] = React.useState<string>();
    const provider = providers.find((item) => item.id === model.providerId);
    const enabled = provider?.models.find((item) => item.id === model.modelId)?.enabled ?? false;

    const enable = async (): Promise<void> => {
        if (provider === undefined || saving) return;
        setSaving(true);
        setError(undefined);
        try {
            const nextEnabled = new Set(provider.models.filter((item) => item.enabled ?? true).map((item) => item.id));
            nextEnabled.add(model.modelId);
            const excluded = provider.models.map((item) => item.id).filter((id) => !nextEnabled.has(id));
            await modelConfig.saveProvider({
                providerId: provider.id,
                filter: { include: null, exclude: excluded.length === 0 ? null : excluded },
            });
            setDone(true);
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : String(cause));
        }
        setSaving(false);
    };

    const linkClass = 'text-xs underline underline-offset-2 text-muted-foreground hover:text-foreground';
    return (
        <div className="col-span-full mt-1 flex flex-wrap items-center gap-2">
            {model.reason === 'disabled' ? (
                <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={saving || done || enabled || provider === undefined}
                    onClick={() => void enable()}
                >
                    {done || enabled ? '已启用' : saving ? '启用中…' : '启用'}
                </Button>
            ) : null}
            {onOpenModelSettings === undefined ? (
                <a href="/settings/model" className={linkClass}>
                    模型设置
                </a>
            ) : (
                <button type="button" onClick={onOpenModelSettings} className={linkClass}>
                    模型设置
                </button>
            )}
            {error === undefined ? null : <span className="truncate text-xs text-destructive">{error}</span>}
        </div>
    );
}

export function ErrorCard({
    message,
    facts,
    modelKey,
    density = 'card',
    action,
    onOpenModelSettings,
}: {
    message: string;
    facts?: ErrorFacts;
    /** 这一轮用的模型（排障时最常被问的一句是「哪个模型出的问题」） */
    modelKey?: string;
    density?: ErrorDensity;
    /** 右侧动作（inline 密度的「重试」之类） */
    action?: React.ReactNode;
    /** 打开宿主的「设置 → 模型」页（不给则错卡上的「模型设置」退化成裸链接） */
    onOpenModelSettings?: () => void;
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
                muted-foreground —— 这不是自己发明颜色，是 docs/standards/design.md §1 的两个语义角色 */}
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
            {facts?.model !== undefined && (
                <ModelUnavailableActions
                    model={facts.model}
                    {...(onOpenModelSettings === undefined ? {} : { onOpenModelSettings })}
                />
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
