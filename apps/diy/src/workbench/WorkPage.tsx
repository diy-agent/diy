// WorkPage.tsx —— Work 页（批 11 / u43）：Work 没有自己的聊天房，变成白板页。
//
// 组成（设计 §3.4）：
//   · 顶栏：#号 + 标题、状态（open/closed）、owner（dir bot）、所属项目；
//   · Work 概览：工作流 / 审批挡（WorkflowBar 在左侧目标区已渲染？这里放概览 + 覆盖列）、
//     「在对话里打开」按钮（设 focus + 跳 dir bot 房）、Work 级覆盖（模型 / 推理强度 / 指令）；
//   · 历史对话（旧 task 房 chat_entries 只读，按时间倒序分页）；
//   · 诊断（journal / 产物 / 事件）。
import * as React from 'react';

import { Button, Input, Textarea } from '@diy-agent/ui-shadcn';
import {
    actions,
    chatTitle,
    diy,
    entityAddressOf,
    focusWorkOfChat,
    navigate,
    useBots,
    useChats,
    useSelectedChat,
    workAddressOf,
    type Chat,
} from '@diy-agent/entity-chat';

function fmtTime(at: unknown): string {
    if (typeof at !== 'number' || !Number.isFinite(at)) return '';
    const d = new Date(at);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 「在对话里打开」按钮（Work 概览里）：设聚焦 Work + 跳所属项目的 dir bot 房 */
function OpenInChatButton({ work }: { work: Chat }) {
    const chats = useChats();
    const project = chats.find((chat) => chat.id === work.projectId);
    const [busy, setBusy] = React.useState(false);
    return (
        <Button
            size="xs"
            disabled={busy || project === undefined}
            title={project === undefined ? '所属项目不存在（dir bot 房找不到）' : '在所属项目的 dir bot 房里聚焦这个 Work'}
            onClick={() => {
                setBusy(true);
                void actions
                    .focusWork(work.id, true)
                    .then(() => {
                        if (project !== undefined) navigate(entityAddressOf(project));
                    })
                    .catch(() => undefined)
                    .finally(() => setBusy(false));
            }}
        >
            在对话里打开
        </Button>
    );
}

/** 历史对话：旧 task 房 chat_entries 只读，按时间倒序分页（加载更早 = 增大 limit） */
function WorkHistory({ workId }: { workId: string }) {
    const [limit, setLimit] = React.useState(20);
    const [state, setState] = React.useState<{
        items: Array<Record<string, unknown>>;
        total?: number;
        hasMore?: boolean;
        readOnly?: boolean;
    } | null>(null);
    const [error, setError] = React.useState<string | null>(null);
    React.useEffect(() => {
        let alive = true;
        setError(null);
        void diy.chat
            .history(workId, limit)
            .then((res) => {
                if (alive) setState(res);
            })
            .catch((cause: unknown) => {
                if (alive) {
                    setState({ items: [] });
                    setError(cause instanceof Error ? cause.message : String(cause));
                }
            });
        return () => {
            alive = false;
        };
    }, [workId, limit]);
    const items = state?.items ?? [];
    const rows = [...items].reverse();
    return (
        <section className="flex min-h-0 min-w-0 flex-col gap-1 border-t border-border p-2 text-xs" data-work-history>
            <div className="flex items-center gap-2">
                <span className="font-medium">历史对话</span>
                <span className="text-muted-foreground">只读 · 旧 task 房</span>
                {typeof state?.total === 'number' && (
                    <span className="text-muted-foreground">共 {state.total} 条</span>
                )}
                {state?.hasMore === true && (
                    <Button size="xs" variant="ghost" className="ml-auto" onClick={() => setLimit((n) => n + 20)}>
                        加载更早
                    </Button>
                )}
            </div>
            {error === null ? null : <div className="text-destructive">读取历史失败：{error}</div>}
            {state !== null && rows.length === 0 && error === null ? (
                <div className="text-muted-foreground">（旧 task 房没有历史消息）</div>
            ) : (
                <ol className="flex max-h-72 min-h-0 flex-col gap-1 overflow-y-auto">
                    {rows.map((item, index) => {
                        const data = item['data'] as Record<string, unknown> | undefined;
                        const author = item['author'] as { name?: string; role?: string } | undefined;
                        const text = typeof data?.['text'] === 'string' ? (data['text'] as string) : '';
                        if (text === '') return null;
                        const role =
                            author?.role === 'human' ? '我' : author?.role === 'bot' ? (author.name ?? 'bot') : '系统';
                        return (
                            <li
                                key={`${String(item['id'] ?? '')}-${String(index)}`}
                                className="rounded-md border border-border bg-card px-2 py-1"
                            >
                                <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                                    <span className="font-medium text-foreground">{role}</span>
                                    <span>{fmtTime(item['at'])}</span>
                                </div>
                                <div className="whitespace-pre-wrap break-words">{text}</div>
                            </li>
                        );
                    })}
                </ol>
            )}
        </section>
    );
}

/** Work 概览（中心区域）：顶栏信息 + 在对话里打开 + Work 级覆盖 + 历史对话 */
export function WorkOverview(): React.JSX.Element {
    const work = useSelectedChat();
    if (work === undefined || work.type !== 'task') {
        return <div className="p-3 text-xs text-muted-foreground">没有选中 Work</div>;
    }
    // key = Work id：换 Work 时重挂，覆盖输入框直接以新值为初值（不需要 useEffect 同步）
    return <WorkOverviewBody key={work.id} work={work} />;
}

function WorkOverviewBody({ work }: { work: Chat }): React.JSX.Element {
    const chats = useChats();
    const bots = useBots();
    const raw = work as unknown as Record<string, unknown>;
    const [title, setTitle] = React.useState(String(work.title ?? ''));
    const [modelKey, setModelKey] = React.useState(String(raw['modelKey'] ?? ''));
    const [reasoningEffort, setReasoningEffort] = React.useState(String(raw['reasoningEffort'] ?? ''));
    const [instructions, setInstructions] = React.useState(String(raw['instructions'] ?? ''));
    const [saving, setSaving] = React.useState(false);
    const [saved, setSaved] = React.useState(false);
    const number = typeof work.number === 'number' ? work.number : undefined;
    const status = work.status === 'closed' ? 'closed' : 'open';
    const project = chats.find((chat) => chat.id === work.projectId);
    const ownerBotId = typeof raw['ownerBotId'] === 'string' ? (raw['ownerBotId'] as string) : undefined;
    const owner = ownerBotId === undefined ? undefined : bots[ownerBotId];

    const save = (): void => {
        setSaving(true);
        setSaved(false);
        void actions
            .updateWork(work.id, {
                title: title.trim() === '' ? undefined : title.trim(),
                modelKey: modelKey.trim() === '' ? null : modelKey.trim(),
                reasoningEffort: reasoningEffort.trim() === '' ? null : reasoningEffort.trim(),
                instructions: instructions.trim() === '' ? null : instructions,
            })
            .then(() => setSaved(true))
            .catch(() => undefined)
            .finally(() => setSaving(false));
    };

    return (
        <div className="flex h-full min-h-0 min-w-0 flex-col">
            <div className="flex min-w-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2 text-xs">
                <span className="text-sm font-medium">
                    {number === undefined ? '' : `#${String(number)} `}
                    {chatTitle(work)}
                </span>
                <span
                    className={`rounded-full border px-1.5 ${
                        status === 'closed' ? 'text-violet-400' : 'text-emerald-500'
                    }`}
                >
                    {status}
                </span>
                <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => void actions.setChatStatus(work.id, status === 'open' ? 'closed' : 'open')}
                >
                    {status === 'open' ? '关闭 Work' : '重开 Work'}
                </Button>
                <span className="text-muted-foreground">owner：{owner?.name ?? ownerBotId ?? '—'}</span>
                {project === undefined ? null : (
                    <Button
                        size="xs"
                        variant="link"
                        className="text-muted-foreground"
                        title="打开所属项目的 dir bot 房"
                        onClick={() => navigate(entityAddressOf(project))}
                    >
                        项目：{chatTitle(project)}
                    </Button>
                )}
                <span className="ml-auto flex items-center gap-1">
                    <OpenInChatButton work={work} />
                </span>
            </div>

            <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3 text-xs">
                <section className="flex flex-col gap-1.5" data-work-overrides>
                    <div className="font-medium">Work 级覆盖（缺省继承 dir bot）</div>
                    <label className="flex items-center gap-2">
                        <span className="w-20 shrink-0 text-muted-foreground">标题</span>
                        <Input value={title} onChange={(event) => setTitle(event.target.value)} className="h-7 text-xs" />
                    </label>
                    <label className="flex items-center gap-2">
                        <span className="w-20 shrink-0 text-muted-foreground">模型覆盖</span>
                        <Input
                            value={modelKey}
                            placeholder="空 = 继承 dir bot 模型"
                            onChange={(event) => setModelKey(event.target.value)}
                            className="h-7 text-xs"
                        />
                    </label>
                    <label className="flex items-center gap-2">
                        <span className="w-20 shrink-0 text-muted-foreground">推理强度</span>
                        <Input
                            value={reasoningEffort}
                            placeholder="空 = 继承（如 low / high）"
                            onChange={(event) => setReasoningEffort(event.target.value)}
                            className="h-7 text-xs"
                        />
                    </label>
                    <label className="flex items-start gap-2">
                        <span className="w-20 shrink-0 pt-1 text-muted-foreground">Work 指令</span>
                        <Textarea
                            value={instructions}
                            placeholder="非空时优先于 dir bot 的 instructions"
                            onChange={(event) => setInstructions(event.target.value)}
                            className="min-h-16 text-xs"
                        />
                    </label>
                    <div className="flex items-center gap-2">
                        <Button size="xs" disabled={saving} onClick={save}>
                            {saving ? '保存中…' : '保存覆盖'}
                        </Button>
                        {saved ? <span className="text-emerald-500">已保存</span> : null}
                    </div>
                </section>
                <WorkHistory workId={work.id} />
            </div>
        </div>
    );
}

