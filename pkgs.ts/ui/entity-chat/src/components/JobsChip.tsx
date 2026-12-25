// JobsChip.tsx —— 「后台任务」面板（u67 起标题栏那颗唯一的入口）。
//
// 2026-12-24 用户：底栏「后台任务」与标题栏「后台任务」合并成一个面板，按
// 「当前会话 / 全部会话」过滤；表格增加**启动来源**列（全局 bot / 系统级 job / 项目 / 任务），
// 来源可点击导航，任务显示成「项目名/任务名」（过长截断），展开看详细信息和链接。
//
// 全宽贴顶、默认 2/3 屏、底边可拖动改高、可最大化、点遮罩 / ✕ 关；一行一条，点开看输出尾巴。
// 数据只有一条来源：`diy2.jobs.list` / `jobs.tail` / `jobs.kill` —— 与 agent 的
// `job list` / `job output` / `job kill` 同属 run 账本，界面不另算一套。
//
// 为什么轮询而不是事件：job 结束本来就是**插话**（`job-done`）—— 那是给 agent 的唤醒，
// 不是给「界面上这枚秒表」的。秒表要跳，就按时间拉一次（在跑 1.2s / 闲时 5s）。

import { ChevronUp, ListTree, Maximize2, Minimize2, Square, X } from 'lucide-react';
import * as React from 'react';

import type { JobRunRow } from '@diy-agent/chat-transport-rpc';

import { Button, Sheet, SheetContent } from '@diy-agent/ui-shadcn';

import { entityAddressOf, formatAddress } from '../address';
import { chatTitle, type Chat } from '../model';
import { actions, diy2, useAddress, useChats } from '../store';

/** 在跑时的轮询间隔：秒表要跳得像个秒表，但也不必每帧拉一次 */
const POLL_RUNNING_MS = 1200;
/**
 * 闲时（只看得到历史）慢一点。
 *
 * **有推送来源了**（2026-11-25）：activity 流报的「在跑作业数」一变，`JobsChip` 立刻
 * `reload()` 一次 —— 轮询因此退化成兕底（首屏 / 断流 / 本地改状态），不再是唯一通路。
 * 秒表本来就是本地 `setInterval` 跳的，不靠这个间隔。
 */
const POLL_IDLE_MS = 5000;
/** 指针离开 chip 到移进卡的宽限（照 diy1 `armHoverClose` 的 160ms） */

const isRunning = (row: JobRunRow): boolean => row.state === 'running';

/**
 * 这条作业是不是**本房间**起的 —— 房间入口（chip / 抽屉的 `scope="chat"`）按它收窄，
 * 标题栏那个 `JobsPanel` 不滤（它要看全实例，包括「结局无人接」那条）。
 *
 * 判据是 `origin.taskUri` 的首段：它是 `<房间id>#<botid>`，两种 id 形态都是房间 id
 * （旧 `task-mwjddcy0` / 新 `01a2091d-…`，前者在 `rooms_v0` 里查得到）。
 *
 * 两个「不过滤」的兜底，都是为了不把历史藏起来：
 *   · `chatId` 还是空（首屏还没定位到房间）—— 此时滤 = 全滤掉；
 *   · 这条没有 `origin`（老数据 / 前台命令）—— 归属未知时宁可多显示。
 * 实测 308 条 meta.json 全部带 `origin`，第二条分支基本不会走到。
 */
/**
 * 一条作业是不是**某个 bot** 起的（2026-12-04：工作流多 bot，作业要按 bot 看）。
 * 归属串是 `<房间id>#<botid>`；缺 origin 的（老数据 / 前台）算「未知」—— 按 false 处理，
 * 否则「只看 dev 的」会混进别人起的。
 */
export function belongsToBot(row: JobRunRow, botId: string): boolean {
    if (botId === '') return true;
    const uri = row.origin?.taskUri;
    if (uri === undefined) return false;
    return uri.split('#')[1] === botId;
}

export function belongsToChat(row: JobRunRow, chatId: string): boolean {
    if (chatId === '') return true;
    const uri = row.origin?.taskUri;
    if (uri === undefined) return true;
    return uri.split('#')[0] === chatId;
}

