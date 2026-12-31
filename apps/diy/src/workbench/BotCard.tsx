// BotCard.tsx —— 工作视图里的「bot 卡片」（dir bot 与 worker 子 bot **同构**）。
//
// 用户 2026-12-28/30：执行者别塞在 Work 卡里当文字块；Work 卡最上面显示 worker 头像 + number + 状态；
// 头像用圆形 + **上下文 window 的半圆环**（所有 bot 头像同一份：entity-chat 的 ContextWindowArc），
// 再带缓存 + 模型（像输入框底栏那一行）。
//
// 2026-12-30 晚：头像外面那圈**实心状态圈**去掉 —— 头像的状态靠「自己闪烁」（running 动效）+
// 头像颜色（error 红）/ 未开工虚线环表达；窗口环 = 上下文 window 数据。状态口径统一走 botState.ts。

import { Timer } from 'lucide-react';
import * as React from 'react';

import {
    BOT_STATE_DASHED_RING,
    BotAvatar,
    ContextWindowArc,
    ModelChip,
    botStateMotionClass,
    botStatePings,
    cacheChipViewOf,
    useSessionCacheOf,
    useSessionModelOf,
    useSessionWindowRatio,
    useStatusMotion,
    windowRatioTitleOf,
    type BotState,
} from '@diy-agent/entity-chat';

const TICK_MS = 30_000;

export type BotCardAuthor = { id: string; name: string; color: string; role: 'bot' | 'human' | 'system' };

/** bot 卡片状态 = 共享的 BotState（与导航栏蜂窝同一套五态 / 同一套颜色与动效，见 entity-chat 的 botState.ts） */
export type BotCardState = BotState;

/** 模型 + 缓存（窗口占用走共享的 `useSessionWindowRatio`）。缓存剩余时间每 30s 重算一次 */
function useModelAndCache(chatId: string): {
    modelKey: string;
    cacheLabel: string | undefined;
    cacheTone: 'ok' | 'warn' | 'bad';
} {
    const modelKey = useSessionModelOf(chatId);
    const cache = useSessionCacheOf(chatId);
    const [now, setNow] = React.useState(() => Date.now());
    React.useEffect(() => {
        const tick = setInterval(() => setNow(Date.now()), TICK_MS);
        return () => clearInterval(tick);
    }, []);
    const view = cacheChipViewOf(cache, now);
    return { modelKey, cacheLabel: view?.label, cacheTone: view?.tone ?? 'ok' };
}

/**
 * 圆形头像 + **上半圆的上下文 window 环**（共享 `ContextWindowArc`）。
 * - 状态：running 时头像自己闪（statusMotion 那份偏好：呼吸 / 旋转 / 扩散）；
 * - 没派 bot（unstarted）：头像虚线环；error 时头像图标取 destructive 色。
 */
function AvatarWithWindow({
    author,
    chatId,
    size,
    state,
}: {
    author: BotCardAuthor;
    chatId: string;
    size: number;
    state?: BotCardState;
}) {
    const window = useSessionWindowRatio(chatId);
    const motion = useStatusMotion();
    const motionClass = state === undefined ? '' : botStateMotionClass(state, motion);
    const pings = state !== undefined && botStatePings(state, motion);
    const box = size + 8;
    const pct = window.ratio === undefined ? undefined : Math.round(window.ratio * 100);
    const title = windowRatioTitleOf(window);
    return (
        <span
            className={`relative inline-flex shrink-0 items-center justify-center ${motionClass}`}
            style={{ width: box, height: box }}
            title={title}
            data-bot-window={pct === undefined ? '' : String(pct)}
        >
            <ContextWindowArc ratio={window.ratio} box={box} />
            {/* 头像不带 bot 颜色（统一中性 token）；error 时取破坏色 —— 2026-12-30 用户：别五颜六色 */}
            <BotAvatar
                author={{ ...author, color: state === 'error' ? 'var(--destructive)' : 'var(--muted-foreground)' }}
                chatId={chatId}
                size={size}
            />
            {state === 'unstarted' ? (
                <span
                    aria-hidden="true"
                    data-bot-avatar-ring="unstarted"
                    className={`pointer-events-none absolute rounded-full ${BOT_STATE_DASHED_RING}`}
                    style={{ inset: 3 }}
                />
            ) : null}
            {pings ? (
                <span
                    aria-hidden="true"
                    className="pointer-events-none absolute animate-ping rounded-full bg-emerald-500/40"
                    style={{ inset: 3 }}
                />
            ) : null}
        </span>
    );
}

