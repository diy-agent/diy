// WorkerView.tsx —— 中间对话区的 worker 会话视图（批 15 / u63）。
//
// 点左栏 Work 卡片里带 worker 的 WorkItem（或侧栏蜂窝绿格）→ 中间对话区切到这里，
// 展示该 worker session 的会话内容（只读，读 `diy.chat.history(sessionId)`）。
// 顶部「← 返回 dir bot 会话」/ 左栏顶部的 dir bot 头像入口都能回到管理者会话。

import * as React from 'react';

import { Button } from '@diy-agent/ui-shadcn';
import { diy } from '@diy-agent/entity-chat';

import { leaseStatusLabel, type WorkerTarget } from './BotSideColumn';

function fmtTime(at: unknown): string {
    if (typeof at !== 'number') return '';
    const d = new Date(at);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

type HistoryState = {
    items: Array<Record<string, unknown>>;
    total?: number;
    hasMore?: boolean;
};

export function WorkerConversationView({
    target,
    onBack,
}: {
    target: WorkerTarget;
    onBack: () => void;
}): React.JSX.Element {
    const sessionId = target.sessionId;
    const [state, setState] = React.useState<HistoryState | null>(null);
    const [error, setError] = React.useState<string | null>(null);
    const [tick, setTick] = React.useState(0);
    const active = target.lease.status === 'active';

    React.useEffect(() => {
        if (sessionId === '') return;
        let alive = true;
        setState(null);
        setError(null);
        void diy.chat
            .history(sessionId, 100)
            .then((res) => {
                if (alive) setState(res as unknown as HistoryState);
            })
            .catch((cause: unknown) => {
                if (alive) setError(cause instanceof Error ? cause.message : String(cause));
            });
        return () => {
            alive = false;
        };
    }, [sessionId, tick]);

    const items = state?.items ?? [];
    return (
        <div className="flex h-full min-h-0 min-w-0 flex-col" data-worker-conversation>
            <div
                className="flex min-w-0 flex-wrap items-center gap-2 border-b border-border px-3 py-1.5 text-xs"
                data-worker-header
            >
                <Button
                    size="xs"
                    variant="outline"
                    data-worker-back
                    title="回到 dir bot 管理者会话"
                    onClick={onBack}
                >
                    ← 返回 dir bot 会话
                </Button>
                <span className="shrink-0 text-sm font-medium">worker 会话</span>
                <span className="min-w-0 truncate text-muted-foreground">
                    {target.workTitle} / {target.workitemLabel}
                </span>
                <span
                    className={`shrink-0 rounded-full border px-1.5 ${
                        active ? 'border-emerald-600/50 text-emerald-500' : 'border-border text-muted-foreground'
                    }`}
                >
                    {active ? '●' : '○'} {leaseStatusLabel(target.lease.status)}
                </span>
                <span className="shrink-0 text-muted-foreground">token {target.lease.fencingToken ?? '?'}</span>
                <Button size="xs" variant="ghost" className="ml-auto" onClick={() => setTick((n) => n + 1)}>
                    刷新
                </Button>
                <span className="w-full break-all text-muted-foreground">session {sessionId}</span>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-3 text-xs" data-worker-messages>
                {error !== null ? <div className="text-destructive">读取会话失败：{error}</div> : null}
                {state === null && error === null ? <div className="text-muted-foreground">加载中…</div> : null}
                {state !== null && items.length === 0 ? (
                    <div className="text-muted-foreground">（这个 worker session 没有消息）</div>
                ) : null}
                {[...items].reverse().map((item, index) => {
                    const data = item['data'] as Record<string, unknown> | undefined;
                    const author = item['author'] as { name?: string; role?: string } | undefined;
                    const text = typeof data?.['text'] === 'string' ? (data['text'] as string) : '';
                    if (text === '') return null;
                    const role = author?.role === 'human' ? '我' : (author?.name ?? (author?.role === 'bot' ? 'worker' : (author?.role ?? 'worker')));
                    return (
                        <div key={`${String(item['id'] ?? index)}`} className="mb-2" data-worker-msg>
                            <div className="text-xs text-muted-foreground">
                                {role} · {fmtTime(item['at'])}
                            </div>
                            <div className="mt-0.5 whitespace-pre-wrap break-words rounded-md border border-border bg-background/60 px-2 py-1">
                                {text}
                            </div>
                        </div>
                    );
                })}
            </div>
        </div>
    );
}
