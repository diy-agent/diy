// ChatStatusChips —— 标题栏那四颗「图标 + 数字」：按 **chat** 计数（##43，2026-11-29）。
//
// 用户定的形态（demo 里比过 6 轮；2026-12-17 用户裁：符号太丑，改用 lucide 图标 + 数字）：
//
//     [?]1   [!]1   [▶]12   [✉]4
//      等你   出错    在跑    未读
//
// 三条设计约束，每条都是踩过坑之后定的：
//
// 1. **数 chat，不数席位**。chat 有 URL（`/chat/proj/diy`），点开就能导航过去；
//    席位级计数（同一房间 3 个席位出错算 3）既没有名字、也点不进去 —— 用户原话
//    「投递状态 / bot 都太小太细了」。
// 2. **图标在前、数字在后，并排写**。不用"图标 + 角标"：标题栏只有 28px，
//    角标叠在图标上既容易溢出（`overflow:hidden` 裁掉）又要和图标底色抢对比度
//    （M3 的口径是角标用 error 色，不跟随图标色）。图标 14px（`size-3.5`，与同排
//    后台任务 / 出错一致）+ 文字尺寸数字直接并排写最清楚。
// 3. **0 也显示**（灰显）。不显示的话，人分不清「没有」和「这块坏了」。
//
// 每颗都是一个独立的下拉：点开列出该类别的房间（每行可点、导航到 `/chat/...`）。

import { CircleAlert, CircleHelp, Mail, Play, type LucideIcon } from 'lucide-react';
import * as React from 'react';

import { Button, Popover, PopoverContent, PopoverTrigger } from '@diy-agent/ui-shadcn';

import { chatTitle } from '../model';
import { retryRows, useBotRows } from '../bots';
import { cancelAsk, markRead } from '../store';
import {
    actions,
    chatsOfStatus,
    usePendingAskOf,
    useChatStatusCounts,
    useRunningOf,
    useUnreadOf,
    type ChatStatusKind,
} from '../store';

interface Kind {
    key: ChatStatusKind;
    icon: LucideIcon;
    label: string;
    /** 有数时的高亮色（语义四档，见 docs/standards/design.md §1） */
    on: string;
    /** 一行说明：这一类在这个房间里「是什么」 */
    hint: string;
}

const KINDS: readonly Kind[] = [
    { key: 'asking', icon: CircleHelp, label: '等你回答', on: 'text-sky-400', hint: '有提问在等你答' },
    { key: 'attention', icon: CircleAlert, label: '上一轮出错', on: 'text-destructive', hint: '最后一轮没正常结束' },
    { key: 'running', icon: Play, label: '在跑', on: 'text-emerald-400', hint: '有成员正在干活' },
    { key: 'unread', icon: Mail, label: '有未读', on: 'text-blue-400', hint: '有结果你还没看' },
];

/** 一行而言：它为什么进这个列表（每一行自己算，互不干扰） */
function WhyLine({ chatId, kind }: { chatId: string; kind: ChatStatusKind }) {
    const asking = usePendingAskOf(chatId);
    const running = useRunningOf(chatId);
    const unread = useUnreadOf(chatId);
    const text =
        kind === 'asking'
            ? `${asking} 个提问等你答`
            : kind === 'running'
              ? `${running} 个成员在跑`
              : kind === 'unread'
                ? `${unread} 条未读`
                : '最后一轮没正常结束';
    return <span className="shrink-0 text-xs text-muted-foreground">{text}</span>;
}

function Chip({ kind, count, onOpenTable }: { kind: Kind; count: number; onOpenTable?: (() => void) | undefined }) {
    const [open, setOpen] = React.useState(false);
    const live = count > 0;
    const Icon = kind.icon;
    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger
                render={
                    <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        // 20px 与同排的「后台任务」「设置」逐像素对齐（标题栏 24px，按钮留 2px 上下留白）
                        className={`h-[20px] gap-1 px-1.5 leading-none ${live ? kind.on : 'text-muted-foreground/60'}`}
                        title={live ? `${kind.label}：${count} 个房间` : `没有房间${kind.label}`}
                        aria-label={`${kind.label} ${count} 个房间`}
                    />
                }
            >
                <Icon className="size-3.5 shrink-0" />
                <span className="text-xs tabular-nums leading-none">{count}</span>
            </PopoverTrigger>
            <PopoverContent side="bottom" align="end" aria-label={`${kind.label}的房间`} className="w-80 p-1">
                <div className="flex items-center gap-2 px-2 py-1">
                    <span className={`inline-flex items-center gap-1 text-xs ${live ? kind.on : 'text-muted-foreground'}`}>
                        <Icon className="size-3.5 shrink-0" />
                        {kind.label}
                    </span>
                    <span className="text-xs text-muted-foreground">{count} 个房间</span>
                    {/* 右上角这一个是**全实例席位表**的入口（chat 列表回答「哪几个房间」，
                        这张表回答「每个房间里谁在跑 / 等你 / 上轮出错」——两件事） */}
                    <Button
                        variant="ghost"
                        size="xs"
                        className="ml-auto text-muted-foreground"
                        title="所有会话细节：每个房间的每个席位现在什么状态"
                        disabled={onOpenTable === undefined}
                        onClick={() => {
                            setOpen(false);
                            onOpenTable?.();
                        }}
                    >
                        全部会话 ›
                    </Button>
                </div>
                {count === 0 ? (
                    <p className="px-2 py-3 text-xs text-muted-foreground">没有房间{kind.label}</p>
                ) : (
                    <ChatList kind={kind.key} onDone={() => setOpen(false)} />
                )}
            </PopoverContent>
        </Popover>
    );
}

