// CacheChip —— 输入框底栏的「缓存还剩多久」chip（#240 调研 §6.2）。
//
// 数据：`chat.sessions` 的 `stats.cache`（后端按最近一条模型请求 + TTL 表算的，本地推算）。
// 三档（DESIGN 状态色）：ok = 常规（muted）/ warn = 临近过期（amber）/ bad = 已过期（destructive）。
// 点它打开同排的 ContextPanel（压缩入口）。
//
// 刷新：45s 一次 `actions.refreshSessions(chat.id)`（回包很小；页面隐藏时不打）；
// 本地每 30s 重算一次剩余分钟（不必等后端回包）。

import { Timer } from 'lucide-react';
import * as React from 'react';

import { moneyText } from '@diy-agent/chat-core';
import { Button } from '@diy-agent/ui-shadcn';

import type { CacheChipView } from '../cacheChip';
import { cacheChipViewOf } from '../cacheChip';
import type { Chat } from '../model';
import { actions, useSessionCacheOf } from '../store';

const REFRESH_MS = 45_000;
const TICK_MS = 30_000;

function chipTitleOf(view: CacheChipView): string {
    const head = `空闲 ${String(view.idleMin)} 分（TTL 估 ${String(view.ttlMin)} 分）`;
    if (view.tone === 'bad') {
        const mult =
            view.missMultiple === undefined
                ? ''
                : `（未命中约 ${String(Math.round(view.missMultiple))}× 输入价）`;
        const cost = view.missExtraCost === undefined ? '' : `，这份输入多花 ~${moneyText(view.missExtraCost)}`;
        return `${head} · 缓存已过期：下一轮未命中${mult}${cost}；点这里打开压缩面板`;
    }
    const note = view.tone === 'warn' ? '快过期了，下一轮可能命中很差' : '还在 TTL 内';
    return `${head} · ${note}；点这里打开压缩面板`;
}

export function CacheChip({ chat, onOpen }: { chat: Chat; onOpen?: () => void }) {
    const cache = useSessionCacheOf(chat.id);
    const [now, setNow] = React.useState(() => Date.now());
    React.useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), TICK_MS);
        return () => clearInterval(timer);
    }, []);
    React.useEffect(() => {
        // 挂载先拉一次：不一定有人开过 ContextPanel（那里才常规拉 sessions）
        actions.refreshSessions(chat.id);
        const timer = setInterval(() => {
            if (typeof document === 'undefined' || !document.hidden) actions.refreshSessions(chat.id);
        }, REFRESH_MS);
        return () => clearInterval(timer);
    }, [chat.id]);
    const view = cacheChipViewOf(cache, now);
    if (view === undefined) return null;
    const tone =
        view.tone === 'bad'
            ? 'text-destructive'
            : view.tone === 'warn'
              ? 'text-amber-600'
              : 'text-muted-foreground';
    return (
        <Button
            variant="ghost"
            size="xs"
            onClick={onOpen}
            title={chipTitleOf(view)}
            className={`gap-1 font-normal ${tone}`}
            data-testid="cache-chip"
        >
            <Timer className="size-3" aria-hidden="true" />
            {view.label}
        </Button>
    );
}
