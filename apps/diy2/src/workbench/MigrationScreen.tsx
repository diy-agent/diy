// MigrationScreen.tsx —— 库还没迁完时主 app 的那一屏。
//
// 为什么要它（2026-11-27 用户裁定：迁移页并进主 app 当路由，不再单开端口）：
// 库的迁移是同步跑的，`createDiy2App()` 一装配就会把迁移做完 —— 页面永远看不到过程。
// 所以服务端先只读探一次，有待迁移就把 app 装成「迁移态」；UI 一问就知道自己在哪种态，
// 渲染这一屏而不是工作台。迁完服务端换成真 app，这一屏收到 `ready` 就叫浏览器刷新。
//
// 2026-12-11 改：这一屏只表达**版本差集**（「库版本 61 / 86 · 本次 25 项」），
// 不再把历史 86 条平铺在首位、也不再拿 86 当进度分母。计划详情（rows / detail）
// 按需向 `/api/migrate/plan` 取 —— 它对大库要几秒，不该挡首屏。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { Bot, Minus } from 'lucide-react';

import { createHttpClient } from '@diy-agent/agent-client';
import type { AgentItem, AgentStepInfo } from '@diy-agent/agent-protocol';
import {
    AgentProvider,
    formatQuotedMessage,
    normalizeQuoteText,
    useAgent,
    useAgentContext,
    usePageBridge,
} from '@diy-agent/agent-ui';
import {
    BotAvatar as ShadcnBotAvatar,
    ChatViewMarkdown,
    ChatViewProvider,
    ChatViewSurface,
    CompactPanel,
    LiveStatusLine as SharedLiveStatusLine,
    MessageAttachments as ShadcnMessageAttachments,
    ModelConfigChip,
    agentSnapshotToTimeline,
    useComposerAttachments,
    type ChatViewPorts,
    type ModelSelectOption,
} from '@diy-agent/agent-ui-shadcn';
import { moneyText, tokenText } from '@diy-agent/chat-core';
import {
    Badge,
    Button,
    Card,
    Dialog,
    DialogContent,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
    Slider,
    cn,
} from '@diy-agent/ui-shadcn';

/** 一条计划项（服务端 `migrationPlan()` 的输出；只在「要看详情」时才有） */
interface PlanItem {
    step: string;
    from: string;
    to: string;
    note: string;
    rows: number;
    /** 动态说明（如「31 条 / 58.7MB」）；没有就不显示 */
    detail?: string;
    /** 版本表里有没有它 —— 这才是「迁没迁」的真源 */
    recorded: boolean;
}

/** 一步的进度事件 */
interface StepEvent {
    id: string;
    title: string;
    state: 'running' | 'done' | 'skipped' | 'failed';
    changes?: number;
    note?: string;
    durationMs?: number;
    progress?: { done: number; total: number };
}

interface MigrateState {
    mode: 'migrate';
    version?: { applied: number; total: number; unknown?: string[] };
    /** 本次要迁移的（版本差集：代码里有、库里没记账）—— 首屏就靠它 */
    missing?: Array<{ id: string; title: string }>;
    /** 计划详情：null / undefined = 还没取 */
    plan?: PlanItem[] | null;
    /** 服务端正在算计划详情 */
    planPending?: boolean;
    /** 全部静态步骤（只在「已迁移」折叠里用） */
    steps?: Array<{ id: string; title: string }>;
    /** 跑过之后文件又被改了的迁移（Flyway 式 checksum）：已迁的库不会重放它 */
    drift?: Array<{ id: string }>;
    /** 迁移子进程还在跑 */
    running?: boolean;
    /** 迁移跑完了，但服务端还在装配真 app（这段空窗里刷新会落回这一屏） */
    switching?: boolean;
    error?: string;
}

type Phase = 'idle' | 'running' | 'failed' | 'done';

/** 迁移进程跑完后的结果（服务端的 `summary` 事件） */
interface Summary {
    offloadCheck?: string;
    sessionCheck?: string;
    backup?: string;
    dbBytesBefore?: number;
    dbBytesAfter?: number;
    durationMs?: number;
}

const STATE_LABEL: Record<StepEvent['state'], string> = {
    running: '进行中',
    done: '完成',
    skipped: '跳过',
    failed: '失败',
};