/**
 * 一条作业的启动来源（u67）：全局 bot / 系统级 job / 项目 / 任务。
 *
 * `origin.taskUri` 是 `<chatId>#<botId>`（见 entity-runtime/jobs.ts）；按 chatId 反查房间列表：
 *   · task    → 显示「项目名/任务名」（项目名固定不截断、任务名可截断）
 *   · project → 项目名
 *   · global / page-assistant → 全局 bot
 *   · 没 origin / 查不到房间 → 系统级 job
 */
export interface JobSource {
    kind: 'task' | 'project' | 'global' | 'system';
    /** 完整展示文本（task = 项目名/任务名） */
    label: string;
    projectName?: string;
    taskName?: string;
    /** 可导航到的房间（task / project / global 且在 chats 里找到） */
    chatId?: string;
    href?: string;
    /** 展开行里的详细信息 */
    detail: string;
}

export function jobSourceOf(row: JobRunRow, chats: readonly Chat[]): JobSource {
    const uri = row.origin?.taskUri;
    if (uri === undefined || uri.trim() === '') {
        return { kind: 'system', label: '系统级 job', detail: '无启动来源（系统 / 宿主启动）' };
    }
    const at = uri.lastIndexOf('#');
    const chatId = at > 0 ? uri.slice(0, at) : uri;
    const botId = at > 0 ? uri.slice(at + 1) : '';
    const botText = botId === '' ? '' : ` · bot ${botId}`;
    const turnText = row.origin?.turnId === undefined ? '' : ` · 轮 ${row.origin.turnId}`;
    if (chatId === 'page-assistant') {
        return { kind: 'global', label: '全局 bot', detail: `全局助手（page-assistant）${botText}${turnText}` };
    }
    const chat = chats.find((item) => item.id === chatId);
    if (chat === undefined) {
        return {
            kind: 'system',
            label: '系统级 job',
            detail: `启动来源 ${chatId} 不在房间列表里（已删 / 非本实例）${botText}${turnText}`,
        };
    }
    const href = formatAddress(entityAddressOf(chat));
    if (chat.type === 'task') {
        const project =
            typeof chat.projectId === 'string' ? chats.find((item) => item.id === chat.projectId) : undefined;
        const projectName = project === undefined ? undefined : chatTitle(project);
        const taskName = chatTitle(chat);
        return {
            kind: 'task',
            label: projectName === undefined ? taskName : `${projectName}/${taskName}`,
            ...(projectName === undefined ? {} : { projectName }),
            taskName,
            chatId: chat.id,
            href,
            detail: `任务 ${taskName}${projectName === undefined ? '' : ` · 项目 ${projectName}`}${botText}${turnText}`,
        };
    }
    if (chat.type === 'project') {
        const name = chatTitle(chat);
        return { kind: 'project', label: name, chatId: chat.id, href, detail: `项目 ${name}${botText}${turnText}` };
    }
    if (chat.type === 'global') {
        return {
            kind: 'global',
            label: '全局 bot',
            chatId: chat.id,
            href,
            detail: `全局容器 ${chatTitle(chat)}${botText}${turnText}`,
        };
    }
    return {
        kind: 'system',
        label: '系统级 job',
        chatId: chat.id,
        href,
        detail: `房间 ${chatTitle(chat)}（${chat.type}）${botText}${turnText}`,
    };
}

/**
 * run 账本的入口。**可能是空的**：老服务端没有 `jobs.*`，测试里的假客户端也只实现实际用到的几项。
 * 缺了就当「这台实例没有作业表」—— 不画 chip、不抛错；界面不该因为一个可选能力而白屏。
 */
function jobsApi(): typeof diy2.jobs | undefined {
    return (diy2 as { jobs?: typeof diy2.jobs }).jobs;
}

