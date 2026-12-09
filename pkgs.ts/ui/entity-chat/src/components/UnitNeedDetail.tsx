// UnitNeedDetail —— 一条需求（或一个目标）的**全貌**：做什么 / 决策 / 需求清单 / 做得好不好 / 源码。
//
// 用户 2026-11-27：「把需求的右边列做成单独的一个 view，放到对话平行的 view tab 里」——
// 所以它既要能当「目标」页的右栏，也要能独立成一个 tab。两种用法共用这一个组件：
// 派生两份就会出现「tab 里少了某一块」这种说不清的分叉。
//
// 「源码」开关给的是**库里的原始存储**（`units.raw`：`task_units` 那几行 + 挂它的 journal 事件），
// 不是视图投影 —— 投影会补缺省值、换字段名，拿它当「原文」等于让人以为库里就长这样。
import { Code2, ListTree } from 'lucide-react';
import * as React from 'react';

import type { JournalLineView, UnitArtifact, UnitDetailView, UnitRawView } from '@diy-agent/chat-transport-rpc';
import { jumpToMessage } from '../askJump';
import { useUnitDetail } from '../useUnitDetail';
import { useRoomArtifacts } from '../useUnitArtifacts';
import { ArtifactRow } from './ArtifactRow';
import { useUnitRaw } from '../useUnitRaw';
import { unitStatusMeta } from './unitStatus';

