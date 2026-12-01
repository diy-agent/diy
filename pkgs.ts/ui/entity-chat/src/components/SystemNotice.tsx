// SystemNotice —— 「系统/工具发起的一次消息」的标题卡（2026-11-30 用户选型 a）。
//
// 形态：一张薄卡（来源徽标 + 一句话）+ 下面一条**粘合竖线**，指向它激发的 bot 回复。
// 为什么不只留一行居中文字（#700 那版）：压缩是「系统因为某个原因，让 bot 做了一件事」——
// 来源（system/compaction）和「谁被它激发」都是信息，一行文字表达不了因果关系。
//
// 为什么竖线画在卡片自己身上而不是去找下一条消息：时间线是虚拟滚动的，卡片拿不到邻居；
// 而「卡片下面接一条线」和「下面的回复左缘对齐」视觉上已经足够表达粘合。

import * as React from 'react';

export function SystemNotice({
    source,
    title,
    detail,
    summary,
    status,
}: {
    /** 来源徽标：`system · compaction` / `system · job` */
    source: string;
    /** 一句话：发生了什么 */
    title: string;
    /** 补充一行（范围、耗时、失败原因等） */
    detail?: string | undefined;
    /**
     * 摘要正文（压缩卡用）：默认收起，点开看。之前摘要只在时间线顶部那条
     * CompactCutBar 里能看，等于「压缩消息」和「它压成了什么」分在两处。
     */
    summary?: string | undefined;
    /** 条目状态：pending/streaming = 正在进行（转圈），failed = 失败（红边） */
    status?: 'pending' | 'streaming' | 'done' | 'failed' | undefined;
}): React.ReactElement {
    const running = status === 'pending' || status === 'streaming';
    const failed = status === 'failed';
    return (
        <div className="my-2">
            <div
                className={`overflow-hidden rounded-lg border bg-muted/40 ${
                    failed ? 'border-destructive/50' : 'border-border'
                }`}
            >
                <div className="flex items-center gap-2 px-3 py-2">
                    <span className="shrink-0 rounded-full bg-background px-2 py-0.5 text-xs text-muted-foreground">
                        {source}
                    </span>
                    {running && (
                        <span className="h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-muted-foreground/30 border-t-foreground" />
                    )}
                    <span className={`min-w-0 flex-1 text-sm ${failed ? 'text-destructive' : 'text-foreground'}`}>
                        {title}
                    </span>
                </div>
                {detail !== undefined && detail !== '' && (
                    <div className="px-3 pb-2 text-xs text-muted-foreground">{detail}</div>
                )}
                {summary !== undefined && summary !== '' && (
                    <details className="border-t border-border/60 px-3 py-2">
                        <summary className="cursor-pointer text-xs text-muted-foreground">摘要</summary>
                        <pre className="mt-1 max-h-56 overflow-auto whitespace-pre-wrap text-xs leading-relaxed text-muted-foreground">
                            {summary}
                        </pre>
                    </details>
                )}
            </div>
            {/* 粘合线：指向它激发的那条 bot 回复 */}
            <div className="ml-4 h-3 w-px bg-border" />
        </div>
    );
}
