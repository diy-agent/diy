// UnitNeedDetail —— 一张卡片**展开之后**的那几块：来源与决策 / 验收 / 计划 / 产物 / 子项。
//
// 用户 2026-12-09：「一个需求卡太复杂了，字段还没合并，要简化掉」+「那一句就显示 3 次」——
// 于是这里**不再有头**（标题 / 状态 / 号都在卡片正面上），也**不再重复需求全文**
// （展开时卡面那两行的截断已放开，全文就在正上方）。这里只放「卡面上没有的那些字段」。
// 六块压成三块 + 两个折叠行：「产物」「子项」各占一行，点开才铺列表。
//
// 2026-11-27 那版曾把它当「目标页右栏 / 独立 tab」共用的全貌 —— 那条用法已随拍平取消，
// 现在它只有「卡片展开区」这一个落点（`pnpm -r` 里没有别的调用点）。
//
// 「源码」开关给的是**库里的原始存储**（`units.raw`：`task_units` 那几行 + 挂它的 journal 事件），
// 不是视图投影 —— 投影会补缺省值、换字段名，拿它当「原文」等于让人以为库里就长这样。
import { ChevronRight, Code2, ListTree } from 'lucide-react';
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

/**
 * 折叠行：**一行**说清「这里有一批东西」+ 数量，点开才铺（产物 / 子项）。
 * 2026-12-09 用户裁：它们不该各占一个带框的块 —— 那是把详情做成了一张表。
 */
function FoldRow({
    label,
    meta,
    children,
}: {
    label: string;
    meta: string;
    children: React.ReactNode;
}): React.JSX.Element {
    const [open, setOpen] = React.useState(false);
    return (
        <div className="rounded border border-border">
            <button
                type="button"
                aria-expanded={open}
                onClick={() => setOpen((prev) => !prev)}
                className="flex w-full items-center gap-1.5 px-2 py-1 text-left text-[11px] hover:bg-muted/40"
            >
                <ChevronRight
                    className={`size-3 shrink-0 text-muted-foreground transition-transform ${open ? 'rotate-90' : ''}`}
                />
                <span className="text-foreground">{label}</span>
                <span className="ml-auto tabular-nums text-muted-foreground">{meta}</span>
            </button>
            {/* 收起时只隐藏、不卸 —— 两个理由：切来切去不丢滚动位置；
                静态渲染的测试（renderToStaticMarkup）也能断言里面到底有没有东西。 */}
            <div className={`border-t border-border px-1 py-1 ${open ? '' : 'hidden'}`}>{children}</div>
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
    head = false,
}: {
    roomId: string;
    unitId: string;
    /** 打开时直接看源码（tab 形态默认看内容；这一条留给「我想核对库里的值」的场景） */
    initialSource?: boolean;
    /**
     * 要不要自报「这是哪一条」（状态 / #号 / 标题 / 需求全文）。
     *
     * 两种落点不一样：**卡片展开**时不要（卡面就在上方，再画一遍就是显示两次）；
     * **独立 tab** 时要（那里没有卡面，不知是哪一条的详情）。
     * 2026-12-09 用户报「同一句话显示 3 次」，多的那两处就是错把 tab 的头用到了卡面上。
     */
    head?: boolean;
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

    return (
        <div className="flex min-h-0 flex-col gap-2 overflow-auto p-2.5">
            {/* 头只剩一个「源码」开关：标题 / 状态 / 号都在卡片正面上 —— 这里再打一遍
                就是用户 2026-12-09 报的「同一句话显示三次」的其中一处。 */}
            <div className="flex justify-end">
                <button
                    type="button"
                    onClick={() => setSource((prev) => !prev)}
                    title={source ? '回到内容（做了什么 / 决策 / 步骤）' : '看源码（库里存的原样 JSON）'}
                    aria-pressed={source}
                    className={`flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] ${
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
                        {/* 独立 tab 才自报：状态 / 号 / 标题一行，需求全文一行（与标题相同就不再来一遍） */}
                        {head && (
                            <div className="flex flex-col gap-1">
                                <div className="text-[10px] text-muted-foreground">
                                    {need.parent === null ? '目标' : '需求'} · {unitStatusMeta(need.status).label}
                                </div>
                                <div className="text-[13px] leading-snug font-medium text-foreground">
                                    {need.number > 0 ? `#${need.number} ` : ''}
                                    {need.title}
                                </div>
                                {need.requirement !== '' && need.requirement !== need.title && (
                                    <div className="whitespace-pre-wrap text-sm leading-relaxed text-foreground">
                                        {need.requirement}
                                    </div>
                                )}
                            </div>
                        )}

                        {/* 卡片展开时需求全文**不在这里重复**：卡面那两行已放开截断，全文就在上面。
                            这里只放卡面上没有的：「当时是谁哪句话提的」「当时定了什么」。 */}
                        {(need.sourceQuote !== undefined || decisions.length > 0) && (
                            <div className="flex flex-col gap-1">
                                {need.sourceQuote !== undefined && (
                                    <button
                                        type="button"
                                        onClick={() => jumpToMessage(need.source)}
                                        className="block w-full rounded border-l-2 border-sky-500/40 pl-2 text-left text-xs text-muted-foreground hover:text-foreground"
                                    >
                                        <span className="mr-1 text-sky-500">↩</span>
                                        {need.sourceQuote.author || '有人'}：{need.sourceQuote.text}
                                        <span className="ml-1 text-sky-500">跳到那条消息 →</span>
                                    </button>
                                )}
                                {decisions.length > 0 && (
                                    <>
                                        <div className="text-[10px] text-muted-foreground">决策</div>
                                        <ul className="flex flex-col gap-1">
                                            {decisions.map((line) => (
                                                <Line key={line.seq} line={line} />
                                            ))}
                                        </ul>
                                    </>
                                )}
                            </div>
                        )}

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

                        {/* bot 那一段：只有计划。一段文本，不分步骤结构 —— 它随时可被整段推翻。 */}
                        <Block title="计划（bot）">
                            {need.plan.trim() === '' ? (
                                <div className="text-xs text-muted-foreground">bot 还没写计划。</div>
                            ) : (
                                <pre className="overflow-auto font-mono text-xs leading-relaxed whitespace-pre-wrap text-foreground">
                                    {need.plan}
                                </pre>
                            )}
                        </Block>

                        {artifacts.length > 0 && (
                            <FoldRow label="产物" meta={`${artifacts.length} 项`}>
                                <ul className="flex flex-col">
                                    {artifacts.map((artifact) => (
                                        <li key={artifact.id}>
                                            <ArtifactRow artifact={artifact} />
                                        </li>
                                    ))}
                                </ul>
                            </FoldRow>
                        )}

                        {roomLevelCount > 0 && (
                            <div className="text-xs text-muted-foreground">
                                另有 {roomLevelCount} 条任务级产物（整个任务共用）—— 在「目标」页顶部「产物」里看
                            </div>
                        )}

                        {detail.children.length > 0 && (
                            <FoldRow label="子项" meta={`${detail.children.length} 条`}>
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
                                                <span className="min-w-0 flex-1 truncate text-xs text-foreground">
                                                    {child.title}
                                                </span>
                                                <span className="shrink-0 text-xs text-muted-foreground">
                                                    {child.accept.trim() === '' ? '缺验收' : child.accept}
                                                </span>
                                            </button>
                                        </li>
                                    ))}
                                </ul>
                            </FoldRow>
                        )}
                    </>
                ))(detail)
            )}
        </div>
    );
}

/** 一个示例需求的全貌（给 tab 之外的场景留同一份渲染，避免两处各拼一遍） */
export type { UnitDetailView };
