// MaintenanceView.tsx —— 「设置 → 维护任务」：系统维护类后台任务的任务列表（#136）。
//
// 用户给的口径：「diy2 的系统维护类任务（如执行内容清理 retention sweep 等）应做成后台任务列表 ——
// 配置/管理页里能看到、能启动、能停止、有固定周期，类似数据同步/任务系统那样可管理；
// 系统不忙时少批量慢慢做，必要时开 worker 做；一定要受控可见。」
//
// 一行一条任务，信息层次：
//   · 标题 / 状态徽章 / id / 说明；
//   · 状态行：上次运行（结果 · 耗时）、下次自动运行、正在跑的进度；
//   · 动作区：「按周期自动运行」开关、周期（小时）、「运行」「停止」；
//   · 最近运行记录（新的在前，最多 5 条）。
//
// 状态是**现算**的（服务端调度器 + 落盘运行记录），刷新就是真相；有任务在跑时 1.5s 自动刷新。

import { diy2, type MaintenanceTaskRow } from '@diy-agent/entity-chat';
import { Alert, AlertDescription, AlertTitle, Badge, Button, Input, Switch } from '@diy-agent/ui-shadcn';
import * as React from 'react';

type RunRecord = MaintenanceTaskRow['recentRuns'][number];

const STATUS_TEXT: Record<RunRecord['status'], string> = {
    ok: '成功',
    error: '失败',
    cancelled: '已停止',
};

function stateText(task: MaintenanceTaskRow): string {
    if (task.running) return task.trigger === 'manual' ? '运行中（手动）' : '运行中（定时）';
    if (!task.enabled) return '已关闭';
    return '空闲';
}

function stateClass(task: MaintenanceTaskRow): string {
    if (task.running) return 'border-transparent bg-sky-500/10 text-sky-500';
    if (!task.enabled) return 'border-border bg-transparent text-muted-foreground';
    if (task.lastRun?.status === 'error') return 'border-transparent bg-destructive/15 text-destructive';
    return 'border-transparent bg-primary/15 text-primary';
}

function timeOf(at: number | null): string {
    if (at === null) return '—';
    return new Date(at).toLocaleString();
}

function durationOf(ms: number): string {
    if (ms < 1000) return `${String(Math.max(0, Math.round(ms)))}ms`;
    const seconds = ms / 1000;
    if (seconds < 60) return `${seconds.toFixed(1)}s`;
    return `${String(Math.floor(seconds / 60))}m ${String(Math.round(seconds % 60))}s`;
}

