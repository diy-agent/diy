// MigrationScreen.tsx —— 库还没迁完时主 app 的那一屏。
//
// 为什么要它（2026-11-27 用户裁定：迁移页并进主 app 当路由，不再单开端口）：
// 库的迁移是同步跑的，`createDiy2App()` 一装配就会把迁移做完 —— 页面永远看不到过程。
// 所以服务端先只读探一次，有待迁移就把 app 装成「迁移态」；UI 一问就知道自己在哪种态，
// 渲染这一屏而不是工作台。迁完服务端换成真 app，这一屏收到 `ready` 就叫浏览器刷新。

import { useCallback, useEffect, useRef, useState } from 'react';

import { Badge } from '@diy-agent/ui-shadcn';
import { Button } from '@diy-agent/ui-shadcn';
import { Card } from '@diy-agent/ui-shadcn';

/** 一条计划项（服务端 `migrationPlan()` 的输出） */
interface PlanItem {
    step: string;
    from: string;
    to: string;
    note: string;
    rows: number;
    /** 动态说明（如「会搬 31 条 / 58.7MB」）；没有就不显示 */
    detail?: string;
    /** 数据体检：旧资源还在不在（只用于展示，**不是**「待迁移」判据） */
    done: boolean;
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
    version?: { applied: number; total: number };
    plan?: PlanItem[];
    steps?: Array<{ id: string; title: string }>;
    /** 跑过之后文件又被改了的迁移（Flyway 式 checksum）：已迁的库不会重放它 */
    drift?: Array<{ id: string; recorded: string; current: string }>;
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
    const [openPlan, setOpenPlan] = useState(false);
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

    // 打开页面先问「我在哪种态」：迁移态要显示计划与版本，不能先渲染工作台
    useEffect(() => {
        void fetch('/api/migrate/state')
            .then((response) => response.json() as Promise<MigrateState>)
            .then(setState)
            .catch((error: unknown) => setState({ mode: 'migrate', error: String(error) }));
    }, []);

    useEffect(() => () => source.current?.close(), []);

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

    const plan = state.plan ?? [];
    // 「待迁移」只认版本表（`recorded`），不认数据体检（`done`）：
    // 数据长得不像迁过了不该把人拦在迁移页 —— 那正是「迁完之后还老回迁移页」的病根。
    // 跑完了就不再信初始计划：迁完之后「待迁移」应该归零（计划是打开页面那一刻快照的）。
    const todo = phase === 'done' ? [] : plan.filter((item) => !item.recorded);
    const settled = events.filter((event) => event.state !== 'running');
    const total = state.steps?.length ?? plan.length;
    const finished = phase === 'done' ? total : settled.filter((event) => event.state !== 'failed').length;
    const percent = total === 0 ? 0 : Math.round((finished / total) * 100);
    const version = phase === 'done' ? { applied: total, total } : state.version;
    const drift = state.drift ?? [];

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

    return (
        <Shell>
            <div className="w-full max-w-2xl space-y-4">
                <div>
                    <div className="text-lg font-semibold">{verdict}</div>
                    <div className="mt-1 text-sm text-muted-foreground">
                        共 {total} 项{todo.length > 0 ? `，其中 ${String(todo.length)} 项待迁移` : '，全部已就位'}
                        {version === undefined ? '' : ` · 库版本 ${String(version.applied)} / ${String(version.total)}`}
                    </div>
                </div>

                {drift.length > 0 ? (
                    <Card className="border-amber-500/40 bg-amber-500/5 p-3 text-sm">
                        <div className="font-medium">有 {drift.length} 条迁移在跑过之后被改过</div>
                        <div className="mt-1 text-muted-foreground">
                            {drift.map((item) => item.id).join(' · ')}
                            —— 已记账的迁移不会重放，本次改动不生效；要生效请新开一条迁移。
                        </div>
                    </Card>
                ) : null}

                {phase === 'idle' && todo.length > 0 ? (
                    <div className="text-sm text-muted-foreground">
                        待迁移 {todo.length} 项：{todo.map((item) => item.to).join(' · ')}
                    </div>
                ) : null}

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

                <Card className="p-0">
                    <button
                        type="button"
                        className="flex w-full items-center justify-between px-3 py-2 text-sm"
                        onClick={() => {
                            setOpenPlan((open) => !open);
                        }}
                    >
                        <span>迁移规划（{plan.length} 项）</span>
                        <span className="text-muted-foreground">{openPlan ? '收起' : '展开'}</span>
                    </button>
                    {openPlan ? (
                        <div className="divide-y divide-border border-t border-border">
                            {plan.map((item) => (
                                <div key={item.step} className="flex items-center gap-2 px-3 py-2 text-sm">
                                    <span className="w-40 shrink-0 truncate text-muted-foreground">{item.from}</span>
                                    <span className="text-muted-foreground">→</span>
                                    <span className="flex-1 truncate" title={item.note}>
                                        {item.to}
                                    </span>
                                    {item.detail === undefined ? (
                                        item.rows >= 0 ? (
                                            <span className="shrink-0 text-muted-foreground">{item.rows} 行</span>
                                        ) : null
                                    ) : (
                                        <span className="shrink-0 text-muted-foreground">{item.detail}</span>
                                    )}
                                    <Badge variant={item.recorded ? 'secondary' : 'default'}>
                                        {item.recorded ? '已迁移' : '待迁移'}
                                    </Badge>
                                </div>
                            ))}
                        </div>
                    ) : null}
                </Card>

            </div>
        </Shell>
    );
}

function Shell({ children }: { children: React.ReactNode }): React.JSX.Element {
    return <div className="flex min-h-screen items-center justify-center bg-background p-6">{children}</div>;
}
