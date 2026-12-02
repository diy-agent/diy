// CompactCard —— 压缩两态的卡片：**请求**（「要开始压缩了」）与**结论**（压完了）。
//
// 为什么是普通消息卡而不是进度条（2026-12-01 用户拍板，##58）：点「压缩」只是发一条
// 给 bot 的指令，**不跑任何代码、没有状态机** —— 所以它长得像一条普通系统消息
// （点开能看指令原文），而不是 pending → done 的状态条。结论卡是 bot 调完 compress
// 工具落盘后出现的事实（压了多少、摘要可展开），形如 ask 卡：一眼一个结论、正文折叠。

import { ChevronRight, Scissors } from 'lucide-react';
import * as React from 'react';

import type { CompactNotice } from '@diy-agent/chat-core';
import { Button } from '@diy-agent/ui-shadcn';

function fmt(value: number): string {
    return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}

/** 点「压缩」落下的那条普通消息：一行抬头 + 可点开的指令原文 */
export function CompactRequestCard({ notice, text }: { notice: Extract<CompactNotice, { kind: 'request' }>; text: string }) {
    const [open, setOpen] = React.useState(false);
    return (
        <div className="my-1.5 rounded-md border border-border/60 bg-muted/25 text-xs leading-5">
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
                <span className="text-muted-foreground">
                    {notice.summarize === false
                        ? `保留 ${notice.keepTurns} 轮 · 自查指令`
                        : `保留最近 ${notice.keepTurns} 轮`}
                </span>
                <span className="ml-auto shrink-0 text-muted-foreground/70">
                    {open ? '收起指令' : '看发给 bot 的指令原文'}
                </span>
            </Button>
            {open && (
                <div className="border-t border-border/50 px-2 py-1.5">
                    <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded bg-foreground/5 px-2 py-1 font-mono text-xs leading-4">
                        {text}
                    </pre>
                </div>
            )}
        </div>
    );
}

/** bot 调完 compress 落盘后的结论卡：一行数字 + 可展开的摘要 */
export function CompactResultCard({ notice }: { notice: Extract<CompactNotice, { kind: 'result' }> }) {
    const [open, setOpen] = React.useState(false);
    const failed = notice.summaryError !== undefined;
    const hasSummary = notice.summary !== undefined && notice.summary !== '';
    return (
        <div className="my-1.5 rounded-md border border-border/60 bg-muted/25 text-xs leading-5">
            <Button
                variant="ghost"
                size="sm"
                type="button"
                onClick={() => setOpen((value) => !value)}
                aria-expanded={open}
                disabled={!hasSummary && failed === false}
                className="h-auto w-full justify-start gap-1.5 px-2 py-1 text-left"
            >
                <ChevronRight
                    className={`size-3 shrink-0 text-muted-foreground transition-transform ${open ? 'rotate-90' : ''}`}
                />
                <span className="font-medium">压缩完成</span>
                <span className="text-muted-foreground">
                    折叠 {notice.dropped} 条 · {notice.before.entries} → {notice.after.entries} 条 ·{' '}
                    {fmt(notice.before.chars)} → {fmt(notice.after.chars)} 字符
                </span>
                {failed ? (
                    <span className="text-amber-600">摘要没成</span>
                ) : hasSummary ? (
                    <span className="text-muted-foreground">摘要 {fmt(notice.summary!.length)} 字</span>
                ) : null}
                {hasSummary && (
                    <span className="ml-auto shrink-0 text-muted-foreground/70">{open ? '收起摘要' : '看摘要'}</span>
                )}
            </Button>
            {failed && (
                <div className="border-t border-border/50 px-2 py-1.5 text-amber-600">
                    摘要没写成（{notice.summaryError}）：折叠已生效，沿用旧摘要。
                </div>
            )}
            {open && hasSummary && (
                <div className="border-t border-border/50 px-2 py-1.5">
                    <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded bg-foreground/5 px-2 py-1 font-mono text-xs leading-4">
                        {notice.summary}
                    </pre>
                </div>
            )}
        </div>
    );
}
