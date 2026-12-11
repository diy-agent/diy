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
import { ChevronRight, Code2, ListTree, Pencil } from 'lucide-react';
import * as React from 'react';

import { Button } from '@diy-agent/ui-shadcn';

import { toYamlText, unitRowToYaml } from '../lib/yaml';

import type {
    JournalLineView,
    UnitArtifact,
    UnitTodoView,
    UnitDetailView,
    UnitRawView,
} from '@diy-agent/chat-transport-rpc';
import { diy2 } from '../store';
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
            <span className="shrink-0 text-xs text-muted-foreground/70">{fmtTime(line.at)}</span>
            <span className="min-w-0">
                <span className="mr-1 rounded border border-border px-1 text-xs text-muted-foreground">
                    {line.kind}
                </span>
                <span className="text-[11px] text-foreground">{line.text}</span>
            </span>
        </li>
    );
}

/**
 * 一条 todo：**行首一个勾 + 一句话**，像 todo 列表（2026-12-10 用户裁「类似 todo 列表形式」）。
 *
 * 勾是**只读**的：`done` 由 bot 勾（它做完一件就勾一件）。人不再逐条点 —— 人的动作只剩
 * 卡片上那两颗「完成 / 取消」。所以这里没有按钮、没有乐观更新、没有第二个标记。
 */
function TodoRow({ todo }: { todo: UnitTodoView }): React.JSX.Element {
    return (
        <li className="text-xs">
            {/*
             * 2026-12-11 用户：「todo 和意见的列表左边缩进太多，太占地方，左对齐」。
             * 原来是一个 `w-3` 记号列 + gap（12px + 4px），叠在详情的 `p-3` 上，正文离卡片边 28px。
             * 改成**行内前缀**：勾和文字同一行，换行也回到左边（不再挂出第二列）。
             */}
            <span aria-hidden className={`mr-1 font-mono ${todo.done ? 'text-foreground' : 'text-muted-foreground/50'}`}>
                {todo.done ? '☑' : '☐'}
            </span>
            <span
                className={`leading-relaxed ${
                    todo.done ? 'text-muted-foreground line-through decoration-muted-foreground/40' : 'text-foreground'
                }`}
            >
                {todo.text}
                {todo.note.trim() === '' ? null : (
                    <span className="ml-1 text-muted-foreground/70 no-underline">（{todo.note}）</span>
                )}
            </span>
        </li>
    );
}

/**
 * 一段（验收 / 计划 …）：**只画标题行 + 内容**，不再套一个带框的盒子（2026-12-09 人评
 * 「框中框，线越来越多，层级越来越平」）—— 展开区本身就是下沉的面，盒子再框一层只剩噪音。
 */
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
        <div className="flex flex-col gap-1.5 border-t border-border pt-3">
            <div className="flex items-baseline gap-2 text-xs text-muted-foreground">
                <span className="font-medium text-foreground/80">{title}</span>
                {right !== undefined && <span className="ml-auto tabular-nums">{right}</span>}
            </div>
            <div>{children}</div>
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

/**
 * 源码：库里存的东西原样，但用 **YAML** 铺开（2026-12-10 用户：「嵌套 JSON 很难阅读」）。
 * 一行一字段、子结构靠缩进 —— 不用眯着眼数引号；值一个不删（NULL 也在），
 * 只是把内嵌 JSON 的列（todos / review_notes）解开、时间戳换成本地时间。
 */
