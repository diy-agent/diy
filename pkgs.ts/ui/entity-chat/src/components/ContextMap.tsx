// ContextMap —— 「这台 bot 的上下文里还剩什么」的地图（侧栏/对话区顶部常驻）。
//
// 为什么要它（2026-11-30 用户选型）：压缩现在是**事件**（发生一次，留一句话），
// 但人真正想知道的是**状态**：这会儿上下文里保留了多少、历史上压掉了多少、离窗口还有多远。
// 事件要翻日志，状态可以一直摆在眼前。
//
// 两个维度分开画，不混：
//   · 条数条（横向）：保留 entries 条 / 已压缩 collapsed 条 —— 「压掉了多少历史」
//   · token 文本：tokens / windowTokens —— 「还能装多少」
// 混成一条会骗人：291 条可能只占 5% token，也可能占 50%。
//
// 数据全是现成的（`SessionInfo.stats`：entries / collapsed / tokens / windowTokens /
// compactions），不需要新增 RPC。

import * as React from 'react';

import type { SessionInfo } from '@diy-agent/chat-core';

/** 12000 → 12k；1200000 → 1.2M */
function tokens(n: number): string {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
    return String(n);
}

/**
 * @param sessions 房间里的会话（`chat.sessions` / Surface 已有一份）
 * @param compact 手动压缩入口；不传就不显示按钮（只读场景）
 */
export function ContextMap({
    sessions,
    onCompact,
}: {
    sessions: readonly SessionInfo[];
    /** 手动压缩（逐个 bot）；不传就不显示压缩按钮 */
    onCompact?: ((botId: string) => void) | undefined;
}): React.ReactElement | null {
    const rows = sessions.filter((session) => session.stats.entries > 0 || session.stats.collapsed > 0);
    if (rows.length === 0) return null;

    return (
        <div className="mx-3 mt-2 rounded-lg border border-border bg-muted/30 px-3 py-2">
            <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-muted-foreground">上下文地图</span>
            </div>
            {rows.map((session) => {
                const { entries, collapsed, tokens: used, windowTokens, compactions, turnFrom, turnTo } = session.stats;
                const total = entries + collapsed;
                // 保留段至少给 4% 宽度，否则「只压过 1 条」时它细得看不见
                const kept = total === 0 ? 100 : Math.max(4, (entries / total) * 100);
                const ratio = windowTokens === undefined || windowTokens === 0 ? null : used / windowTokens;
                return (
                    <div key={session.botId} className="group relative mt-2">
                        <div className="flex items-center gap-2">
                            <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{session.name}</span>
                            <span className="shrink-0 text-xs text-muted-foreground">
                                {ratio === null ? `${tokens(used)} tok` : `${Math.round(ratio * 100)}%`}
                            </span>
                        </div>
                        <div
                            className="mt-1 flex h-2 overflow-hidden rounded-full bg-muted"
                            title={`保留 ${String(entries)} 条 · 已压缩 ${String(collapsed)} 条（${String(compactions)} 次）`}
                        >
                            <div className="bg-muted-foreground/30" style={{ width: `${String(100 - kept)}%` }} />
                            <div className="bg-primary/60" style={{ width: `${String(kept)}%` }} />
                        </div>
                        <div className="mt-1 flex items-center justify-between text-xs text-muted-foreground">
                            <span>
                                {turnFrom === undefined || turnTo === undefined
                                    ? `当前 ${entries} 条消息`
                                    : `第 ${turnFrom}~${turnTo} 轮 · ${entries} 条消息`}
                            </span>
                            <span>
                                {tokens(used)}
                                {windowTokens === undefined ? '' : ` / ${tokens(windowTokens)}`}
                            </span>
                        </div>
                        {/* hover 才浮出来：平时只占一条，鼠标上来才给细节 + 压缩入口 */}
                        {/*
                         * 面板要能点：外层不能用 pointer-events-none（那会让鼠标移到面板上时
                         * hover 落到下面的元素、group-hover 失效 → 面板闪一下就没）。
                         * 与触发条之间的 4px 空隙也用 padding（pt-1）撑，而不是 margin ——
                         * margin 那一段不属于 group，鼠标穿过去同样会丢 hover。
                         */}
                        <div className="absolute right-0 top-full z-20 hidden pt-1 group-hover:block">
                            <div className="w-64 rounded-lg border border-border bg-popover p-3 text-xs shadow-md">
                            <div className="font-medium text-foreground">{session.name}</div>
                            <dl className="mt-1.5 space-y-1 text-muted-foreground">
                                <div className="flex justify-between">
                                    <dt>在上下文里</dt>
                                    <dd>
                                        {turnFrom === undefined || turnTo === undefined
                                            ? `${entries} 条消息`
                                            : `第 ${turnFrom}~${turnTo} 轮（${entries} 条消息）`}
                                    </dd>
                                </div>
                                <div className="flex justify-between">
                                    <dt>更早的</dt>
                                    <dd>
                                        已压缩 {collapsed} 条（累计 {compactions} 次）
                                    </dd>
                                </div>
                                <div className="flex justify-between">
                                    <dt>窗口</dt>
                                    <dd>{windowTokens === undefined ? '未知' : tokens(windowTokens)}</dd>
                                </div>
                            </dl>
                            {onCompact !== undefined && (
                                <button
                                    type="button"
                                    onClick={() => onCompact(session.botId)}
                                    className="mt-2 w-full rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-accent"
                                >
                                    手动压缩
                                </button>
                            )}
                            </div>
                        </div>
                    </div>
                );
            })}
        </div>
    );
}