export function MigrationScreen(): React.JSX.Element {
    const [state, setState] = useState<MigrateState | null>(null);
    const [phase, setPhase] = useState<Phase>('idle');
    const [events, setEvents] = useState<StepEvent[]>([]);
    const [log, setLog] = useState<string[]>([]);
    const [summary, setSummary] = useState<Summary | null>(null);
    /** 计划详情（惰性取：展开「要做什么」时才请求） */
    const [plan, setPlan] = useState<PlanItem[] | null>(null);
    const [openDetail, setOpenDetail] = useState(false);
    const [openHistory, setOpenHistory] = useState(false);
    /**
     * 「迁移已完成，正在等服务端换成真 app」。
     *
     * 为什么需要它（2026-11-29 实测）：换 app 要重新 openStore（大库 2~3s），这期间 `/` 仍是迁移页；
     * 用户看到「打开主界面」就点，刷新会**落回迁移页**，而且页面拿到的还是开始前的快照（26/27），
     * 于是一个已经迁完的库显示「开始迁移」——点了打在真 app 上，什么也不发生。
     * 所以：迁完之后不盲刷，先轮询到服务端真的 ready 再刷新。
     */
    const [switching, setSwitching] = useState(false);
    const source = useRef<EventSource | null>(null);
    /** 迁移助手（安全模式内存 bot）：可用性（对话走 AgentProvider + 与主 app 同一份 ChatViewSurface） */
    const [botAvailable, setBotAvailable] = useState<boolean | null>(null);
    const [botReason, setBotReason] = useState<string | undefined>(undefined);
    const agentClient = useMemo(() => createHttpClient({ baseUrl: '/api/migrate/agent' }), []);
    // 页面可访问性桥：服务端 read_page / run_code 来要快照时，拿当前 DOM 算一份 aria 树回传
    usePageBridge({ endpoint: '/api/migrate/page' });

    // 打开页面先问「我在哪种态」：迁移态要显示版本与待迁移项，不能先渲染工作台。
    // 这个接口现在是毫秒级（服务端不现算计划），首屏不会停在「读取库状态…」。
    useEffect(() => {
        void fetch('/api/migrate/state')
            .then((response) => response.json() as Promise<MigrateState>)
            .then(setState)
            .catch((error: unknown) => setState({ mode: 'migrate', error: String(error) }));
    }, []);

    useEffect(() => () => source.current?.close(), []);

    // 迁移助手：只问「模型可不可用」（对话走 /api/migrate/agent 的 AgentProvider）
    useEffect(() => {
        let stopped = false;
        void fetch('/api/migrate/bot')
            .then((response) => response.json() as Promise<{ available?: boolean; reason?: string }>)
            .then((body) => {
                if (stopped) return;
                setBotAvailable(body.available === true);
                setBotReason(body.reason);
            })
            .catch(() => {
                if (!stopped) setBotAvailable(false);
            });
        return () => {
            stopped = true;
        };
    }, []);

    // 迁完之后（或页面上写着「正在切换」时）轮询到服务端真的 ready 再刷新。
    // 判据用 `switching` / 全部 recorded —— **不能**用 `done`：数据体检的判据会误导
    // （比如 017 那种「每房一个成员」，数据一变就 false），那正是「迁完还回迁移页」的老病根。
    useEffect(() => {
        if (!switching && !state?.switching) return;
        let stopped = false;
        const timer = window.setInterval(() => {
            void fetch('/api/migrate/state')
                .then((response) => response.json() as Promise<{ mode?: string }>)
                .then((next) => {
                    if (stopped) return;
                    if (next.mode !== 'migrate') {
                        window.clearInterval(timer);
                        location.reload();
                    }
                })
                .catch(() => {
                    /* 服务端正在换 app，稍后重试 */
                });
        }, 400);
        return () => {
            stopped = true;
            window.clearInterval(timer);
        };
    }, [switching, state?.switching]);

    // 展开「要做什么」时才去取计划详情；服务端首次回 202（它也算几秒），
    // 之后每 800ms 再来问一次 —— 同步计算期间请求会排队，拿到就是算完了。
    useEffect(() => {
        if (!openDetail || plan !== null) return;
        let stopped = false;
        let timer = 0;
        const tick = async (): Promise<void> => {
            try {
                const response = await fetch('/api/migrate/plan');
                const body = (await response.json()) as { items?: PlanItem[] | null };
                if (stopped) return;
                if (body.items != null) {
                    setPlan(body.items);
                    return;
                }
            } catch {
                /* 服务端正在算 / 正在换 app，稍后重试 */
            }
            if (!stopped) timer = window.setTimeout(() => void tick(), 800);
        };
        timer = window.setTimeout(() => void tick(), 0);
        return () => {
            stopped = true;
            window.clearTimeout(timer);
        };
    }, [openDetail, plan]);

    const start = useCallback(() => {
        setPhase('running');
        setEvents([]);
        setLog([]);
        setSummary(null);
        const stream = new EventSource('/api/migrate/events');
        source.current = stream;
        // 必须等流真的连上再让服务端起跑：子进程起不来时服务端会**立即**广播 error，
        // 先 POST 后连流就会把那条唯一的红字丢掉 —— 页面于是永远停在「迁移中…」，
        // 既没有进度也没有日志（2026-11-27 实测）。
        stream.onopen = () => {
            void fetch('/api/migrate/start', { method: 'POST' });
        };
        stream.onmessage = (message: MessageEvent<string>) => {
            const payload = JSON.parse(message.data) as Record<string, unknown>;
            const kind = payload['kind'];
            if (kind === 'step') {
                const event = payload['event'] as StepEvent;
                setEvents((previous) => {
                    const next = previous.filter((item) => item.id !== event.id);
                    return [...next, event];
                });
            } else if (kind === 'plan') {
                // 服务端算完了计划详情（我们在展开态时收到的就是这个）
                setPlan(payload['items'] as PlanItem[]);
            } else if (kind === 'log' || kind === 'stderr') {
                setLog((previous) => [...previous.slice(-200), String(payload['text'] ?? '')]);
            } else if (kind === 'summary') {
                setSummary(payload as unknown as Summary);
            } else if (kind === 'error') {
                setLog((previous) => [...previous, String(payload['message'] ?? '')]);
                setPhase('failed');
            } else if (kind === 'closed') {
                // 注意：成功后**不能**在这里关流 —— 服务端紧接着还要广播 `ready`
                //（起真 app 是异步的），关了流就永远等不到那一帧，页面就不刷新。
                const code = Number(payload['code'] ?? -1);
                if (code === 0) {
                    setPhase('done');
                    // 不盲刷：等服务端真正换成真 app 再刷新（ready 事件 + 轮询两条腿）
                    setSwitching(true);
                } else {
                    stream.close();
                    setPhase('failed');
                }
            } else if (kind === 'ready') {
                // 服务端已经换成真 app：刷新进工作台
                stream.close();
                location.reload();
            }
        };
        stream.onerror = () => {
            stream.close();
            // 断流同样不能静默：停留在「迁移中…」比报错还难查
            setPhase((current) => (current === 'running' ? 'failed' : current));
            setLog((previous) =>
                previous.length > 0 ? previous : [...previous, '进度流断了：服务端没有响应（迁移进程可能已退出）'],
            );
        };
    }, []);

    if (state === null) {
        return <Shell>读取库状态…</Shell>;
    }
    if (state.error !== undefined) {
        return <Shell>读不到库：{state.error}</Shell>;
    }

    // 「待迁移」只认版本差集（服务端 cheapState 的 `missing`）—— 不认数据体检。
    // 跑完了就不再信初始快照：迁完之后「待迁移」应该归零。
    const missing = state.missing ?? [];
    const todo = phase === 'done' ? [] : missing;
    const pendingIds = new Set(missing.map((item) => item.id));
    const settled = events.filter((event) => event.state !== 'running');
    // 进度分母 = **本次**要跑几项，不是历史总数（2026-12-11 用户报的「86 项」不再出现）
    const total = phase === 'done' ? settled.length : Math.max(todo.length, settled.length);
    const finished = phase === 'done' ? total : settled.filter((event) => event.state !== 'failed').length;
    const percent = total === 0 ? 100 : Math.round((finished / total) * 100);
    const version = phase === 'done' ? { applied: state.version?.total ?? 0, total: state.version?.total ?? 0 } : state.version;
    const drift = state.drift ?? [];
    const steps = state.steps ?? [];
    const migrated = phase === 'done' ? [] : steps.filter((step) => !pendingIds.has(step.id));

    const waiting = phase === 'done' || switching || state.switching === true;
    const verdict =
        phase === 'running'
            ? '正在迁移…'
            : phase === 'failed'
              ? '迁移出错了'
              : waiting
                ? '✓ 迁移完成，正在打开主界面…'
                : todo.length === 0
                  ? '✓ 这个库已经是迁移后的状态'
                  : '等待开始';

    const eventOf = (id: string): StepEvent | undefined => events.find((event) => event.id === id);
    const planOf = (id: string): PlanItem | undefined => plan?.find((item) => item.step === id);

    return (
        <Shell>
            <div className="w-full max-w-2xl space-y-4">
                <div>
                    <div className="text-lg font-semibold">{verdict}</div>
                    <div className="mt-1 text-sm text-muted-foreground">
                        {version === undefined ? '' : `库版本 ${String(version.applied)} / ${String(version.total)}`}
                        {todo.length > 0
                            ? ` · 本次 ${String(todo.length)} 项待迁移`
                            : version === undefined
                              ? ''
                              : ' · 全部已就位'}
                    </div>
                </div>

                {drift.length > 0 ? (
                    <Card className="border-amber-500/40 bg-amber-500/5 p-3 text-sm">
                        <div className="font-medium">有 {drift.length} 条迁移在跑过之后被改过</div>
                        <div className="mt-1 text-muted-foreground">
                            {drift.map((item) => item.id).join(' · ')}
                            —— 已记账的迁移不会重放 up()；计划/体检这类只读检查按新代码算。要改数据逻辑请新开一条迁移。
                        </div>
                    </Card>
                ) : null}

                {todo.length > 0 ? (
                    <Card className="divide-y divide-border p-0">
                        <div className="flex items-center justify-between px-3 py-2 text-sm">
                            <span className="font-medium">本次要做的 {todo.length} 项</span>
                            <button
                                type="button"
                                className="text-muted-foreground"
                                onClick={() => {
                                    setOpenDetail((open) => !open);
                                }}
                            >
                                {openDetail ? '收起详情' : '看详情'}
                            </button>
                        </div>
                        {todo.map((item) => {
                            const event = eventOf(item.id);
                            const detailItem = planOf(item.id);
                            const extra = event?.progress
                                ? `${String(event.progress.done)} / ${String(event.progress.total)}`
                                : detailItem === undefined
                                  ? openDetail && plan === null
                                      ? '读取中…'
                                      : undefined
                                  : (detailItem.detail ??
                                    (detailItem.rows >= 0 ? `${String(detailItem.rows)} 行` : undefined));
                            return (
                                <div key={item.id} className="flex items-start gap-2 px-3 py-2 text-sm">
                                    <Badge variant={event?.state === 'failed' ? 'destructive' : 'secondary'}>
                                        {event === undefined ? '待迁移' : STATE_LABEL[event.state]}
                                    </Badge>
                                    <div className="min-w-0 flex-1">
                                        <div className="truncate" title={item.title}>
                                            {item.title}
                                        </div>
                                        {openDetail && detailItem !== undefined ? (
                                            <div className="mt-1 text-muted-foreground">{detailItem.note}</div>
                                        ) : null}
                                    </div>
                                    {extra === undefined ? null : (
                                        <span className="shrink-0 text-muted-foreground">{extra}</span>
                                    )}
                                </div>
                            );
                        })}
                    </Card>
                ) : null}

                {todo.length > 0 ? (
                    <>
                        <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                            <div
                                className="h-full rounded-full bg-primary transition-[width] duration-300"
                                style={{ width: `${String(percent)}%` }}
                            />
                        </div>
                        <div className="flex items-center justify-between text-sm text-muted-foreground">
                            <span>
                                {finished} / {total}
                            </span>
                            <span>{phase === 'running' ? (settled.at(-1)?.title ?? '') : ''}</span>
                        </div>
                    </>
                ) : null}

                <div className="flex items-center gap-3">
                    {phase === 'running' ? <Button disabled>迁移中…</Button> : null}

                    {phase === 'failed' ? <Button onClick={start}>重新迁移</Button> : null}

                    {phase === 'idle' && todo.length > 0 ? <Button onClick={start}>开始迁移</Button> : null}

                    {/* 迁完了（或刷新回这一屏时库已迁完）：等服务端换好再刷新，别让用户点一个
                        打空处的「打开主界面」。轮询在 effect 里，这里只负责进入等待态。 */}
                    {phase === 'idle' && todo.length === 0 && !waiting ? (
                        <Button
                            onClick={() => {
                                setSwitching(true);
                            }}
                        >
                            打开主界面 →
                        </Button>
                    ) : null}

                    {waiting ? (
                        <>
                            <Button
                                onClick={() => {
                                    location.reload();
                                }}
                            >
                                现在刷新
                            </Button>
                            <span className="text-sm text-muted-foreground">
                                服务端正在装配主界面（大库要几秒）—— 好了会自动进入；等不及可点「现在刷新」
                            </span>
                        </>
                    ) : null}
                </div>

                {/* 日志框紧跟按钮：迁移出问题时第一眼看的就是这里（2026-11-30 用户要求） */}
                {log.length > 0 ? (
                    <pre className="max-h-60 overflow-auto rounded-md border border-border bg-muted p-3 text-xs whitespace-pre-wrap text-muted-foreground">
                        {log.join('\n')}
                    </pre>
                ) : null}

                {events.length > 0 ? (
                    <Card className="divide-y divide-border p-0">
                        {settled.map((event) => (
                            <div key={event.id} className="flex items-center gap-3 px-3 py-2 text-sm">
                                <Badge variant={event.state === 'failed' ? 'destructive' : 'secondary'}>
                                    {STATE_LABEL[event.state]}
                                </Badge>
                                <span className="flex-1 truncate">{event.title}</span>
                                {event.progress === undefined ? null : (
                                    <span className="text-muted-foreground">
                                        {event.progress.done} / {event.progress.total}
                                    </span>
                                )}
                                {event.durationMs === undefined ? null : (
                                    <span className="text-muted-foreground">
                                        {Math.max(1, Math.round(event.durationMs / 1000))}s
                                    </span>
                                )}
                                {event.note === undefined ? null : (
                                    <span className="max-w-60 truncate text-muted-foreground">{event.note}</span>
                                )}
                            </div>
                        ))}
                    </Card>
                ) : null}

                {summary === null ? null : (
                    <Card className="space-y-1 p-3 text-sm">
                        <div className="font-medium">迁移结果</div>
                        {summary.dbBytesBefore !== undefined && summary.dbBytesBefore > 0 ? (
                            <div className="text-muted-foreground">
                                库体积 {(summary.dbBytesBefore / 1048576).toFixed(1)}MB →{' '}
                                {((summary.dbBytesAfter ?? summary.dbBytesBefore) / 1048576).toFixed(1)}MB
                            </div>
                        ) : null}
                        {summary.offloadCheck === undefined ? null : (
                            <div className="text-muted-foreground">外置校验：{summary.offloadCheck}</div>
                        )}
                        {summary.sessionCheck === undefined ? null : (
                            <div className="text-muted-foreground">会话校验：{summary.sessionCheck}</div>
                        )}
                        {summary.backup === undefined ? null : (
                            <div className="truncate text-muted-foreground">备份：{summary.backup}</div>
                        )}
                        {summary.durationMs === undefined ? null : (
                            <div className="text-muted-foreground">
                                总耗时 {(summary.durationMs / 1000).toFixed(1)}s
                            </div>
                        )}
                    </Card>
                )}

                {/* 迁移助手：迁移态里主程序还没起，只有这一个内存会话能问 / 能查（上下文 / 技能 / 文件工具与主 app 同款） */}
                {botAvailable === null ? null : (
                    <FloatingAssistant available={botAvailable} {...(botReason === undefined ? {} : { reason: botReason })}>
                        <AgentProvider client={agentClient} threadId="migrate">
                            <MigrateAssistantChat />
                        </AgentProvider>
                    </FloatingAssistant>
                )}

                {/* 历史只留一行计数：这次要做什么已经在上面了，把 86 条平铺出来只是噪音 */}
                {migrated.length > 0 ? (
                    <Card className="p-0">
                        <button
                            type="button"
                            className="flex w-full items-center justify-between px-3 py-2 text-sm"
                            onClick={() => {
                                setOpenHistory((open) => !open);
                            }}
                        >
                            <span>已迁移 {migrated.length} 项</span>
                            <span className="text-muted-foreground">{openHistory ? '收起' : '展开'}</span>
                        </button>
                        {openHistory ? (
                            <div className="divide-y divide-border border-t border-border">
                                {migrated.map((step) => (
                                    <div key={step.id} className="truncate px-3 py-2 text-sm text-muted-foreground">
                                        {step.title}
                                    </div>
                                ))}
                            </div>
                        ) : null}
                    </Card>
                ) : null}
            </div>
        </Shell>
    );
}