function RawPanel({ raw, error }: { raw: UnitRawView | null; error: string | null }): React.JSX.Element {
    if (error !== null) return <div className="text-[11px] text-destructive">{error}</div>;
    if (raw === null) return <div className="text-[11px] text-muted-foreground">读取中…</div>;
    return (
        <div className="flex flex-col gap-1.5">
            <div className="text-xs text-muted-foreground">
                表 <code className="text-foreground">{raw.table}</code>（列名 → 值，NULL 也在）
            </div>
            <pre className="max-h-64 overflow-auto rounded border border-border bg-muted/30 p-2 font-mono text-xs leading-relaxed whitespace-pre-wrap text-foreground">
                {unitRowToYaml(raw.row)}
            </pre>
            {/* 服务端这个键叫 `events`（`journal` 在传输层已经是任务日志列表，同名会打架） */}
            {raw.events.length > 0 && (
                <>
                    <div className="text-xs text-muted-foreground">
                        挂它的 journal 事件（<code className="text-foreground">events</code> 表）
                    </div>
                    <pre className="max-h-64 overflow-auto rounded border border-border bg-muted/30 p-2 font-mono text-xs leading-relaxed whitespace-pre-wrap text-foreground">
                        {toYamlText(raw.events)}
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
    head = false,
    onAnnotate,
}: {
    roomId: string;
    unitId: string;
    /**
     * 人在「我的意见」那块就地退回（2026-12-10 用户：「输入框太挤，应该直接在意见栏显示的
     * 对应位置编辑」）。不给就不画输入框（独立 tab 那种只读场景）。
     */
    onAnnotate?: (text: string) => Promise<boolean>;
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
    // 2026-12-09 第三轮删了「子项」一行，于是 `onOpenUnit`（点子项换 tab）整条路也跟着没了：
    // 卡片原地展开，没必要再从详情里跳第二条。
}): React.JSX.Element {
    const [source, setSource] = React.useState(initialSource);
    /* 需求正文的人工编辑（2026-12-10 用户裁：「需求变为可以人工修改」）—— 只在这一处开写口 */
    const [editing, setEditing] = React.useState(false);
    const [draft, setDraft] = React.useState('');
    const [saving, setSaving] = React.useState(false);
    const [editError, setEditError] = React.useState<string | null>(null);
    /* 写意见：就地一行输入（空的不让交） */
    const [noteDraft, setNoteDraft] = React.useState('');
    const [noteSaving, setNoteSaving] = React.useState(false);
    const [noteError, setNoteError] = React.useState<string | null>(null);
    const { detail, error } = useUnitDetail(roomId, unitId);
    const { raw, error: rawError } = useUnitRaw(roomId, unitId, source);
    // 只拿自己的那几条；任务级（unitId = ''）在这里只报个数，不重复铺（2026-11-29 用户报「每个 goal 里都有一样的产物」）
    const { rows: allArtifacts } = useRoomArtifacts(roomId);
    const artifacts = allArtifacts.filter((artifact) => artifact.unitId === unitId);
    const roomLevelCount = allArtifacts.filter((artifact) => artifact.unitId === '').length;

    return (
        <div className="flex min-h-0 flex-col gap-3 overflow-auto p-3">
            {/* 头只剩一个「源码」开关：标题 / 状态 / 号都在卡片正面上 —— 这里再打一遍
                就是用户 2026-12-09 报的「同一句话显示三次」的其中一处。 */}
            <div className="flex justify-end gap-1">
                <button
                    type="button"
                    onClick={() => {
                        if (editing) {
                            setEditing(false);
                            return;
                        }
                        setDraft(detail?.need.requirement ?? '');
                        setEditError(null);
                        setEditing(true);
                    }}
                    title={editing ? '不改了' : '改需求正文（这是人的原话，人的口子）'}
                    aria-pressed={editing}
                    className={`flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-xs ${
                        editing
                            ? 'border-foreground/25 bg-foreground/10 text-foreground'
                            : 'border-border text-muted-foreground hover:bg-muted'
                    }`}
                >
                    <Pencil className="size-3" />
                </button>
                <button
                    type="button"
                    onClick={() => setSource((prev) => !prev)}
                    title={source ? '回到内容（做了什么 / 决策 / 步骤）' : '看源码（库里存的原样，YAML）'}
                    aria-pressed={source}
                    className={`flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-xs ${
                        source
                            ? 'border-foreground/25 bg-foreground/10 text-foreground'
                            : 'border-border text-muted-foreground hover:bg-muted'
                    }`}
                >
                    {source ? <ListTree className="size-3" /> : <Code2 className="size-3" />}
                </button>
            </div>

            {error !== null && <div className="text-[11px] text-destructive">{error}</div>}

            {editing && (
                <div className="flex flex-col gap-1.5 rounded-md border border-border bg-card p-2">
                    <textarea
                        value={draft}
                        onChange={(event) => setDraft(event.target.value)}
                        rows={4}
                        className="min-h-20 w-full resize-y rounded border border-border bg-background px-2 py-1.5 text-xs leading-relaxed text-foreground outline-none focus:border-ring"
                    />
                    {editError !== null && <div className="text-[11px] text-destructive">{editError}</div>}
                    <div className="flex items-center justify-end gap-1.5 text-xs">
                        <button
                            type="button"
                            onClick={() => setEditing(false)}
                            className="rounded border border-border px-2 py-0.5 text-muted-foreground hover:bg-muted"
                        >
                            取消
                        </button>
                                                <Button
                            size="xs"
                            disabled={saving || draft.trim() === ''}
                            onClick={() => {
                                setSaving(true);
                                setEditError(null);
                                void diy2.units
                                    .setRequirement(roomId, unitId, draft)
                                    .then(() => {
                                        setEditing(false);
                                    })
                                    .catch((cause: unknown) => {
                                        setEditError(cause instanceof Error ? cause.message : String(cause));
                                    })
                                    .finally(() => {
                                        setSaving(false);
                                    });
                            }}
                        >
                            {saving ? '保存中…' : '保存需求'}
                        </Button>
                    </div>
                </div>
            )}

            {source ? (
                <RawPanel raw={raw} error={rawError} />
            ) : detail === null ? (
                <div className="text-[11px] text-muted-foreground">读取中…</div>
            ) : (
                (({ need, decisions }: UnitDetailView) => (
                    <>
                        {/* 独立 tab 才自报：状态 / 号 + 需求全文（2026-12-09 起没有单独的标题行） */}
                        {head && (
                            <div className="flex flex-col gap-1">
                                <div className="text-xs text-muted-foreground">
                                    {unitStatusMeta(need.status).label}
                                </div>
                                <div className="text-sm leading-relaxed whitespace-pre-wrap text-foreground">
                                    {need.number > 0 ? (
                                        <span className="font-mono text-muted-foreground">#{need.number} </span>
                                    ) : null}
                                    {need.requirement}
                                </div>
                            </div>
                        )}

                        {/* 2026-12-09 第三轮：卡面上没有的只剩「当时定了什么」（决策）。
                            原话引用（↩ … 跳到那条消息）已删 —— 人已看过那条消息，卡上再挂一次只占地方。 */}
                        {decisions.length > 0 && (
                            <div className="flex flex-col gap-1">
                                <div className="text-xs text-muted-foreground">决策</div>
                                <ul className="flex flex-col gap-1">
                                    {decisions.map((line) => (
                                        <Line key={line.seq} line={line} />
                                    ))}
                                </ul>
                            </div>
                        )}

                        {/* 右侧不再重复「x/y 已验收」：卡面右上那颗胶囊就是它（2026-12-09 人评「同一个 0/1 出现两次」） */}
                        {/* 人的批注（2026-12-10）：三态一眼分得开 —— 待改 / 待复查 / 已收。
                            输入框就在这块**底部**（用户：「输入框太挤，应该直接在意见栏显示的对应位置编辑」）。 */}
                        <Block
                            title="我的意见"
                            right={
                                need.reviewNotes.length === 0
                                    ? undefined
                                    : `${String(need.reviewNotes.filter((note) => !note.resolved).length)} 条未收`
                            }
                        >
                            <div className="flex flex-col gap-1">
                                {need.reviewNotes.length === 0 ? (
                                    <div className="text-xs text-muted-foreground">还没提过意见（不满意就在下面写一句）</div>
                                ) : (
                                    <ul className="flex flex-col gap-1">
                                        {need.reviewNotes.map((note) => (
                                            <li key={note.id} className="text-xs">
                                                {/* 同上：记号不占一列，只当行首一个字符 */}
                                                <span
                                                    aria-hidden
                                                    className={`mr-1 font-mono ${
                                                        note.resolved
                                                            ? 'text-muted-foreground/50'
                                                            : note.botDone
                                                              ? 'text-muted-foreground'
                                                              : 'text-foreground'
                                                    }`}
                                                >
                                                    {note.resolved ? '✓' : note.botDone ? '↻' : '!'}
                                                </span>
                                                <span className="leading-relaxed">
                                                    <span
                                                        className={
                                                            note.resolved
                                                                ? 'text-muted-foreground line-through'
                                                                : 'text-foreground'
                                                        }
                                                    >
                                                        {note.text}
                                                    </span>
                                                    {note.reply.trim() === '' ? null : (
                                                        <span className="ml-1 text-muted-foreground">· bot：{note.reply}</span>
                                                    )}
                                                </span>
                                                {/* 状态只用文字 + 小圆点（颜色不整块铺 —— 2026-12-10 用户的「颜色太多」） */}
                                                <span className="inline-flex shrink-0 items-center gap-1 text-muted-foreground">
                                                    {note.resolved ? null : (
                                                        <span
                                                            aria-hidden
                                                            className={`size-1.5 rounded-full ${
                                                                note.botDone ? 'bg-muted-foreground/40' : 'bg-foreground/70'
                                                            }`}
                                                        />
                                                    )}
                                                    {note.resolved ? '已收' : note.botDone ? '待复查' : '待改'}
                                                </span>
                                            </li>
                                        ))}
                                    </ul>
                                )}
                                {onAnnotate === undefined ? null : (
                                    /*
                                     * 2026-12-11 用户：「意见栏的输入框太挤了」——
                                     * 原来是「textarea 与按钮并排一行」，输入区被那颗按钮挤掉一截。
                                     * 改成：**输入框占满整行**，按钮落到下一行右对齐（与意见文字同一左缘）。
                                     */
                                    <div className="mt-1 flex flex-col gap-1.5">
                                        <textarea
                                            value={noteDraft}
                                            onChange={(event) => setNoteDraft(event.target.value)}
                                            rows={3}
                                            placeholder="哪里不行？一句话（bot 下一轮看得到）"
                                            className="min-h-16 w-full resize-y rounded border border-border bg-background px-2 py-1.5 text-xs leading-relaxed outline-none focus:border-ring"
                                        />
                                        <Button
                                            variant="outline"
                                            size="xs"
                                            className="self-end"
                                            disabled={noteSaving || noteDraft.trim() === ''}
                                            onClick={() => {
                                                setNoteSaving(true);
                                                setNoteError(null);
                                                void onAnnotate(noteDraft)
                                                    .then((ok) => {
                                                        if (ok) setNoteDraft('');
                                                    })
                                                    .catch((cause: unknown) => {
                                                        setNoteError(cause instanceof Error ? cause.message : String(cause));
                                                    })
                                                    .finally(() => {
                                                        setNoteSaving(false);
                                                    });
                                            }}
                                        >
                                            {noteSaving ? '…' : '退回'}
                                        </Button>
                                    </div>
                                )}
                                {noteError !== null && <div className="text-[11px] text-destructive">{noteError}</div>}
                            </div>
                        </Block>

                        <Block
                            title="todo"
                            right={
                                need.todos.length === 0
                                    ? undefined
                                    : `${String(need.todos.filter((todo) => todo.done).length)}/${String(need.todos.length)}`
                            }
                        >
                            <div className="flex flex-col gap-1.5">
                                {need.todos.length === 0 ? (
                                    <div className="text-xs text-muted-foreground">还没拆事 —— 一条一件，做完就勾</div>
                                ) : (
                                    <ul className="flex flex-col gap-1">
                                        {need.todos.map((todo) => (
                                            <TodoRow key={todo.id} todo={todo} />
                                        ))}
                                    </ul>
                                )}
                                {/* journal 的 progress 行不再混进来（2026-12-09 人问「这个算 checks？算 log 吧」）：
                                    验收块只放验收项；进展日志在会话流里已有一条，这里再来一遍是两份。 */}
                            </div>
                        </Block>

                        {/* bot 那一段：只有计划。一段文本，不分步骤结构 —— 它随时可被整段推翻。 */}
                        <Block title="计划（bot）">
                            {need.plan.trim() === '' ? (
                                <div className="rounded-md bg-card px-2 py-1.5 text-xs text-muted-foreground">
                                    bot 还没写计划。
                                </div>
                            ) : (
                                <pre className="overflow-auto rounded-md border border-border bg-card p-2 font-mono text-xs leading-relaxed whitespace-pre-wrap text-foreground">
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

                    </>
                ))(detail)
            )}
        </div>
    );
}

/** 一个示例需求的全貌（给 tab 之外的场景留同一份渲染，避免两处各拼一遍） */
export type { UnitDetailView };