function fmtTime(at: number): string {
    const date = new Date(at);
    const pad = (n: number): string => String(n).padStart(2, '0');
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function Line({ line }: { line: JournalLineView }): React.JSX.Element {
    return (
        <li className="flex gap-2 border-l border-border pl-2">
            <span className="shrink-0 text-[10px] text-muted-foreground/70">{fmtTime(line.at)}</span>
            <span className="min-w-0">
                <span className="mr-1 rounded border border-border px-1 text-[10px] text-muted-foreground">
                    {line.kind}
                </span>
                <span className="text-[11px] text-foreground">{line.text}</span>
            </span>
        </li>
    );
}

function Block({
    title,
    right,
    children,
}: {
    title: string;
    right?: React.ReactNode;
    children: React.ReactNode;
}): React.JSX.Element {
    return (
        <div className="rounded border border-border">
            <div className="flex items-center gap-2 border-b border-border bg-muted/40 px-2 py-1 text-[10px] text-muted-foreground">
                {title}
                {right !== undefined && <span className="ml-auto">{right}</span>}
            </div>
            <div className="px-2 py-1.5">{children}</div>
        </div>
    );
}

/** 源码：库里存的东西原样（JSON）—— 一行一字段，长文本不换行好复制 */
function RawPanel({ raw, error }: { raw: UnitRawView | null; error: string | null }): React.JSX.Element {
    if (error !== null) return <div className="text-[11px] text-red-500">{error}</div>;
    if (raw === null) return <div className="text-[11px] text-muted-foreground">读取中…</div>;
    return (
        <div className="flex flex-col gap-1.5">
            <div className="text-[10px] text-muted-foreground">
                表 <code className="text-foreground">{raw.table}</code>（列名 → 值，NULL 也在）
            </div>
            <pre className="max-h-64 overflow-auto rounded border border-border bg-muted/30 p-2 font-mono text-[10px] leading-relaxed whitespace-pre-wrap text-foreground">
                {JSON.stringify(raw.row, null, 2)}
            </pre>
            // 服务端这个键叫 `events`（`journal` 在传输层已经是任务日志列表，同名会打架）
            {raw.events.length > 0 && (
                <>
                    <div className="text-[10px] text-muted-foreground">
                        挂它的 journal 事件（<code className="text-foreground">events</code> 表）
                    </div>
                    <pre className="max-h-64 overflow-auto rounded border border-border bg-muted/30 p-2 font-mono text-[10px] leading-relaxed whitespace-pre-wrap text-foreground">
                        {JSON.stringify(raw.events, null, 2)}
                    </pre>
                </>
            )}
        </div>
    );
}

export function UnitNeedDetail({
    roomId,
    unitId,
    initialSource = false,
    onOpenUnit,
}: {
    roomId: string;
    unitId: string;
    /** 打开时直接看源码（tab 形态默认看内容；这一条留给「我想核对库里的值」的场景） */
    initialSource?: boolean;
    /**
     * 点一条「需求」时换一个 tab 看它 —— 拍平之后，需求只能从目标里点进去，
     * 没有这一条就只能是死文本（用户 2026-11-27：外面是目标，里面是小目标）。
     */
    onOpenUnit?: (unitId: string, title: string) => void;
}): React.JSX.Element {
    const [source, setSource] = React.useState(initialSource);
    const { detail, error } = useUnitDetail(roomId, unitId);
    const { raw, error: rawError } = useUnitRaw(roomId, unitId, source);
    // 只拿自己的那几条；任务级（unitId = ''）在这里只报个数，不重复铺（2026-11-29 用户报「每个 goal 里都有一样的产物」）
    const { rows: allArtifacts } = useRoomArtifacts(roomId);
    const artifacts = allArtifacts.filter((artifact) => artifact.unitId === unitId);
    const roomLevelCount = allArtifacts.filter((artifact) => artifact.unitId === '').length;

    const need = detail?.need ?? null;

    return (
        <div className="flex min-h-0 flex-col gap-2 overflow-auto p-2.5">
            <div className="flex items-start gap-2">
                <div className="min-w-0">
                    <div className="text-[10px] text-muted-foreground">
                        {/* 顶层条目是「目标」，挂在它下面的才是「需求」—— 账本只有这两层 */}
                        {need === null || need.parent === null ? '目标' : '需求'} ·{' '}
                        {/* 词表只有一份（unitStatus.ts）：这里不再自己写「在做 / 已完成」 */}
                        {need === null ? '读取中…' : unitStatusMeta(need.status).label}
                    </div>
                    <div className="text-[13px] leading-snug font-medium text-foreground">
                        {/* 号在标题前：`#3 删得比改得快` —— 与任务 `#52` 同一套写法 */}
                        {need !== null && need.number > 0 ? `#${need.number} ` : ''}
                        {need?.title ?? unitId}
                    </div>
                </div>
                <button
                    type="button"
                    onClick={() => setSource((prev) => !prev)}
                    title={source ? '回到内容（做了什么 / 决策 / 步骤）' : '看源码（库里存的原样 JSON）'}
                    aria-pressed={source}
                    className={`ml-auto flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] ${
                        source
                            ? 'border-sky-500/40 bg-sky-500/10 text-sky-500'
                            : 'border-border text-muted-foreground hover:bg-muted'
                    }`}
                >
                    {source ? <ListTree className="size-3" /> : <Code2 className="size-3" />}
                    {source ? '内容' : '源码'}
                </button>
            </div>

            {error !== null && <div className="text-[11px] text-red-500">{error}</div>}

            {source ? (
                <RawPanel raw={raw} error={rawError} />
            ) : detail === null ? (
                <div className="text-[11px] text-muted-foreground">读取中…</div>
            ) : (
                (({ need, decisions, notes }: UnitDetailView) => (
                    <>
                        <Block title="做什么（人的原话）">
                            {need.sourceQuote === undefined ? (
                                <div className="text-[11px] text-muted-foreground">
                                    不知道是哪句话提的（老数据 / 消息已被剪 / 非人类触发）
                                </div>
                            ) : (
                                <>
                                    <div className="text-[10px] text-sky-500">{need.sourceQuote.author || '有人'}</div>
                                    <div className="text-[11px] text-foreground">{need.sourceQuote.text}</div>
                                    <button
                                        type="button"
                                        onClick={() => jumpToMessage(need.source)}
                                        className="mt-1 text-[10px] text-sky-500 hover:underline"
                                    >
                                        跳到那条消息 →
                                    </button>
                                </>
                            )}
                        </Block>

                        <Block title="决策" right="谁定的 · 为什么">
                            {decisions.length === 0 ? (
                                <div className="text-[11px] text-muted-foreground">
                                    还没有决策 —— 这条还停在「要做什么」。
                                </div>
                            ) : (
                                <ul className="flex flex-col gap-1.5">
                                    {decisions.map((line) => (
                                        <Line key={line.seq} line={line} />
                                    ))}
                                </ul>
                            )}
                        </Block>

                        {/* 产物（2026-11-28）：lab 地址 / 阶段文档 / PR / 截图 —— 由宿主从消息里自动认，
                            这里只列，不给手动搬（人若要改，在聊天里说，或让 agent 用 `work_artifact`）。 */}
                        {artifacts.length > 0 && (
                            <Block title="产物" right={`${artifacts.length} 项 · 点开看`}>
                                <ul className="flex flex-col">
                                    {artifacts.map((artifact) => (
                                        <li key={artifact.id}>
                                            <ArtifactRow artifact={artifact} />
                                        </li>
                                    ))}
                                </ul>
                            </Block>
                        )}

                        {/* 任务级产物只在**一处**出现（「目标」页顶部），这里给个指路就行 ——
                            2026-11-29 用户报「每个 goal 里都有一样的产物」，就是把它抄进了每一条。 */}
                        {roomLevelCount > 0 && (
                            <div className="text-[10px] text-muted-foreground">
                                另有 {roomLevelCount} 条任务级产物（整个任务共用）—— 在「目标」页顶部「产物」里看
                            </div>
                        )}

                        {detail.children.length > 0 && (
                            <Block title="需求" right={`${detail.children.length} 条 · 点开看`}>
                                <ul className="flex flex-col">
                                    {detail.children.map((child) => (
                                        <li key={child.id}>
                                            <button
                                                type="button"
                                                onClick={() =>
                                                    onOpenUnit === undefined
                                                        ? undefined
                                                        : onOpenUnit(child.id, child.title)
                                                }
                                                className="flex w-full items-center gap-1.5 rounded px-1 py-0.5 text-left hover:bg-muted"
                                            >
                                                <span
                                                    className={`size-1.5 shrink-0 rounded-full ${unitStatusMeta(child.status).dot}`}
                                                />
                                                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                                                    <span
                                                        className={`min-w-0 truncate text-[11px] ${
                                                            child.status === 'done'
                                                                ? 'text-muted-foreground'
                                                                : 'text-foreground'
                                                        }`}
                                                    >
                                                        {child.title}
                                                    </span>
                                                    {/* 验收口径就摆在行内：这是「怎么算完」的唯一出处，
                                                        藏进详情等于让人逐条点开才敢判。 */}
                                                    <span className="min-w-0 truncate text-[10px] text-muted-foreground">
                                                        {child.accept.trim() === '' ? '缺验收' : child.accept}
                                                    </span>
                                                </span>
                                            </button>
                                        </li>
                                    ))}
                                </ul>
                            </Block>
                        )}

                        {/* 计划（2026-12-09）：bot 的步骤落在这里，不挤进标题、不混进验收 */}
                        <Block title="计划（怎么做）">
                            {need.plan.trim() === '' ? (
                                <div className="text-[11px] text-muted-foreground">还没写计划。</div>
                            ) : (
                                <pre className="overflow-auto font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-foreground">
                                    {need.plan}
                                </pre>
                            )}
                        </Block>

                        <Block
                            title="验收（怎么算完）"
                            right={
                                need.checks.length === 0
                                    ? undefined
                                    : `${need.checks.filter((check) => check.humanDone).length}/${need.checks.length} 已验收`
                            }
                        >
                            <div className="flex flex-col gap-1.5">
                                {need.checks.length === 0 ? (
                                    <div className="text-xs text-amber-600">还没写「怎么算完」</div>
                                ) : (
                                    <ul className="flex flex-col gap-1">
                                        {need.checks.map((check) => (
                                            <li key={check.id} className="flex items-start gap-1.5 text-xs">
                                                {/* 两个勾分开：bot 说做完 ≠ 人验收了 */}
                                                <span
                                                    title={check.botDone ? 'bot 说做完了' : 'bot 还没说完成'}
                                                    className={`mt-px shrink-0 rounded border px-1 ${
                                                        check.botDone
                                                            ? 'border-sky-500/40 bg-sky-500/10 text-sky-500'
                                                            : 'border-border text-muted-foreground/60'
                                                    }`}
                                                >
                                                    bot
                                                </span>
                                                <span
                                                    title={check.humanDone ? '人已验收' : '人还没验收'}
                                                    className={`mt-px shrink-0 rounded border px-1 ${
                                                        check.humanDone
                                                            ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-600'
                                                            : 'border-border text-muted-foreground/60'
                                                    }`}
                                                >
                                                    人
                                                </span>
                                                <span className="min-w-0 text-foreground">{check.text}</span>
                                            </li>
                                        ))}
                                    </ul>
                                )}
                                {notes.length > 0 && (
                                    <ul className="flex flex-col gap-1 border-t border-border pt-1">
                                        {notes.slice(-6).map((line) => (
                                            <Line key={line.seq} line={line} />
                                        ))}
                                    </ul>
                                )}
                            </div>
                        </Block>
                    </>
                ))(detail)
            )}
        </div>
    );
}

/** 一个示例需求的全貌（给 tab 之外的场景留同一份渲染，避免两处各拼一遍） */
export type { UnitDetailView };