/** 这一类的批量动作（与三级表同一套语义，用户 2026-11-29：二级与三级要对齐） */
const ACTION: Partial<Record<ChatStatusKind, { label: string; all: string }>> = {
    asking: { label: '取消 ask', all: '取消所有 ask' },
    attention: { label: '继续', all: '继续所有' },
    unread: { label: '已读', all: '全部已读' },
};

/** 列表在**打开时**才读一次快照（不订阅：宿主是整页的根，不该为一次点击长期重渲） */
function ChatList({ kind, onDone }: { kind: ChatStatusKind; onDone: () => void }) {
    const chats = React.useMemo(() => chatsOfStatus(kind), [kind]);
    const { rows: botRows, reload } = useBotRows(true);
    const [busy, setBusy] = React.useState(false);
    const [note, setNote] = React.useState<string | null>(null);

    const act = React.useCallback(
        async (targets: readonly string[]) => {
            setBusy(true);
            setNote(null);
            // 不用 try/finally：React Compiler 降不了带 finalizer 的 try（`build prod` 会报
            // `Handle TryStatement with a finalizer`，整个组件退优化）。
            // 把原 body 写成一段 async，失败只影响「写哪句提示」，`setBusy(false)` 必执行。
            await (async () => {
                if (kind === 'attention') {
                    const pairs = botRows
                        .filter((row) => targets.includes(row.chatId) && row.state === 'needs-attention')
                        .map((row) => ({ botId: row.botId }));
                    const back = await retryRows(pairs);
                    setNote(`已发「继续」给 ${String(back.started.length)} 个 bot`);
                } else if (kind === 'asking') {
                    const asks = botRows.filter(
                        (row) => targets.includes(row.chatId) && row.state === 'asking' && row.askId !== undefined,
                    );
                    for (const row of asks) await cancelAsk(row.chatId, row.askId!);
                    setNote(`已取消 ${asks.length} 个提问`);
                } else if (kind === 'unread') {
                    for (const chatId of targets) await markRead(chatId);
                    setNote(`已把 ${targets.length} 个房间设为已读`);
                }
                reload();
            })().then(
                () => undefined,
                (error: unknown) => setNote(error instanceof Error ? error.message : String(error)),
            );
            setBusy(false);
        },
        [botRows, kind, reload],
    );

    if (chats.length === 0) return <p className="px-2 py-3 text-xs text-muted-foreground">这个列表刚刚空了</p>;
    const action = ACTION[kind];

    return (
        <div>
            <div className="max-h-72 overflow-y-auto">
                {chats.map((chat) => (
                    <div key={chat.id} className="flex items-center gap-1 hover:bg-accent">
                        <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="h-auto min-w-0 flex-1 justify-start gap-2 px-2 py-1.5 text-left"
                            title={`去 ${chatTitle(chat)}`}
                            onClick={() => {
                                actions.select(chat.id);
                                onDone();
                            }}
                        >
                            <span className="min-w-0 flex-1 truncate text-xs">{chatTitle(chat)}</span>
                            <WhyLine chatId={chat.id} kind={kind} />
                        </Button>
                        {action === undefined ? null : (
                            <Button
                                variant="ghost"
                                size="xs"
                                className="shrink-0"
                                disabled={busy}
                                onClick={() => void act([chat.id])}
                            >
                                {action.label}
                            </Button>
                        )}
                    </div>
                ))}
            </div>
            {action === undefined ? null : (
                <div className="flex items-center gap-2 border-t px-2 py-1">
                    {note === null ? null : <span className="text-xs text-muted-foreground">{note}</span>}
                    <Button
                        variant="ghost"
                        size="xs"
                        className="ml-auto"
                        disabled={busy}
                        onClick={() => void act(chats.map((chat) => chat.id))}
                    >
                        {action.all}
                    </Button>
                </div>
            )}
        </div>
    );
}

/**
 * 标题栏那一组：四颗并排。
 *
 * 为什么是一组而不是"一颗 + 角标"：这四类**互相独立**（一个房间可以既不问你也不在跑），
 * 合并成一个总数之后「为什么亮」说不清，点进去也不知道该看哪儿 —— 和 11-24 那条
 * 「会话 / 作业不合并」是同一个理由。
 */
export function ChatStatusChips({ onOpenAll }: { onOpenAll?: () => void } = {}) {
    const counts = useChatStatusCounts();
    // 「全部会话 ›」交给宿主做导航（`/status/all` 是一个真 page，见 workbench/status.ts）——
    // 这个包装的是 entity-chat 的活数据，不该认识宿主的地址体系，所以只留一个回调。
    return (
        <span className="inline-flex items-center gap-0.5">
            {KINDS.map((kind) => (
                <Chip key={kind.key} kind={kind} count={counts[kind.key]} onOpenTable={onOpenAll} />
            ))}
        </span>
    );
}