export function MaintenanceView() {
    const [tasks, setTasks] = React.useState<MaintenanceTaskRow[] | null>(null);
    const [listError, setListError] = React.useState<string | null>(null);
    const [busy, setBusy] = React.useState<string | null>(null);
    /** 按行：这一步没成的错误（行内错误框用） */
    const [errors, setErrors] = React.useState<Record<string, string>>({});
    /** 按行：周期输入框的草稿（失焦 / 回车才提交） */
    const [intervalDraft, setIntervalDraft] = React.useState<Record<string, string>>({});

    const load = React.useCallback(async (): Promise<void> => {
        try {
            const back = await diy2.maintenance.list();
            setTasks(back.tasks);
            setListError(null);
            /* **不在这里清行内错误**：act / patch 的 finally 都会调 load()，
               清掉就等于「动作失败 → 立刻刷新 → 错误框被抹掉」。 */
        } catch (cause) {
            setListError(cause instanceof Error ? cause.message : String(cause));
        }
    }, []);

    React.useEffect(() => {
        void load();
    }, [load]);

    const anyRunning = tasks?.some((task) => task.running) ?? false;
    React.useEffect(() => {
        // 有任务在跑时勤一点看进度；空闲时 10s 一次（下次运行 / 别的页面触发的运行）
        const timer = window.setInterval(() => void load(), anyRunning ? 1500 : 10_000);
        return () => window.clearInterval(timer);
    }, [anyRunning, load]);

    const clearError = (id: string): void => {
        setErrors((prev) => {
            if (prev[id] === undefined) return prev;
            const next = { ...prev };
            delete next[id];
            return next;
        });
    };

    const failWith = (id: string, cause: unknown): void => {
        setErrors((prev) => ({ ...prev, [id]: cause instanceof Error ? cause.message : String(cause) }));
    };

    const act = async (task: MaintenanceTaskRow, action: 'run' | 'stop'): Promise<void> => {
        setBusy(`${task.id}:${action}`);
        try {
            if (action === 'run') await diy2.maintenance.run(task.id);
            else await diy2.maintenance.stop(task.id);
            clearError(task.id);
        } catch (cause) {
            failWith(task.id, cause);
        } finally {
            setBusy(null);
            await load();
        }
    };

    const patch = async (task: MaintenanceTaskRow, input: { enabled?: boolean; intervalHours?: number }): Promise<void> => {
        setBusy(`${task.id}:config`);
        try {
            await diy2.maintenance.config({ id: task.id, ...input });
            clearError(task.id);
        } catch (cause) {
            failWith(task.id, cause);
        } finally {
            setBusy(null);
            await load();
        }
    };

    const commitInterval = (task: MaintenanceTaskRow): void => {
        const draft = intervalDraft[task.id];
        if (draft === undefined) return;
        setIntervalDraft((prev) => {
            const next = { ...prev };
            delete next[task.id];
            return next;
        });
        const hours = Number(draft);
        if (!Number.isFinite(hours) || hours <= 0) {
            failWith(task.id, `周期必须是正数（小时）：${draft}`);
            return;
        }
        if (hours !== task.intervalHours) void patch(task, { intervalHours: hours });
    };

    return (
        <div className="flex h-full min-h-0 flex-col overflow-y-auto p-4 text-sm">
            <div className="mb-1 flex items-center justify-between gap-2">
                <div>
                    <div className="font-medium">维护任务</div>
                    <div className="text-muted-foreground text-xs">
                        实例的周期性维护活（执行内容清理 / 调试产物清理 / 正文仓滚动淘汰）。按周期自动运行，也能手动起停；
                        系统忙时让路、分片慢慢做（重活在独立子进程里跑）。开关与周期记在{' '}
                        <code>~/.diy2/maintenance.json</code>
                    </div>
                </div>
                <Button variant="outline" size="sm" onClick={() => void load()}>
                    刷新
                </Button>
            </div>

            {listError !== null ? (
                <Alert variant="destructive" className="mt-2">
                    <AlertTitle>读不了维护任务列表</AlertTitle>
                    <AlertDescription>{listError}</AlertDescription>
                </Alert>
            ) : null}

            {tasks === null ? (
                <div className="text-muted-foreground mt-4 text-xs">读取中…</div>
            ) : tasks.length === 0 ? (
                <div className="text-muted-foreground mt-4 text-xs">这个实例没有注册维护任务。</div>
            ) : (
                <ul className="mt-3 flex flex-col gap-2">
                    {tasks.map((task) => {
                        const err = errors[task.id];
                        const last = task.lastRun;
                        const current = task.startedAt === null ? null : Date.now() - task.startedAt;
                        return (
                            <li key={task.id} className="border-border rounded-md border">
                                {/* ① 核心：标题 / 状态 / id / 说明 */}
                                <div className="px-3 pt-2">
                                    <div className="flex flex-wrap items-center gap-2">
                                        <span className="font-medium">{task.title}</span>
                                        <Badge variant="outline" className={stateClass(task)}>
                                            {stateText(task)}
                                        </Badge>
                                        <span className="text-muted-foreground text-xs">{task.id}</span>
                                    </div>
                                    <div className="text-muted-foreground mt-0.5 text-xs">{task.desc}</div>
                                    <div className="text-muted-foreground mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-xs">
                                        <span>
                                            上次运行：
                                            {last === null
                                                ? '还没有运行过'
                                                : `${timeOf(last.startedAt)} · ${last.trigger === 'manual' ? '手动' : '定时'} · ${STATUS_TEXT[last.status]} · ${durationOf(last.durationMs)}`}
                                        </span>
                                        <span>
                                            下次自动运行：
                                            {task.enabled
                                                ? task.nextRunAt === null
                                                    ? '—'
                                                    : timeOf(task.nextRunAt)
                                                : '已关闭（不自动运行）'}
                                        </span>
                                    </div>
                                    {last !== null ? (
                                        <div
                                            className={`mt-0.5 text-xs ${last.status === 'error' ? 'text-destructive' : 'text-muted-foreground'}`}
                                        >
                                            {last.summary}
                                        </div>
                                    ) : null}
                                    {task.running ? (
                                        <div className="mt-0.5 text-xs text-sky-500">
                                            进行中：{task.progress ?? '（刚开始）'}
                                            {current === null ? '' : ` · 已跑 ${durationOf(current)}`}
                                        </div>
                                    ) : null}
                                </div>

                                {/* ② 动作区：开关 / 周期 / 运行 / 停止 */}
                                <div className="flex flex-wrap items-center justify-end gap-2 px-3 py-2">
                                    <label className="text-muted-foreground flex items-center gap-1.5 text-xs">
                                        按周期自动运行
                                        <Switch
                                            checked={task.enabled}
                                            disabled={busy !== null}
                                            onCheckedChange={(next) => void patch(task, { enabled: next })}
                                        />
                                    </label>
                                    <label className="text-muted-foreground flex items-center gap-1.5 text-xs">
                                        每
                                        <Input
                                            className="w-20"
                                            value={intervalDraft[task.id] ?? String(task.intervalHours)}
                                            disabled={busy !== null}
                                            onChange={(event) =>
                                                setIntervalDraft((prev) => ({ ...prev, [task.id]: event.target.value }))
                                            }
                                            onBlur={() => commitInterval(task)}
                                            onKeyDown={(event) => {
                                                if (event.key === 'Enter') (event.target as HTMLInputElement).blur();
                                            }}
                                        />
                                        小时
                                    </label>
                                    <Button
                                        variant="outline"
                                        size="sm"
                                        disabled={busy !== null || task.running}
                                        onClick={() => void act(task, 'run')}
                                    >
                                        运行
                                    </Button>
                                    <Button
                                        variant="outline"
                                        size="sm"
                                        disabled={busy !== null || !task.running}
                                        onClick={() => void act(task, 'stop')}
                                    >
                                        停止
                                    </Button>
                                </div>

                                {/* ③ 失败：行内错误框 */}
                                {err !== undefined ? (
                                    <Alert variant="destructive" className="mx-3 mb-2">
                                        <AlertTitle>这一步没成</AlertTitle>
                                        <AlertDescription>
                                            <div className="whitespace-pre-line">{err}</div>
                                        </AlertDescription>
                                    </Alert>
                                ) : null}

                                {/* ④ 最近运行记录（新的在前） */}
                                {task.recentRuns.length > 0 ? (
                                    <div className="border-border border-t px-3 py-2">
                                        <div className="text-muted-foreground text-xs">最近运行</div>
                                        <ul className="mt-1 flex flex-col gap-1">
                                            {task.recentRuns.slice(0, 5).map((run) => (
                                                <li
                                                    key={run.id}
                                                    className="text-muted-foreground flex flex-wrap items-baseline gap-x-2 text-xs"
                                                >
                                                    <span>{timeOf(run.startedAt)}</span>
                                                    <span>{run.trigger === 'manual' ? '手动' : '定时'}</span>
                                                    <span
                                                        className={
                                                            run.status === 'ok'
                                                                ? 'text-emerald-500'
                                                                : run.status === 'error'
                                                                  ? 'text-destructive'
                                                                  : ''
                                                        }
                                                    >
                                                        {STATUS_TEXT[run.status]}
                                                    </span>
                                                    <span>{durationOf(run.durationMs)}</span>
                                                    <span className="text-foreground/80">{run.summary}</span>
                                                </li>
                                            ))}
                                        </ul>
                                    </div>
                                ) : null}
                            </li>
                        );
                    })}
                </ul>
            )}
        </div>
    );
}
