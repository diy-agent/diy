// GoUsageMeter —— opencode-go 套餐限额的三色条（5 小时 / 每周 / 每月）与发送前提示。
//
// 位置（#240 调研 §3.B / u241）：
//   · `ChatGoUsageMeter` —— 输入框底栏（紧挨模型 chip）与模型选择面板；
//   · `GoLimitNotice`   —— 输入框上方（`composerAbove`）：status=rate-limited 或 percent>=90 时出现，带 resetsAt。
//
// 色档走共享 `Progress` 的三档（DESIGN 状态色）：primary 常规 / amber 接近阈值 / destructive 超限。

import { TriangleAlert, X } from 'lucide-react';
import * as React from 'react';

import { Button, Progress } from '@diy-agent/ui-shadcn';

import type { GoLimitMeterPayload } from '@diy-agent/chat-transport-rpc';

import type { Chat } from '../model';
import {
    GO_WINDOWS,
    formatGoReset,
    goAccountOf,
    goAccountUsageOf,
    goLimitWarningOf,
    goMeterToneOf,
    useGoUsage,
} from '../goUsage';
import { useBotProfiles, useChats, useDefaultModelKey, useSessionModelOf } from '../store';

/** 当前房间**实际会发出去**的模型键（session 记的实际值 > 房间配置 > 全局缺省） */
function useEffectiveModelKeyOfChat(chatId: string): string {
    const chats = useChats();
    const profiles = useBotProfiles();
    const defaultKey = useDefaultModelKey();
    const actual = useSessionModelOf(chatId);
    if (actual !== '') return actual;
    const chat = chats.find((item) => item.id === chatId);
    const configured = profiles.find((item) => item.id === chat?.botId)?.modelKey?.trim() ?? '';
    return configured !== '' ? configured : (defaultKey ?? '');
}

const PROGRESS_TONE = {
    ok: 'primary',
    warn: 'amber',
    bad: 'destructive',
} as const;

function meterTitle(label: string, meter: GoLimitMeterPayload): string {
    const head = meter.status === 'rate-limited' ? '已用尽' : '已用';
    return `${label}：${String(meter.percent)}% ${head} · ${formatGoReset(meter.resetsAt)} 重置`;
}

/** 账号的三色条；账号不在快照里（或还没拉到）= 不画 */
export function GoUsageMeter({
    account,
    showRefresh = false,
}: {
    account: string | undefined;
    showRefresh?: boolean;
}) {
    const { snapshot, error, refresh } = useGoUsage();
    if (account === undefined) return null;
    const usage = goAccountUsageOf(snapshot, account);
    if (usage === undefined) return null;
    const meters = usage.meters;
    return (
        <span
            className="inline-flex items-center gap-2 text-xs text-muted-foreground"
            data-testid="go-usage-meter"
            title={usage.error === undefined ? `opencode-go 账号 ${account} 的套餐限额` : usage.error}
        >
            {GO_WINDOWS.map(({ key, label }) => {
                const meter = meters?.[key];
                return (
                    <span key={key} className="inline-flex items-center gap-1" title={meter === undefined ? `${label}：未知` : meterTitle(label, meter)}>
                        <span className="shrink-0">{label}</span>
                        <span className="inline-flex w-14 items-center">
                            {meter === undefined ? (
                                <span>—</span>
                            ) : (
                                <Progress
                                    value={meter.percent}
                                    tone={PROGRESS_TONE[goMeterToneOf(meter)]}
                                    aria-label={`${label}额度 ${String(meter.percent)}%`}
                                />
                            )}
                        </span>
                        <span className="w-8 shrink-0 tabular-nums">{meter === undefined ? '' : `${String(meter.percent)}%`}</span>
                    </span>
                );
            })}
            {usage.error === undefined ? null : (
                <span className="text-amber-600" title={usage.error}>
                    查不到
                </span>
            )}
            {error === undefined ? null : (
                <span className="text-destructive" title={error}>
                    读取失败
                </span>
            )}
            {showRefresh ? (
                <Button variant="ghost" size="xs" onClick={refresh}>
                    刷新
                </Button>
            ) : null}
        </span>
    );
}

/** 按房间的当前模型画限额条（模型不是 opencode-go = 不画） */
export function ChatGoUsageMeter({ chat, showRefresh = false }: { chat: Chat; showRefresh?: boolean }) {
    const modelKey = useEffectiveModelKeyOfChat(chat.id);
    const account = goAccountOf(modelKey);
    return <GoUsageMeter account={account} showRefresh={showRefresh} />;
}

/**
 * 输入框上方的发送前提示：该账号的 opencode-go 限额已用尽（rate-limited）或 >=90%。
 *
 * 只提醒、不拦发送（`percent` 的判定在 `goLimitWarningOf`）：客户端的快照最多 60s 旧，
 * 真被拒时错误话术里已经带上 limitName / resetsAt（见 agent/errors.ts）。
 */
/** 关闭记忆（localStorage）：值 = 被关掉的那条提示指纹（账号|窗口|状态|重置时刻） */
const GO_LIMIT_NOTICE_DISMISS_KEY = 'diy:go-limit-notice.dismissed';

function readDismissedNotice(): string {
    try {
        return localStorage.getItem(GO_LIMIT_NOTICE_DISMISS_KEY) ?? '';
    } catch {
        return '';
    }
}

function writeDismissedNotice(value: string): void {
    try {
        localStorage.setItem(GO_LIMIT_NOTICE_DISMISS_KEY, value);
    } catch {
        /* 存储不可用：本次会话仍关掉（组件 state） */
    }
}

export function GoLimitNotice({ chatId }: { chatId: string }) {
    const modelKey = useEffectiveModelKeyOfChat(chatId);
    const account = goAccountOf(modelKey);
    const { snapshot } = useGoUsage();
    const [dismissed, setDismissed] = React.useState(readDismissedNotice);
    const usage = goAccountUsageOf(snapshot, account);
    const warning = goLimitWarningOf(usage);
    if (warning === undefined || account === undefined) return null;
    // 指纹含 账号 / 窗口 / 状态 / 重置时刻：关掉后同一状态不再弹；
    // 升档（快满 → 已用尽）或换了窗口 / 重置后是新提示，会再出现。
    const noticeKey = `${account}|${warning.window}|${warning.status}|${warning.resetsAt}`;
    if (dismissed === noticeKey) return null;
    const reset = formatGoReset(warning.resetsAt);
    const lead =
        warning.status === 'rate-limited'
            ? '已用尽，现在发送会被上游 429'
            : '接近上限，可能很快被限流';
    return (
        <div
            role="alert"
            data-testid="go-limit-notice"
            className="mx-4 mb-2 flex items-start gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-xs text-amber-600"
        >
            <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1">
                opencode-go 账号 <span className="font-mono">{account}</span> 的{warning.label}额度已用{' '}
                <span className="tabular-nums">{warning.percent}%</span>（{lead}；预计 {reset} 重置）
            </span>
            <button
                type="button"
                data-testid="go-limit-notice-dismiss"
                aria-label="关闭额度提示"
                title="关闭这条提示（同一状态不再显示；额度用尽或重置后会再提醒）"
                className="-mr-0.5 shrink-0 rounded p-0.5 text-amber-600/80 hover:bg-amber-500/20 hover:text-amber-700"
                onClick={() => {
                    writeDismissedNotice(noticeKey);
                    setDismissed(noticeKey);
                }}
            >
                <X className="size-3.5" aria-hidden="true" />
            </button>
        </div>
    );
}
