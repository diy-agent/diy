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

import { useCallback, useEffect, useRef, useState } from 'react';

import { Badge } from '@diy-agent/ui-shadcn';
import { Button } from '@diy-agent/ui-shadcn';
import { Card } from '@diy-agent/ui-shadcn';
import { Input } from '@diy-agent/ui-shadcn';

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

/** 迁移助手（临时内存 bot）的一条对话 */
interface BotTurn {
    role: 'human' | 'bot';
    text: string;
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
    /** 迁移助手（临时内存 bot）：可用性 + 对话 + 输入框 */
    const [botAvailable, setBotAvailable] = useState<boolean | null>(null);
    const [botReason, setBotReason] = useState<string | undefined>(undefined);
    const [turns, setTurns] = useState<BotTurn[]>([]);
    const [draft, setDraft] = useState('');
    const [asking, setAsking] = useState(false);
    const [botError, setBotError] = useState<string | undefined>(undefined);

    // 打开页面先问「我在哪种态」：迁移态要显示版本与待迁移项，不能先渲染工作台。
    // 这个接口现在是毫秒级（服务端不现算计划），首屏不会停在「读取库状态…」。
    useEffect(() => {
        void fetch('/api/migrate/state')
            .then((response) => response.json() as Promise<MigrateState>)
            .then(setState)
            .catch((error: unknown) => setState({ mode: 'migrate', error: String(error) }));
    }, []);

    useEffect(() => () => source.current?.close(), []);

    // 迁移助手：问一句「你是什么态」+ 拿回已有的对话（服务端内存里，刷新不丢）
    useEffect(() => {
        let stopped = false;
        void fetch('/api/migrate/bot')
            .then(
                (response) =>
                    response.json() as Promise<{
                        available?: boolean;
                        reason?: string;
                        turns?: BotTurn[];
                    }>,
            )
            .then((body) => {
                if (stopped) return;
                setBotAvailable(body.available === true);
                setBotReason(body.reason);
                setTurns(body.turns ?? []);
            })
            .catch(() => {
                if (!stopped) setBotAvailable(false);
            });
        return () => {
            stopped = true;
        };
    }, []);

    const ask = useCallback(() => {
        const text = draft.trim();
        if (text === '' || asking) return;
        setAsking(true);
        setBotError(undefined);
        setDraft('');
        void fetch('/api/migrate/chat', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text }),
        })
            .then(
                (response) =>
                    response.json() as Promise<{ reply?: string; turns?: BotTurn[]; error?: string }>,
            )
            .then((body) => {
                if (body.turns !== undefined) setTurns(body.turns);
                if (body.error !== undefined) setBotError(body.error);
            })
            .catch((error: unknown) => {
                setBotError(String(error));
            })
            .finally(() => {
                setAsking(false);
            });
    }, [draft, asking]);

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

                {/* 迁移助手：迁移态里主程序还没起，只有这一个内存 bot 能问 / 能查 */}
                {botAvailable === null ? null : (
                    <Card className="space-y-3 p-3">
                        <div className="flex items-baseline justify-between">
                            <span className="text-sm font-medium">迁移助手</span>
                            <span className="text-xs text-muted-foreground">临时内存 bot（不读库）</span>
                        </div>
                        {botAvailable ? (
                            <>
                                {turns.length === 0 ? (
                                    <div className="text-sm text-muted-foreground">
                                        问问这次要迁什么，或者让它看当前的迁移状态。
                                    </div>
                                ) : (
                                    <div className="max-h-72 space-y-2 overflow-auto">
                                        {turns.map((turn, index) => (
                                            <div
                                                key={`${String(index)}-${turn.role}`}
                                                className={
                                                    turn.role === 'human'
                                                        ? 'ml-8 rounded-lg bg-primary/10 px-3 py-2 text-sm whitespace-pre-wrap'
                                                        : 'mr-8 rounded-lg bg-muted px-3 py-2 text-sm whitespace-pre-wrap'
                                                }
                                            >
                                                {turn.text}
                                            </div>
                                        ))}
                                    </div>
                                )}
                                {botError === undefined ? null : (
                                    <div className="text-sm text-destructive">{botError}</div>
                                )}
                                <form
                                    className="flex items-center gap-2"
                                    onSubmit={(event) => {
                                        event.preventDefault();
                                        ask();
                                    }}
                                >
                                    <Input
                                        value={draft}
                                        placeholder="问迁移助手…"
                                        disabled={asking}
                                        onChange={(event) => {
                                            setDraft(event.target.value);
                                        }}
                                    />
                                    <Button type="submit" disabled={asking || draft.trim() === ''}>
                                        {asking ? '思考中…' : '发送'}
                                    </Button>
                                </form>
                            </>
                        ) : (
                            <div className="text-sm text-muted-foreground">
                                {botReason ?? '模型不可用'}
                            </div>
                        )}
                    </Card>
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