/** Work 页诊断（底部区域）：journal / 产物 / 事件（flow events 已在批次卡片里；这里给 journal + 产物） */
export function WorkDiag(): React.JSX.Element {
    const work = useSelectedChat();
    const workId = work?.id ?? '';
    const [journal, setJournal] = React.useState<Array<Record<string, unknown>>>([]);
    const [artifacts, setArtifacts] = React.useState<Array<Record<string, unknown>>>([]);
    React.useEffect(() => {
        if (workId === '') return;
        let alive = true;
        void diy.journal
            .list(workId, 50)
            .then((res) => {
                if (alive) setJournal((res.entries ?? []) as Array<Record<string, unknown>>);
            })
            .catch(() => undefined);
        void diy.workItems
            .artifacts(workId)
            .then((res) => {
                if (alive) setArtifacts((res.rows ?? []) as unknown as Array<Record<string, unknown>>);
            })
            .catch(() => undefined);
        return () => {
            alive = false;
        };
    }, [workId]);
    return (
        <div className="flex h-full min-h-0 flex-col gap-2 overflow-y-auto p-2 text-xs">
            <div>
                <div className="mb-1 font-medium">日志（journal {journal.length}）</div>
                {journal.length === 0 ? (
                    <div className="text-muted-foreground">（空）</div>
                ) : (
                    <ul className="flex flex-col gap-0.5">
                        {[...journal].reverse().slice(0, 20).map((entry, index) => (
                            <li key={String(entry['seq'] ?? index)} className="flex min-w-0 gap-1.5">
                                <span className="shrink-0 text-muted-foreground">{String(entry['kind'] ?? '')}</span>
                                <span className="min-w-0 break-words">{String(entry['text'] ?? '')}</span>
                            </li>
                        ))}
                    </ul>
                )}
            </div>
            <div>
                <div className="mb-1 font-medium">产物（{artifacts.length}）</div>
                {artifacts.length === 0 ? (
                    <div className="text-muted-foreground">（空）</div>
                ) : (
                    <ul className="flex flex-col gap-0.5">
                        {artifacts.slice(0, 20).map((row, index) => (
                            <li key={`${String(row['url'] ?? index)}`} className="flex min-w-0 gap-1.5">
                                <span className="shrink-0 text-muted-foreground">{String(row['kind'] ?? '')}</span>
                                <span className="min-w-0 truncate">{String(row['url'] ?? row['label'] ?? '')}</span>
                            </li>
                        ))}
                    </ul>
                )}
            </div>
        </div>
    );
}

/** dir bot 房（项目页）的「当前聚焦 Work」条（批 11 / u43）：点开 Work 页 / 清除 */
export function FocusWorkBar({ chat }: { chat: Chat }): React.JSX.Element | null {
    const focus = focusWorkOfChat(chat);
    if (focus === undefined) return null;
    return (
        <div
            className="flex min-w-0 items-center gap-2 border-b border-border px-3 py-1.5 text-xs"
            data-focus-work-bar
        >
            <span className="shrink-0 text-muted-foreground">当前聚焦 Work</span>
            <Button
                size="xs"
                variant="link"
                className="min-w-0 truncate"
                title="打开 Work 页"
                onClick={() => navigate(workAddressOf(focus.id))}
            >
                #{focus.number} {focus.title}
            </Button>
            <span className="shrink-0 text-muted-foreground">{focus.status}</span>
            <Button
                size="xs"
                variant="ghost"
                className="ml-auto"
                title="清除聚焦（之后域工具会提示先聚焦 Work）"
                onClick={() => void actions.focusWork(focus.id, false).catch(() => undefined)}
            >
                清除
            </Button>
        </div>
    );
}