function Shell({ children }: { children: React.ReactNode }): React.JSX.Element {
    return <div className="flex min-h-screen items-center justify-center bg-background p-6">{children}</div>;
}

// ── 迁移助手：悬浮头像助手（默认展开在右侧 / 可拖动；模型选择 / 压缩 / 金额）──────

const ASSIST_POS_KEY = 'diy2:migrate-assistant.pos';

const ASSIST_DEFAULT_W = 384;
const ASSIST_DEFAULT_H = 640;
const ASSIST_MIN_W = 320;
const ASSIST_MIN_H = 300;

interface AssistantLayout {
    x: number;
    y: number;
    w: number;
    h: number;
}

function readAssistantLayout(): AssistantLayout | null {
    try {
        const raw = localStorage.getItem(ASSIST_POS_KEY);
        if (raw === null) return null;
        const parsed = JSON.parse(raw) as Partial<AssistantLayout>;
        if (typeof parsed.x !== 'number' || typeof parsed.y !== 'number') return null;
        return {
            x: parsed.x,
            y: parsed.y,
            w: typeof parsed.w === 'number' ? parsed.w : ASSIST_DEFAULT_W,
            h: typeof parsed.h === 'number' ? parsed.h : ASSIST_DEFAULT_H,
        };
    } catch {
        return null;
    }
}