/** `3m20s` / `1h04m` / `12s` —— 作业看的是量级，不看到毫秒 */
function fmtDur(ms: number): string {
    const total = Math.max(0, Math.round(ms / 1000));
    if (total < 60) return `${total}s`;
    const minutes = Math.floor(total / 60);
    if (minutes < 60) return `${minutes}m${String(total % 60).padStart(2, '0')}s`;
    return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}m`;
}

function fmtAt(at: number): string {
    const date = new Date(at);
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/** 标题：服务端给的人话标题，缺省退回命令首行 */
function titleOf(row: JobRunRow): string {
    const title = row.title ?? row.command.split('\n')[0] ?? row.command;
    return title.trim() === '' ? row.id : title.trim();
}

/** 状态观感：运行中不写「运行中」（idle 的绿点是「活着」，与「在动」是两件事） */
function stateOf(row: JobRunRow): { label: string; dot: string; text: string } {
    if (row.state === 'running') return { label: '在跑', dot: 'bg-emerald-500', text: 'text-emerald-600' };
    if (row.state === 'exited' && (row.exitCode ?? 0) === 0)
        return { label: '退出码 0', dot: 'bg-muted-foreground/40', text: 'text-muted-foreground' };
    if (row.state === 'killed') return { label: '被停掉', dot: 'bg-amber-500', text: 'text-amber-600' };
    if (row.state === 'lost') return { label: '已失联', dot: 'bg-amber-500', text: 'text-amber-600' };
    if (row.state === 'failed')
        return {
            label: row.exitCode === null || row.exitCode === undefined ? '失败' : `失败（${row.exitCode}）`,
            dot: 'bg-destructive',
            text: 'text-destructive',
        };
    return {
        label: row.exitCode === null || row.exitCode === undefined ? row.state : `退出码 ${row.exitCode}`,
        dot: 'bg-muted-foreground/40',
        text: 'text-muted-foreground',
    };
}

/**
 * run 账本的界面副本。轮询间隔按「有没有在跑的」切换，开着明细时更快一档
 * （展开输出尾巴时要能追着长）。
 */
function useJobs(active: boolean): { rows: JobRunRow[]; error: string | null; reload: () => void } {
    const [rows, setRows] = React.useState<JobRunRow[]>([]);
    const [error, setError] = React.useState<string | null>(null);
    const [tick, setTick] = React.useState(0);
    const running = rows.some(isRunning);

    React.useEffect(() => {
        let alive = true;
        const pull = () => {
            const api = jobsApi();
            if (api === undefined) return;
            void api
                .list()
                .then((back) => {
                    if (!alive) return;
                    setRows(back.rows);
                    setError(null);
                })
                .catch((err: unknown) => {
                    if (!alive) return;
                    setError(err instanceof Error ? err.message : String(err));
                });
        };
        pull();
        const every = active || running ? POLL_RUNNING_MS : POLL_IDLE_MS;
        const timer = setInterval(pull, every);
        return () => {
            alive = false;
            clearInterval(timer);
        };
    }, [active, running, tick]);

    const reload = React.useCallback(() => setTick((value) => value + 1), []);
    return { rows, error, reload };
}

// ─── 明细抽屉 ─────────────────────────────────────────────

function OutputTail({ row }: { row: JobRunRow }) {
    const [tail, setTail] = React.useState<{ text: string; droppedBytes: number } | null>(null);
    const [error, setError] = React.useState<string | null>(null);

    React.useEffect(() => {
        let alive = true;
        const pull = () => {
            const api = jobsApi();
            if (api === undefined) return;
            void api
                .tail(row.id, 60)
                .then((back) => {
                    if (!alive) return;
                    setTail(
                        back.found && back.tail !== undefined
                            ? { text: back.tail.text, droppedBytes: back.tail.droppedBytes }
                            : { text: '', droppedBytes: 0 },
                    );
                    setError(null);
                })
                .catch((err: unknown) => {
                    if (!alive) return;
                    setError(err instanceof Error ? err.message : String(err));
                });
        };
        pull();
        // 在跑的那条输出还在长：跟着拉；终态拉一次就够
        if (!isRunning(row))
            return () => {
                alive = false;
            };
        const timer = setInterval(pull, 2000);
        return () => {
            alive = false;
            clearInterval(timer);
        };
    }, [row.id, row.state]);

    if (error !== null) return <p className="px-3 py-2 text-xs text-destructive">读输出失败：{error}</p>;
    if (tail === null) return <p className="px-3 py-2 text-xs text-muted-foreground">读输出…</p>;
    return (
        <div className="px-3 pb-2">
            <pre className="max-h-56 overflow-auto rounded border bg-muted/40 p-2 font-mono text-xs leading-relaxed">
                {tail.text === '' ? '（没有输出）' : tail.text}
            </pre>
            {tail.droppedBytes > 0 && (
                <p className="mt-1 text-xs text-muted-foreground">
                    尾部之前还有 {tail.droppedBytes} 字节没显示（只留末尾 60 行）
                </p>
            )}
            <p className="mt-1 font-mono text-xs text-muted-foreground">日志 {row.logPath}</p>
        </div>
    );
}

function SourceCell({ source }: { source: JobSource }) {
    const inner =
        source.kind === 'task' && source.projectName !== undefined ? (
            <>
                <span className="shrink-0 text-muted-foreground">{source.projectName}/</span>
                <span className="min-w-0 truncate">{source.taskName ?? source.label}</span>
            </>
        ) : (
            <span className="min-w-0 truncate">{source.label}</span>
        );
    if (source.chatId === undefined || source.href === undefined) {
        return (
            <span
                data-job-source={source.kind}
                title={source.detail}
                className="flex w-[150px] shrink-0 items-center text-xs text-muted-foreground"
            >
                {inner}
            </span>
        );
    }
    const targetId = source.chatId;
    return (
        <a
            href={source.href}
            data-job-source={source.kind}
            title={source.detail}
            onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                actions.select(targetId);
            }}
            className="flex w-[150px] shrink-0 items-center text-xs text-foreground underline-offset-2 hover:underline"
        >
            {inner}
        </a>
    );
}

function DetailRow({
    row,
    now,
    onKilled,
    chats,
}: {
    row: JobRunRow;
    now: number;
    onKilled: () => void;
    chats: readonly Chat[];
}) {
    const [open, setOpen] = React.useState(false);
    const [killing, setKilling] = React.useState(false);
    const state = stateOf(row);
    const source = jobSourceOf(row, chats);
    const running = isRunning(row);
    const dur = running ? Math.max(0, now - row.startedAt) : row.durationMs;
    const kill = () => {
        setKilling(true);
        const api = jobsApi();
        if (api === undefined) {
            setKilling(false);
            return;
        }
        void api
            .kill(row.id)
            .then(() => onKilled())
            .catch(() => undefined)
            .finally(() => setKilling(false));
    };
    return (
        <div className="border-b last:border-b-0">
            <div
                role="button"
                tabIndex={0}
                onClick={() => setOpen((value) => !value)}
                onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        setOpen((value) => !value);
                    }
                }}
                className="flex cursor-pointer items-center gap-2 px-3 py-2 hover:bg-muted/40"
            >
                <span className={`size-1.5 shrink-0 rounded-full ${state.dot}`} />
                <span className={`w-[86px] shrink-0 text-xs ${state.text}`}>{state.label}</span>
                <span className="min-w-0 flex-1 truncate font-mono text-xs" title={row.command}>
                    {titleOf(row)}
                </span>
                {/* u67：启动来源（全局 bot / 系统级 job / 项目 / 任务） */}
                <SourceCell source={source} />
                {/* 结局无人接：这条跑完了，但起它的房间已不在 —— 没人被叫醒，日志只能自己来翻 */}
                {row.delivered === false && (
                    <span
                        title="结局无人接：起它的房间已删或成员已退 —— 后台任务跑完了，但没人收到通知（日志仍在）"
                        className="shrink-0 rounded border border-amber-500/40 px-1 text-xs text-amber-600"
                    >
                        无人接
                    </span>
                )}
                <span className="ml-auto shrink-0 text-xs tabular-nums text-muted-foreground">
                    {fmtDur(dur)}
                    <span className="ml-1 opacity-60">{fmtAt(row.startedAt)}</span>
                </span>
                <span
                    className="w-[64px] shrink-0 truncate text-right font-mono text-xs text-muted-foreground/80"
                    title={row.id}
                >
                    {row.id}
                </span>
                {running ? (
                    <Button
                        variant="outline"
                        size="xs"
                        onClick={(event) => {
                            event.stopPropagation();
                            kill();
                        }}
                        disabled={killing}
                        title="按进程组停止（与 agent 的 job kill 同一入口）"
                        className="shrink-0 gap-1"
                    >
                        <Square className="size-2.5" />
                        {killing ? '停止中' : '停止'}
                    </Button>
                ) : (
                    <span className="w-[42px] shrink-0" />
                )}
                <ChevronUp className={`size-3 shrink-0 text-muted-foreground ${open ? '' : 'rotate-180'}`} />
            </div>
            {open && (
                <div className="border-t bg-card">
                    <div className="grid grid-cols-[auto_1fr] gap-x-3 px-3 py-1.5 text-xs text-muted-foreground">
                        <span>来源</span>
                        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                            <span>{source.detail}</span>
                            {source.chatId !== undefined && source.href !== undefined && (
                                <a
                                    href={source.href}
                                    onClick={(event) => {
                                        event.preventDefault();
                                        event.stopPropagation();
                                        actions.select(source.chatId ?? '');
                                    }}
                                    className="text-primary underline underline-offset-2"
                                >
                                    {source.kind === 'project' ? '打开项目' : source.kind === 'task' ? '打开任务' : '打开房间'}
                                </a>
                            )}
                        </span>
                        <span>命令</span>
                        <span className="font-mono">{row.command}</span>
                        <span>目录</span>
                        <span className="font-mono">{row.cwd}</span>
                        {row.pid !== undefined && (
                            <>
                                <span>进程组</span>
                                <span className="font-mono">{row.pid}</span>
                            </>
                        )}
                        {row.error !== undefined && (
                            <>
                                <span>错误</span>
                                <span className="text-destructive">{row.error}</span>
                            </>
                        )}
                    </div>
                    <OutputTail row={row} />
                </div>
            )}
        </div>
    );
}

function JobsDrawer({
    rows,
    now,
    onClose,
    onKilled,
    chats,
    filter,
    onFilterChange,
    chatCount,
    allCount,
    hasCurrentChat,
}: {
    rows: JobRunRow[];
    now: number;
    onClose: () => void;
    onKilled: () => void;
    chats: readonly Chat[];
    filter: 'chat' | 'all';
    onFilterChange: (next: 'chat' | 'all') => void;
    chatCount: number;
    allCount: number;
    hasCurrentChat: boolean;
}) {
    const [height, setHeight] = React.useState(66.666);
    const [max, setMax] = React.useState(false);
    const running = rows.filter(isRunning);

    const startDrag = (event: React.PointerEvent) => {
        event.preventDefault();
        const startY = event.clientY;
        const startH = height;
        const onMove = (ev: PointerEvent) => {
            const delta = ((startY - ev.clientY) / window.innerHeight) * 100;
            setMax(false);
            setHeight(Math.min(100, Math.max(12, startH + delta)));
        };
        const onUp = () => {
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
    };

    // 贴顶全宽（diy1 TrafficDrawer / UsageDrawer 同款）：抽屉不挡输入框与刚发的那条消息。
    // 遮罩 / Esc / 焦点还原交给官方 Sheet（side=top），高度与拖拽手势仍归我们自己 ——
    // 官方的 Sheet 没有「拖动改标高」这件事，那是这套界面的定制需求。
    return (
        <Sheet open onOpenChange={(next) => !next && onClose()}>
            <SheetContent
                side="top"
                showCloseButton={false}
                className="h-auto gap-0 overflow-hidden p-0"
                style={{ height: max ? '100vh' : `${height}vh` }}
            >
                <div className="flex shrink-0 items-center gap-2 border-b px-4 py-2">
                    <ListTree className="size-3.5 text-muted-foreground" />
                    <span className="text-xs font-medium">后台任务</span>
                    {/* u67：两个入口合并后的范围过滤（当前会话 / 全部会话） */}
                    <div className="inline-flex items-center rounded-md border p-0.5" role="tablist" aria-label="后台任务范围">
                        <button
                            type="button"
                            role="tab"
                            aria-selected={filter === 'chat'}
                            disabled={!hasCurrentChat}
                            onClick={() => onFilterChange('chat')}
                            className={`rounded px-1.5 py-0.5 text-xs disabled:opacity-50 ${filter === 'chat' ? 'bg-muted text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
                        >
                            当前会话 {chatCount}
                        </button>
                        <button
                            type="button"
                            role="tab"
                            aria-selected={filter === 'all'}
                            onClick={() => onFilterChange('all')}
                            className={`rounded px-1.5 py-0.5 text-xs ${filter === 'all' ? 'bg-muted text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
                        >
                            全部会话 {allCount}
                        </button>
                    </div>
                    <span className="text-xs text-muted-foreground">
                        {running.length === 0 ? '没有在跑的' : `${running.length} 个在跑`} · 共 {rows.length} 条
                    </span>
                    <Button
                        variant="ghost"
                        size="icon-xs"
                        onClick={() => setMax((value) => !value)}
                        title={max ? '还原高度' : '最大化'}
                        className="ml-auto"
                    >
                        {max ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
                    </Button>
                    <Button variant="ghost" size="icon-xs" onClick={onClose} title="关闭">
                        <X className="size-3.5" />
                    </Button>
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto">
                    {rows.length === 0 ? (
                        <p className="px-4 py-6 text-xs text-muted-foreground">
                            {allCount === 0
                                ? '这张表还是空的 —— agent 起过 `bash` 的后台任务才会出现'
                                : '当前会话没有后台任务 —— 切到「全部会话」看别的会话'}
                        </p>
                    ) : (
                        rows.map((row) => (
                            <DetailRow key={row.id} row={row} now={now} onKilled={onKilled} chats={chats} />
                        ))
                    )}
                </div>
                {/* 底边拖拽手柄：向上拖更高（与 diy1 的抽屉同一手势） */}
                <div
                    className="absolute inset-x-0 bottom-0 h-1.5 cursor-row-resize hover:bg-primary/40"
                    title="拖动调整高度"
                    onPointerDown={startDrag}
                />
            </SheetContent>
        </Sheet>
    );
}

/**
 * 后台任务面板：**不挂在输入框上**，由外壳（标题栏那颗「后台任务 N」）打开。
 *
 * u67：原输入框底栏那颗「后台任务」chip 与标题栏这颗合并成这一份 ——
 * 顶部可按「当前会话 / 全部会话」过滤；当前会话档用 `belongsToChat` 收窄。
 * 「结局无人接」恰恰发生在**房间被删之后** —— 那时没有会话面，这份面板仍然能开、
 * 切到「全部会话」看得到（房间删了也不丢）。
 *
 * **由宿主条件挂载**（`{open && <JobsPanel … />}`）而不是自带 `open` 开关：`useJobs` 的
 * 轮询是「拉了就一直拉」，关着不卸载就等于每 5s 白跑一趟 —— 账本不该为一张看不见的面板买账。
 */
export function JobsPanel({ onClose }: { onClose: () => void }) {
    const { rows, reload } = useJobs(true);
    const { id: chatId } = useAddress();
    const chats = useChats();
    const [now, setNow] = React.useState(() => Date.now());
    const [filter, setFilter] = React.useState<'chat' | 'all'>(chatId === '' ? 'all' : 'chat');

    // 没有当前会话（设置 / 用量页）时「当前会话」不可选
    React.useEffect(() => {
        if (chatId === '') setFilter('all');
    }, [chatId]);

    // 秒表：只在本机跳
    React.useEffect(() => {
        if (!rows.some(isRunning)) return;
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
    }, [rows]);

    const chatRows = React.useMemo(
        () => (chatId === '' ? [] : rows.filter((row) => belongsToChat(row, chatId))),
        [rows, chatId],
    );
    const visible = filter === 'chat' ? chatRows : rows;
    return (
        <JobsDrawer
            rows={visible}
            now={now}
            onClose={onClose}
            onKilled={reload}
            chats={chats}
            filter={filter}
            onFilterChange={setFilter}
            chatCount={chatRows.length}
            allCount={rows.length}
            hasCurrentChat={chatId !== ''}
        />
    );
}