/**
 * 工作视图的 bot 卡片：头像（圆 + 上下文 window 半圆环）· 名字 · 模型 · 缓存。
 *
 * `kind='dir'` = 主 bot（项目房）；`kind='worker'` = 子 bot（worker 会话）。
 * 两个用同一份组件 —— 格式同构。
 */
export function BotCard({
    kind,
    chatId,
    name,
    author,
    running = false,
    broken = false,
    active = false,
    title,
    onClick,
    dataAttrs,
    embedded = false,
    placeholder = false,
    state,
}: {
    kind: 'dir' | 'worker';
    /** 会话 id（拉 `chat.sessions` 用）：dir bot = 项目房；worker = 它的 sessionId */
    chatId: string;
    name: string;
    author: BotCardAuthor;
    running?: boolean;
    broken?: boolean;
    /** 当前选中的就是这张卡片（工作视图里同时只有一个 bot 被选中） */
    active?: boolean;
    /**
     * 嵌在别的卡片里（Work 卡的顶部 worker 行）：**不要自己的边框 / 圆角** ——
     * 2026-12-30 用户：bot 卡片 + work 卡片是一个整体，不要分成两个框分别选中。
     */
    embedded?: boolean;
    /** 占位卡（没派 bot）：头像虚线环（= unstarted） */
    placeholder?: boolean;
    /** 状态（与导航栏蜂窝同五态）；不给时按 placeholder / broken / running 推 */
    state?: BotCardState;
    title?: string;
    onClick?: () => void;
    dataAttrs?: Record<string, string>;
}): React.JSX.Element {
    const { modelKey, cacheLabel, cacheTone } = useModelAndCache(chatId);
    const cacheToneClass =
        cacheTone === 'bad' ? 'text-destructive' : cacheTone === 'warn' ? 'text-amber-600' : 'text-muted-foreground';
    const resolvedState: BotCardState | undefined =
        state ?? (placeholder ? 'unstarted' : broken ? 'error' : running ? 'running' : undefined);
    const body = (
        <>
            <AvatarWithWindow author={author} chatId={chatId} size={22} state={resolvedState} />
            <span className="min-w-0 flex-1 truncate font-medium">{name}</span>
            {modelKey === '' ? null : <ModelChip readonly value={modelKey} />}
            {cacheLabel === undefined ? null : (
                <span
                    className={`inline-flex shrink-0 items-center gap-1 ${cacheToneClass}`}
                    title="输入缓存剩余时间（TTL 估算）"
                    data-bot-cache
                >
                    <Timer className="size-3" aria-hidden="true" />
                    {cacheLabel}
                </span>
            )}
        </>
    );
    // `w-full`：**整个横条**都是点击/选中区（以前按钮随内容宽，只有左边有内容的区域点得到）—— 2026-12-30 用户
    const cls = embedded
        ? 'flex w-full min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 rounded-t-md px-2 py-1.5 text-left hover:bg-accent'
        : `flex w-full min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 rounded-md border px-2 py-1 text-left hover:bg-accent ${
              active ? 'border-sky-400 bg-sky-500/10' : 'border-border'
          }`;
    const attrs = {
        'data-bot-card': kind,
        ...(resolvedState === undefined ? {} : { 'data-bot-card-state': resolvedState }),
        ...(dataAttrs ?? {}),
    };
    if (onClick === undefined) {
        return (
            <div {...attrs} className={cls} title={title}>
                {body}
            </div>
        );
    }
    return (
        <button type="button" {...attrs} className={cls} title={title} onClick={onClick}>
            {body}
        </button>
    );
}