function clampAssistantLayout(layout: AssistantLayout): AssistantLayout {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const w = Math.max(Math.min(ASSIST_MIN_W, vw), Math.min(layout.w, vw));
    const h = Math.max(Math.min(ASSIST_MIN_H, vh), Math.min(layout.h, vh));
    const x = Math.min(Math.max(0, layout.x), Math.max(0, vw - w));
    const y = Math.min(Math.max(0, layout.y), Math.max(0, vh - h));
    return { x, y, w, h };
}

/**
 * 悬浮外壳：默认展开、贴右垂直居中；标题栏（或折叠态头像）可拖动，脱手记位置（localStorage）；
 * 标题栏右侧收起成头像球（点击展开）。
 */
function FloatingAssistant({
    available,
    reason,
    children,
}: {
    available: boolean;
    reason?: string;
    children: React.ReactNode;
}): React.JSX.Element {
    const [open, setOpen] = useState(true);
    const [layout, setLayout] = useState<AssistantLayout | null>(() => readAssistantLayout());
    const [dragging, setDragging] = useState(false);
    const [resizing, setResizing] = useState(false);
    const rootRef = useRef<HTMLDivElement | null>(null);
    const dragRef = useRef<{ dx: number; dy: number; moved: boolean; startX: number; startY: number } | null>(null);
    const resizeRef = useRef<{ startX: number; startY: number; x: number; y: number; w: number; h: number } | null>(null);
    const suppressClickRef = useRef(false);
    const endDragRef = useRef<(() => void) | null>(null);

    // 卸载时把挂着的拖动监听摘掉
    useEffect(() => () => endDragRef.current?.(), []);

    // 位置/尺寸写盘（拖动/调大小中不写，脱手后再落）
    useEffect(() => {
        if (dragging || resizing) return;
        try {
            if (layout === null) localStorage.removeItem(ASSIST_POS_KEY);
            else localStorage.setItem(ASSIST_POS_KEY, JSON.stringify(layout));
        } catch {
            /* 存储不可用：本次会话仍生效 */
        }
    }, [layout, dragging, resizing]);

    // 视口变小 → 夹回可视区
    useEffect(() => {
        if (layout === null) return;
        const onResize = (): void => {
            setLayout((prev) => {
                if (prev === null) return prev;
                const next = clampAssistantLayout(prev);
                return next.x === prev.x && next.y === prev.y && next.w === prev.w && next.h === prev.h
                    ? prev
                    : next;
            });
        };
        window.addEventListener('resize', onResize);
        return () => window.removeEventListener('resize', onResize);
    }, [layout === null]);

    // 拖动：pointermove/up 挂 window（不依赖指针留在框内）；不用 setPointerCapture
    //（pointerdown 就捕获会抢掉内部的 click，拖太快又会漏 move —— 同 ChaosDock 的经验）
    const beginDrag = (event: React.PointerEvent<HTMLElement>): void => {
        if (event.button !== 0) return;
        const target = event.target as HTMLElement;
        if (target.closest('input,textarea,select,a,[data-no-drag]') !== null) return;
        const el = rootRef.current;
        if (el === null) return;
        suppressClickRef.current = false;
        const rect = el.getBoundingClientRect();
        const size = { w: rect.width, h: rect.height };
        const drag = {
            dx: event.clientX - rect.left,
            dy: event.clientY - rect.top,
            moved: false,
            startX: event.clientX,
            startY: event.clientY,
        };
        dragRef.current = drag;
        setDragging(true);
        const onMove = (e: PointerEvent): void => {
            if (dragRef.current !== drag) return;
            if (!drag.moved && (Math.abs(e.clientX - drag.startX) > 4 || Math.abs(e.clientY - drag.startY) > 4)) {
                drag.moved = true;
            }
            if (!drag.moved) return;
            // 拖的是位置：宽高保持（展开态 = 当前面板尺寸；折叠态 = 记下的面板尺寸或缺省）
            const w = layout?.w ?? (open ? size.w : ASSIST_DEFAULT_W);
            const h = layout?.h ?? (open ? size.h : ASSIST_DEFAULT_H);
            const maxX = Math.max(0, window.innerWidth - Math.min(size.w, window.innerWidth));
            const maxY = Math.max(0, window.innerHeight - Math.min(size.h, window.innerHeight));
            setLayout({
                x: Math.min(Math.max(0, e.clientX - drag.dx), maxX),
                y: Math.min(Math.max(0, e.clientY - drag.dy), maxY),
                w,
                h,
            });
        };
        const finish = (): void => {
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', finish);
            window.removeEventListener('pointercancel', finish);
            endDragRef.current = null;
            dragRef.current = null;
            setDragging(false);
            if (drag.moved) suppressClickRef.current = true;
        };
        endDragRef.current = finish;
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', finish);
        window.addEventListener('pointercancel', finish);
    };

    // 调大小（拖右下角）：pointer capture 在把手上，move/up 走把手的事件
    const beginResize = (event: React.PointerEvent<HTMLElement>): void => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        const el = rootRef.current;
        if (el === null) return;
        const rect = el.getBoundingClientRect();
        resizeRef.current = {
            startX: event.clientX,
            startY: event.clientY,
            x: rect.left,
            y: rect.top,
            w: rect.width,
            h: rect.height,
        };
        try {
            event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
            /* 已释放 */
        }
        setResizing(true);
    };

    const moveResize = (event: React.PointerEvent<HTMLElement>): void => {
        const r = resizeRef.current;
        if (r === null) return;
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const w = Math.max(ASSIST_MIN_W, Math.min(r.w + (event.clientX - r.startX), vw - r.x));
        const h = Math.max(ASSIST_MIN_H, Math.min(r.h + (event.clientY - r.startY), vh - r.y));
        setLayout({ x: r.x, y: r.y, w, h });
    };

    const endResize = (event: React.PointerEvent<HTMLElement>): void => {
        if (resizeRef.current === null) return;
        resizeRef.current = null;
        setResizing(false);
        try {
            event.currentTarget.releasePointerCapture(event.pointerId);
        } catch {
            /* 已释放 */
        }
    };

    const anchorClass = layout === null ? 'right-4 top-1/2 -translate-y-1/2' : '';
    const layoutStyle: React.CSSProperties = layout === null ? {} : { left: layout.x, top: layout.y };
    const panelStyle: React.CSSProperties =
        layout === null
            ? { width: 'min(384px, calc(100vw - 1rem))', height: 'min(640px, calc(100vh - 2rem))' }
            : { left: layout.x, top: layout.y, width: layout.w, height: layout.h };

    if (!open) {
        return (
            <div
                ref={rootRef}
                data-migrate-assistant
                className={cn('fixed z-40 select-none', anchorClass, dragging ? 'cursor-grabbing' : 'cursor-grab')}
                style={layoutStyle}
                onPointerDown={beginDrag}
            >
                <button
                    type="button"
                    className="flex size-12 items-center justify-center rounded-full border border-border bg-background shadow-lg hover:bg-muted"
                    title="迁移助手（可拖动 · 点击展开）"
                    aria-label="展开迁移助手"
                    onClick={() => {
                        if (suppressClickRef.current) {
                            suppressClickRef.current = false;
                            return;
                        }
                        setOpen(true);
                        setLayout((prev) => (prev === null ? null : clampAssistantLayout(prev)));
                    }}
                >
                    <Bot className="size-5 text-primary" aria-hidden />
                </button>
            </div>
        );
    }

    return (
        <div
            ref={rootRef}
            data-migrate-assistant
            className={cn(
                'fixed z-40 flex flex-col overflow-hidden rounded-xl border border-border bg-background text-sm shadow-2xl',
                anchorClass,
                (dragging || resizing) && 'select-none',
            )}
            style={panelStyle}
        >
            <div
                className={cn(
                    'flex shrink-0 items-center gap-2 border-b border-border bg-muted/40 px-3 py-2 select-none',
                    dragging ? 'cursor-grabbing' : 'cursor-grab',
                )}
                title="拖动移动悬浮框"
                onPointerDown={(event) => {
                    if ((event.target as HTMLElement).closest('button') !== null) return;
                    beginDrag(event);
                }}
            >
                <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
                    <Bot className="size-3.5" aria-hidden />
                </span>
                <div className="min-w-0">
                    <div className="font-medium">迁移助手</div>
                    <div className="truncate text-xs text-muted-foreground">内存会话 · 可用文件 / 命令工具（不读库）</div>
                </div>
                <Button
                    variant="ghost"
                    size="icon-xs"
                    className="ml-auto text-muted-foreground"
                    title="收起成头像"
                    aria-label="收起迁移助手"
                    onClick={() => {
                        setOpen(false);
                    }}
                >
                    <Minus aria-hidden />
                </Button>
            </div>
            <div className="migrate-assistant min-h-0 flex-1 overflow-hidden">
                {available ? (
                    children
                ) : (
                    <div className="p-3 text-sm text-muted-foreground">{reason ?? '模型不可用'}</div>
                )}
            </div>
            {/* 右下角：拖动调宽高（含最小尺寸，夹在视口内） */}
            <div
                data-no-drag
                role="separator"
                aria-label="拖动调整悬浮窗大小"
                title="拖动调整宽高"
                className="absolute right-0 bottom-0 z-10 flex size-4 cursor-nwse-resize items-end justify-end p-0.5 text-muted-foreground"
                onPointerDown={beginResize}
                onPointerMove={moveResize}
                onPointerUp={endResize}
                onPointerCancel={endResize}
            >
                <span className="pointer-events-none block size-2 rounded-br-sm border-r-2 border-b-2 border-current" aria-hidden />
            </div>
        </div>
    );
}

