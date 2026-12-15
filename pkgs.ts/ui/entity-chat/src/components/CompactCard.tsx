// CompactCard —— 压缩两态的卡片：**请求 / 自查指令**（「要开始压缩了」）与**结论**（压完了）。
//
// 为什么是普通消息卡而不是进度条（2026-12-01 用户拍板，##58）：点「压缩」只是发一条
// 给 bot 的指令，**不跑任何代码、没有状态机** —— 所以它长得像一条普通系统消息
// （点开能看指令原文），而不是 pending → done 的状态条。
//
// 2026-12-02 用户口径「卡片文字喧宾夺主，统计降级」：**默认收起统计** ——
//   收起态只留主信息（状态 + 折叠条数；失败单独标出），
//   前后条数 / 字符数 / 摘要字数等统计全部进展开层，且用 60% 淡色（三级色层次：
//   主信息 foreground → 关键量 muted-foreground → 统计 muted-foreground/60）。

import { ChevronRight, Scissors } from 'lucide-react';
import * as React from 'react';

import type { CompactNotice } from '@diy-agent/chat-core';
import { Button } from '@diy-agent/ui-shadcn';

function fmt(value: number): string {
    return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}

/** 点「压缩」落下的那条普通消息：收起只有一行标题；保留轮数与指令原文进展开层 */
export function CompactRequestCard({ notice, text }: { notice: Extract<CompactNotice, { kind: 'request' }>; text: string }) {
    const [open, setOpen] = React.useState(false);
    return (
        <div className="my-1.5 rounded-md border border-border bg-card text-xs leading-5">
            <Button
                variant="ghost"
                size="sm"
                type="button"
                onClick={() => setOpen((value) => !value)}
                aria-expanded={open}
                className="h-auto w-full justify-start gap-1.5 px-2 py-1 text-left"
            >
                <ChevronRight
                    className={`size-3 shrink-0 text-muted-foreground transition-transform ${open ? 'rotate-90' : ''}`}
                />
                <Scissors className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                {/* 两种模式时序不同（2026-12-02）：摘要是「要开始了」，无摘要是「已经压完了」*/}
                <span className="font-medium">{notice.summarize === false ? '压缩完成（未摘要）' : '要开始压缩了'}</span>
            </Button>
            {open && (
                <div className="border-t border-border/50 px-2 py-1.5">
                    <div className="mb-1 text-muted-foreground/60">
                        {notice.keepTurns === 0 ? '保留 0 轮（压到头）' : `保留最近 ${notice.keepTurns} 轮`}
                        {notice.summarize === false ? ' · 自查指令' : ' · 检查点模板'}
                    </div>
                    <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded bg-foreground/5 px-2 py-1 font-mono text-xs leading-4">
                        {text}
                    </pre>
                </div>
            )}
        </div>
    );
}

/** bot 调完 compress 落盘后的结论卡：收起只有「压缩完成 · 折叠 N 条」，明细与摘要进展开层 */
export function CompactResultCard({ notice }: { notice: Extract<CompactNotice, { kind: 'result' }> }) {
    const [open, setOpen] = React.useState(false);
    const failed = notice.summaryError !== undefined;
    const hasSummary = notice.summary !== undefined && notice.summary !== '';
    return (
        <div className="my-1.5 rounded-md border border-border bg-card text-xs leading-5">
            <Button
                variant="ghost"
                size="sm"
                type="button"
                onClick={() => setOpen((value) => !value)}
                aria-expanded={open}
                className="h-auto w-full justify-start gap-1.5 px-2 py-1 text-left"
            >
                <ChevronRight
                    className={`size-3 shrink-0 text-muted-foreground transition-transform ${open ? 'rotate-90' : ''}`}
                />
                <span className="font-medium">压缩完成</span>
                {/* 自动压缩（轮首水位 / 超窗自救）与手动同一张卡，只多一个「自动」标（2026-12-12） */}
                {notice.auto === true && <span className="text-muted-foreground">自动</span>}
                {/* 折叠条数是这一轮唯一的「关键量」：留在收起态，但降一档色 */}
                <span className="text-muted-foreground">折叠 {notice.dropped} 条</span>
                {failed && <span className="text-amber-600">摘要没成</span>}
            </Button>
            {open && (
                <div className="space-y-1 border-t border-border/50 px-2 py-1.5">
                    <div className="text-muted-foreground/60 tabular-nums">
                        {notice.before.entries} → {notice.after.entries} 条 · {fmt(notice.before.chars)} →{' '}
                        {fmt(notice.after.chars)} 字符
                        {hasSummary ? ` · 摘要 ${fmt(notice.summary!.length)} 字` : ''}
                    </div>
                    {failed && (
                        <div className="text-amber-600">摘要没写成（{notice.summaryError}）：折叠已生效，沿用旧摘要。</div>
                    )}
                    {hasSummary && (
                        <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded bg-foreground/5 px-2 py-1 font-mono text-xs leading-4">
                            {notice.summary}
                        </pre>
                    )}
                </div>
            )}
        </div>
    );
}