interface UsageTurnRow {
    index: number;
    inputTokens: number;
    outputTokens: number;
    cost: number;
    priced: boolean;
    steps: number;
}

/** 按轮汇总用量与金额（同主 app 口径：只累加有价目的步，USD 原生价） */
function summarizeUsage(items: readonly AgentItem[]): UsageTurnRow[] {
    const turns: UsageTurnRow[] = [];
    let cur: UsageTurnRow | undefined;
    for (const item of items) {
        if (item.type === 'chat' && item.author?.role === 'human') {
            cur = { index: turns.length + 1, inputTokens: 0, outputTokens: 0, cost: 0, priced: false, steps: 0 };
            turns.push(cur);
            continue;
        }
        if (item.type !== 'step') continue;
        const info = item.data?.['stepInfo'] as AgentStepInfo | undefined;
        if (info === undefined) continue;
        if (cur === undefined) {
            cur = { index: turns.length + 1, inputTokens: 0, outputTokens: 0, cost: 0, priced: false, steps: 0 };
            turns.push(cur);
        }
        cur.steps += 1;
        cur.inputTokens += info.usage?.inputTokens ?? 0;
        cur.outputTokens += info.usage?.outputTokens ?? 0;
        if (info.cost !== undefined) {
            cur.cost += info.cost;
            cur.priced = true;
        }
    }
    return turns.filter((turn) => turn.steps > 0);
}

/** 输入框底栏的「金额统计」chip：累计 tokens/金额 + 点击弹层看每轮明细 */
function CostSummary({
    items,
    liveTurnCost,
    liveUsage,
}: {
    items: readonly AgentItem[];
    liveTurnCost?: number;
    liveUsage?: { inputTokens?: number; outputTokens?: number };
}): React.JSX.Element | null {
    const [open, setOpen] = useState(false);
    const rows = useMemo(() => summarizeUsage(items), [items]);
    const totalSteps = rows.reduce((sum, row) => sum + row.steps, 0);
    const liveTokens = (liveUsage?.inputTokens ?? 0) + (liveUsage?.outputTokens ?? 0);
    if (totalSteps === 0 && liveTurnCost === undefined && liveTokens === 0) return null;
    const inputTokens = rows.reduce((sum, row) => sum + row.inputTokens, 0);
    const outputTokens = rows.reduce((sum, row) => sum + row.outputTokens, 0);
    const totalTokens = inputTokens + outputTokens + liveTokens;
    const totalCost = rows.reduce((sum, row) => sum + row.cost, 0) + (liveTurnCost ?? 0);
    const priced = rows.some((row) => row.priced) || liveTurnCost !== undefined;
    const costLabel = priced ? moneyText(totalCost) : '未定价';
    return (
        <Dialog open={open} onOpenChange={setOpen}>
            <DialogTrigger
                render={
                    <Button
                        variant="outline"
                        size="xs"
                        className="gap-1 text-muted-foreground tabular-nums"
                        title={`本次助手会话累计: ${tokenText(totalTokens)} tokens · ${costLabel}（同主 app 口径：USD 原生价）—— 点击看每轮明细`}
                        aria-label="查看用量与金额"
                    />
                }
            >
                <span>{tokenText(totalTokens)} tokens</span>
                <span>·</span>
                <span>{costLabel}</span>
            </DialogTrigger>
            <DialogContent className="sm:max-w-lg">
                <DialogHeader>
                    <DialogTitle>迁移助手 · 用量与金额</DialogTitle>
                </DialogHeader>
                <div className="space-y-3 text-sm">
                    <div className="grid grid-cols-2 gap-2 text-xs">
                        <div>
                            <div className="text-muted-foreground">累计 tokens</div>
                            <div className="tabular-nums">
                                {tokenText(totalTokens)}（in {tokenText(inputTokens)} / out {tokenText(outputTokens)}）
                            </div>
                        </div>
                        <div>
                            <div className="text-muted-foreground">累计金额</div>
                            <div className="tabular-nums">{costLabel}</div>
                        </div>
                    </div>
                    {rows.length > 0 ? (
                        <table className="w-full border-collapse text-xs">
                            <thead>
                                <tr>
                                    <th className="border border-border px-1.5 py-1 text-left font-medium">轮</th>
                                    <th className="border border-border px-1.5 py-1 text-left font-medium">tokens</th>
                                    <th className="border border-border px-1.5 py-1 text-left font-medium">金额</th>
                                </tr>
                            </thead>
                            <tbody>
                                {rows.map((row) => (
                                    <tr key={row.index}>
                                        <td className="border border-border px-1.5 py-1">#{row.index}</td>
                                        <td className="border border-border px-1.5 py-1 tabular-nums">
                                            {tokenText(row.inputTokens + row.outputTokens)}（{row.steps} 步）
                                        </td>
                                        <td className="border border-border px-1.5 py-1 tabular-nums">
                                            {row.priced ? moneyText(row.cost) : '未定价'}
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    ) : null}
                    <div className="text-xs text-muted-foreground">
                        口径同主 app：models.dev 原生价（USD），只累加有价目的步；没有价目的标「未定价」。
                    </div>
                </div>
            </DialogContent>
        </Dialog>
    );
}

type MigrateLiveStatusLineProps = React.ComponentProps<NonNullable<ChatViewPorts['LiveStatusLine']>>;
function MigrateLiveStatusLine(props: MigrateLiveStatusLineProps): React.JSX.Element {
    const { conversation } = useAgentContext();
    const progress = conversation.progress;
    return <SharedLiveStatusLine {...props} {...(progress === undefined ? {} : { progress })} />;
}

const MIGRATE_ASSISTANT_AUTHOR = { id: 'migrate-bot', name: '迁移助手', color: '#71717a', role: 'bot' as const };

/** 与主 app 同一份聊天渲染（ChatViewSurface）的最小端口 */
const MIGRATE_PORTS: ChatViewPorts = {
    LiveStatusLine: MigrateLiveStatusLine,
    Markdown: ({ text, onFenceAction }) => (
        <ChatViewMarkdown text={text} {...(onFenceAction === undefined ? {} : { onFenceAction })} />
    ),
    MessageAttachments: ({ refs, read, onOpenImage }) => (
        <ShadcnMessageAttachments
            {...(refs === undefined ? {} : { refs })}
            {...(read === undefined ? {} : { read })}
            {...(onOpenImage === undefined ? {} : { onOpenImage })}
        />
    ),
    BotAvatar: ({ author, size }) => (
        <ShadcnBotAvatar
            {...(author === undefined
                ? {}
                : { author: { id: author.id, name: author.name, color: author.color, role: author.role } })}
            {...(size === undefined ? {} : { size })}
        />
    ),
};

/** 悬浮窗里的对话：与主 app 同一份 ChatViewSurface（按轮 / 过程折叠组 / 结算行）+ 底栏 extras */
function MigrateAssistantChat(): React.JSX.Element {
    const { items, running, streaming, liveTurn, contextUsage, compact, model, models, skills } = useAgent();
    const agentContext = useAgentContext();
    const [draftText, setDraftText] = useState('');
    const [ctxTab, setCtxTab] = useState<'recall' | 'summary' | 'reset'>('recall');
    const [keepTurns, setKeepTurns] = useState(2);
    const [compacting, setCompacting] = useState(false);
    const [compactError, setCompactError] = useState<string | undefined>(undefined);
    /** 选中的页面文字（引用给助手的暂存；发送时拼成 markdown 引用块带上问题） */
    const [quote, setQuote] = useState<string | null>(null);
    /** 当前选区上的「引用给助手」按钮（null = 不显示） */
    const [selectionQuote, setSelectionQuote] = useState<{ text: string; x: number; y: number } | null>(null);

    // 选中页面文字 → 选区旁弹「引用给助手」（输入框 / 编辑区里的选区不算）
    useEffect(() => {
        const update = (): void => {
            const selection = window.getSelection();
            if (selection === null || selection.rangeCount === 0 || selection.isCollapsed) {
                setSelectionQuote(null);
                return;
            }
            const text = normalizeQuoteText(selection.toString());
            if (text === undefined) {
                setSelectionQuote(null);
                return;
            }
            const anchor = selection.anchorNode;
            const anchorEl =
                anchor === null ? null : anchor.nodeType === 1 ? (anchor as Element) : anchor.parentElement;
            if (anchorEl !== null && anchorEl.closest('input, textarea, [contenteditable="true"]') !== null) {
                setSelectionQuote(null);
                return;
            }
            const rect = selection.getRangeAt(0).getBoundingClientRect();
            if (rect.width === 0 && rect.height === 0) {
                setSelectionQuote(null);
                return;
            }
            setSelectionQuote({
                text,
                x: Math.min(Math.max(rect.left, 8), Math.max(8, window.innerWidth - 120)),
                y: Math.max(rect.top - 36, 8),
            });
        };
        document.addEventListener('mouseup', update);
        document.addEventListener('keyup', update);
        document.addEventListener('selectionchange', update);
        return () => {
            document.removeEventListener('mouseup', update);
            document.removeEventListener('keyup', update);
            document.removeEventListener('selectionchange', update);
        };
    }, []);

    const currentKey = model?.modelKey ?? '';
    const defaultKey = model?.defaultModelKey ?? '';
    const effectiveKey = currentKey === '' ? defaultKey : currentKey;
    const selectedModel =
        models.find((option) => option.modelKey === effectiveKey) ??
        models.find((option) => option.modelKey === currentKey);
    const efforts = selectedModel?.efforts ?? [];

    const modelOptions = useMemo<ModelSelectOption[]>(
        () =>
            models.map((option) => ({
                key: option.modelKey,
                providerId: option.provider,
                providerName: option.providerName ?? option.provider,
                account: option.account ?? '',
                modelId: option.model,
                modelName: option.label ?? option.model,
                enabled: true,
                ...(option.contextWindow === undefined ? {} : { contextWindow: option.contextWindow }),
            })),
        [models],
    );

    const entries = useMemo(
        () =>
            agentSnapshotToTimeline(
                { items, running, ...(streaming === undefined ? {} : { streaming }) },
                {
                    ...(liveTurn === undefined ? {} : liveTurn),
                    author: MIGRATE_ASSISTANT_AUTHOR,
                },
            ),
        [items, running, streaming, liveTurn],
    );
    const upload = useMemo(() => {
        const put = agentContext.client.putAttachment;
        return put === undefined ? undefined : (input: Parameters<typeof put>[0]) => put(input);
    }, [agentContext.client]);
    const attachments = useComposerAttachments({
        ...(upload === undefined ? {} : { putAttachment: upload }),
        resetKey: agentContext.threadId,
    });
    const draft = useMemo(
        () => ({
            text: draftText,
            setText: setDraftText,
            clearIfMatches: (text: string) => {
                setDraftText((prev) => (prev === text || prev.trim() === text ? '' : prev));
            },
        }),
        [draftText],
    );

    const runCompact = async (): Promise<void> => {
        setCompacting(true);
        setCompactError(undefined);
        try {
            if (ctxTab === 'reset') {
                await compact({ reset: true });
            } else {
                await compact({ keepTurns, ...(ctxTab === 'summary' ? { summarize: true } : {}) });
            }
        } catch (error) {
            setCompactError(error instanceof Error ? error.message : String(error));
        } finally {
            setCompacting(false);
        }
    };

    const composerExtras = (
        <div className="flex flex-wrap items-center gap-1.5">
            <CostSummary
                items={items}
                {...(liveTurn?.cost === undefined ? {} : { liveTurnCost: liveTurn.cost })}
                {...(liveTurn?.usage === undefined ? {} : { liveUsage: liveTurn.usage })}
            />
            <CompactPanel
                variant="popover"
                side="up"
                rows={
                    contextUsage?.tokens === undefined
                        ? []
                        : [
                              {
                                  key: 'migrate',
                                  tokens: contextUsage.tokens,
                                  ...(contextUsage.windowTokens === undefined
                                      ? {}
                                      : { windowTokens: contextUsage.windowTokens }),
                              },
                          ]
                }
                tabs={[
                    { id: 'recall', label: '找回记忆' },
                    { id: 'summary', label: '摘要' },
                    { id: 'reset', label: '清零' },
                ]}
                tab={ctxTab}
                onTabChange={(value) => {
                    setCtxTab(value === 'reset' ? 'reset' : value === 'summary' ? 'summary' : 'recall');
                }}
                onRun={() => {
                    void runCompact();
                }}
                runLabel="运行"
                runDisabled={compacting}
                busy={compacting}
                {...(compactError === undefined ? {} : { note: compactError })}
            >
                {ctxTab !== 'reset' ? (
                    <div className="mt-2 space-y-2 text-xs text-muted-foreground">
                        <div className="flex items-baseline justify-between">
                            <span>
                                保留 <span className="font-medium text-foreground tabular-nums">{keepTurns}</span> 轮
                            </span>
                            <span className="opacity-60">按轮次折叠更早消息</span>
                        </div>
                        <Slider
                            min={0}
                            max={10}
                            step={1}
                            value={keepTurns}
                            onValueChange={(value) => {
                                if (typeof value === 'number') setKeepTurns(value);
                            }}
                            aria-label="压缩时保留最近几轮"
                        />
                    </div>
                ) : null}
            </CompactPanel>
            <ModelConfigChip
                modelValue={currentKey}
                modelLabel={
                    selectedModel?.label ?? (currentKey !== '' ? currentKey : defaultKey !== '' ? defaultKey : '缺省模型')
                }
                effort={model?.reasoningEffort ?? ''}
                efforts={efforts}
                options={modelOptions}
                onPickModel={(key) => {
                    void agentContext.setModel({ modelKey: key });
                }}
                onChangeEffort={(effort) => {
                    void agentContext.setModel({ reasoningEffort: effort });
                }}
                effortTitle="迁移助手"
                effortHint="模型与推理强度按本页会话保存（内存）；「缺省」= 交给模型/服务商。"
            />
        </div>
    );

    const composerAbove =
        quote === null ? undefined : (
            <div
                className="mb-2 flex items-start gap-2 rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-xs"
                data-quote-preview
            >
                <span className="shrink-0 font-medium text-muted-foreground">引用</span>
                <span className="min-w-0 flex-1 line-clamp-2 whitespace-pre-wrap text-muted-foreground">{quote}</span>
                <button
                    type="button"
                    className="shrink-0 text-muted-foreground hover:text-foreground"
                    title="取消引用"
                    aria-label="取消引用"
                    onClick={() => {
                        setQuote(null);
                    }}
                >
                    ×
                </button>
            </div>
        );

    return (
        <>
            <ChatViewProvider ports={MIGRATE_PORTS}>
                <ChatViewSurface
                    chatId={agentContext.threadId}
                    entries={entries}
                    onStopBot={() => {
                        void agentContext.stop();
                    }}
                    composerAbove={composerAbove}
                    composer={{
                        running,
                        extras: composerExtras,
                        draft,
                        skills,
                        mentionCandidates: [],
                        attachments,
                        placeholder: '问迁移助手…',
                        send: (text, refs) => {
                            const body = quote === null ? text : formatQuotedMessage(quote, text);
                            return agentContext.send(body, refs).then(() => {
                                setQuote(null);
                            });
                        },
                        cancel: () => {
                            void agentContext.stop();
                        },
                    }}
                />
            </ChatViewProvider>
            {selectionQuote === null
                ? null
                : createPortal(
                      <button
                          type="button"
                          data-quote-selection
                          className="fixed z-50 rounded-md border border-border bg-popover px-2 py-1 text-xs text-popover-foreground shadow-md hover:bg-muted"
                          style={{ left: selectionQuote.x, top: selectionQuote.y }}
                          onMouseDown={(event) => {
                              event.preventDefault();
                          }}
                          onClick={() => {
                              setQuote(selectionQuote.text);
                              setSelectionQuote(null);
                              window.getSelection()?.removeAllRanges();
                          }}
                      >
                          引用给助手
                      </button>,
                      document.body,
                  )}
        </>
    );
}
