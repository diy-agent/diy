// ServicesView.tsx —— 「设置 → 外部服务」这一页（##66，用户 2026-12-12）。
//
// 读者：想确认「崩溃收集（Bugsink）现在跑着没有 / 为什么没跑 / 端口被谁占了」的人。
// 之前只有 `diy2 service list` 与 dev 启动时那行日志 —— 要回答「现在到底什么状态」得开终端，
// 而这件事的答案本来就该在设置页里看得见。
//
// 两个口径写死在界面上（它们最容易被人误解）：
//   · 状态是**现算**的（服务端每次 list 都探端口 / pid / 健康）—— 所以「刷新」就是真相，不需要订阅；
//   · `autoStart` 是**下次启动**才生效的开关，与「现在起 / 停」是两件事，因此分成两处控件。

import { diy2, type ManagedServiceRow } from '@diy-agent/entity-chat';
import { Badge, Button, Switch } from '@diy-agent/ui-shadcn';
import * as React from 'react';

const STATE_TEXT: Record<ManagedServiceRow['state'], string> = {
    running: '运行中',
    starting: '启动中',
    failed: '失败',
    blocked: '端口被占',
    stopped: '已停',
};

/** 状态 → 徽标配色（只用语义 token，见 DESIGN.md：不写任意值） */
function stateClass(state: ManagedServiceRow['state']): string {
    switch (state) {
        case 'running':
            return 'border-transparent bg-primary/15 text-primary';
        case 'starting':
            return 'border-transparent bg-muted text-muted-foreground';
        case 'failed':
            return 'border-transparent bg-destructive/15 text-destructive';
        case 'blocked':
            return 'border-transparent bg-muted text-foreground';
        default:
            return 'border-border bg-transparent text-muted-foreground';
    }
}

function lineOf(row: ManagedServiceRow): string {
    const parts: string[] = [STATE_TEXT[row.state]];
    if (row.port !== null) parts.push(`:${String(row.port)}`);
    if (row.pid !== null) parts.push(`pid ${String(row.pid)}`);
    if (row.state === 'running' && !row.owned) parts.push('不是本实例起的');
    return parts.join(' · ');
}

/**
 * 端口上是不是**别人的进程**：`blocked`（探活不通、端口有人）或「在跑但不是本实例起的」。
 * 只有这两种情况才需要「强制重起」—— 正常在跑的服务不该看到这个按钮。
 */
function isForeign(row: ManagedServiceRow): boolean {
    if (row.state === 'blocked') return true;
    return row.state === 'running' && !row.owned;
}

export function ServicesView() {
    const [rows, setRows] = React.useState<ManagedServiceRow[] | null>(null);
    const [error, setError] = React.useState<string | null>(null);
    const [busy, setBusy] = React.useState<string | null>(null);
    const [openLog, setOpenLog] = React.useState<string | null>(null);
    /** 正在等「确认强杀」的那一行（行内二次确认，不弹窗：这个栏窄，弹窗还会把上下文盖住） */
    const [confirmForce, setConfirmForce] = React.useState<string | null>(null);
    const [logText, setLogText] = React.useState('');

    const load = React.useCallback(async (): Promise<void> => {
        try {
            const back = await diy2.services.list();
            setRows(back.services);
            /* **不在这里清错**：`act` / `toggle` 的 finally 都会调 `load()`，
               清掉就等于「动作失败 → 立刻刷新列表 → 错误横幅被抹掉」，人只看到按钮闪一下
               （真机验到：点「重起」被拒，界面上一个字都没留下）。改为只在动作成功时清。 */
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : String(cause));
        }
    }, []);

    React.useEffect(() => {
        void load();
    }, [load]);

    const act = async (
        row: ManagedServiceRow,
        action: 'start' | 'stop' | 'restart',
        force = false,
    ): Promise<void> => {
        setBusy(`${row.name}:${action}`);
        setConfirmForce(null);
        try {
            if (action === 'start') await diy2.services.start(row.name);
            else if (action === 'stop') await diy2.services.stop(row.name, force || undefined);
            else await diy2.services.restart(row.name, force || undefined);
            setError(null);
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : String(cause));
        } finally {
            setBusy(null);
            await load();
            if (openLog === row.name) await showLog(row.name);
        }
    };

    const showLog = async (name: string): Promise<void> => {
        try {
            const back = await diy2.services.logs(name, 40);
            setLogText(back.text);
        } catch (cause) {
            setLogText(cause instanceof Error ? cause.message : String(cause));
        }
    };

    const toggle = async (row: ManagedServiceRow, autoStart: boolean): Promise<void> => {
        setBusy(`${row.name}:config`);
        try {
            await diy2.services.config({ name: row.name, autoStart });
            setError(null);
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : String(cause));
        } finally {
            setBusy(null);
            await load();
        }
    };

    return (
        <div className="flex h-full min-h-0 flex-col overflow-y-auto p-4 text-sm">
            <div className="mb-1 flex items-center justify-between gap-2">
                <div>
                    <div className="font-medium">外部服务</div>
                    <div className="text-muted-foreground text-xs">
                        登记在 <code>~/.diy2/services/&lt;名字&gt;/service.json</code>
                        ，dev / 生产启动时按 autoStart 拉起；崩了会自己重起（连续 3 次停手）
                    </div>
                </div>
                <Button variant="outline" size="sm" onClick={() => void load()}>
                    刷新
                </Button>
            </div>

            {error !== null ? (
                <div className="bg-destructive/10 text-destructive mt-2 rounded-md px-3 py-2 text-xs">{error}</div>
            ) : null}

            {rows === null ? (
                <div className="text-muted-foreground mt-4 text-xs">读取中…</div>
            ) : rows.length === 0 ? (
                <div className="text-muted-foreground mt-4 text-xs">
                    还没有受管服务。建一个目录 <code>~/.diy2/services/&lt;名字&gt;/</code>，放一份 <code>service.json</code>
                    （command / args / cwd / port / path / autoStart），回来点刷新就能看见。
                </div>
            ) : (
                <ul className="mt-3 flex flex-col gap-2">
                    {rows.map((row) => (
                        <li key={row.name} className="border-border rounded-md border">
                            <div className="flex items-center justify-between gap-3 px-3 py-2">
                                <div className="min-w-0">
                                    <div className="flex items-center gap-2">
                                        <span className="font-medium">{row.name}</span>
                                        <Badge variant="outline" className={stateClass(row.state)}>
                                            {STATE_TEXT[row.state]}
                                        </Badge>
                                        <span className="text-muted-foreground text-xs">{lineOf(row)}</span>
                                    </div>
                                    {row.desc !== '' ? (
                                        <div className="text-muted-foreground text-xs">{row.desc}</div>
                                    ) : null}
                                    {/* 地址与「怎么用」：这一页的用处就是回答「拿它干嘛 / 去哪看」——
                                        只有状态和 pid 的话，人看完还是不知道下一步做什么（用户 2026-12-12）。 */}
                                    {row.url !== '' ? (
                                        <div className="mt-0.5 flex items-center gap-1.5 text-xs">
                                            <span className="text-muted-foreground">地址</span>
                                            <a
                                                href={row.url}
                                                target="_blank"
                                                rel="noreferrer"
                                                className="text-primary underline-offset-2 hover:underline"
                                            >
                                                {row.url}
                                            </a>
                                        </div>
                                    ) : null}
                                    {row.usage !== '' ? (
                                        <div className="text-muted-foreground mt-1 whitespace-pre-line text-xs leading-relaxed">
                                            {row.usage}
                                        </div>
                                    ) : (
                                        <div className="text-muted-foreground mt-1 text-xs">
                                            这份登记没写「怎么用」—— 在{' '}
                                            <code>~/.diy2/services/{row.name}/service.json</code> 里加{' '}
                                            <code>url</code> / <code>usage</code>，刷新就能看到。
                                        </div>
                                    )}
                                    {row.dsn !== '' ? (
                                        <div className="text-muted-foreground mt-1 flex items-center gap-1.5 text-xs">
                                            <span>DSN</span>
                                            <code className="truncate">{row.dsn}</code>
                                            <Button
                                                variant="ghost"
                                                size="sm"
                                                className="h-6 px-1.5 text-xs"
                                                onClick={() => void navigator.clipboard?.writeText(row.dsn)}
                                            >
                                                复制
                                            </Button>
                                            <span className="opacity-80">
                                                （服务在跑时会自动注入前端 RUM，不用手填）
                                            </span>
                                        </div>
                                    ) : null}
                                    {row.message !== null ? (
                                        <div className="text-muted-foreground mt-0.5 text-xs">{row.message}</div>
                                    ) : null}
                                </div>
                                <div className="flex shrink-0 items-center gap-1">
                                    <label className="text-muted-foreground flex items-center gap-1.5 text-xs" title="改的是登记里的 autoStart：下一次实例启动才生效，与上面的「启动 / 停止」（现在就动进程）不是一回事">
                                        随实例启动
                                        <Switch
                                            checked={row.autoStart}
                                            disabled={busy !== null}
                                            onCheckedChange={(next) => void toggle(row, next)}
                                        />
                                    </label>
                                    <Button
                                        variant="outline"
                                        size="sm"
                                        disabled={busy !== null}
                                        onClick={() => void act(row, 'start')}
                                    >
                                        启动
                                    </Button>
                                    <Button
                                        variant="outline"
                                        size="sm"
                                        disabled={busy !== null}
                                        onClick={() => void act(row, 'stop')}
                                    >
                                        停止
                                    </Button>
                                    <Button
                                        variant="outline"
                                        size="sm"
                                        disabled={busy !== null}
                                        onClick={() => void act(row, 'restart')}
                                    >
                                        重起
                                    </Button>
                                    {/* 端口上是别人的进程时，CLI 能 `--force`，界面也得能 —— 否则
                                        「命令行办得成、界面只能干瞪眼」（用户 2026-12-12）。
                                        先变成行内确认，避免一键把别人的进程杀掉。 */}
                                    {isForeign(row) ? (
                                        confirmForce === row.name ? (
                                            <>
                                                <Button
                                                    variant="destructive"
                                                    size="sm"
                                                    disabled={busy !== null}
                                                    onClick={() => void act(row, 'restart', true)}
                                                >
                                                    确认强杀 pid {String(row.pid ?? '?')}
                                                </Button>
                                                <Button variant="ghost" size="sm" onClick={() => setConfirmForce(null)}>
                                                    取消
                                                </Button>
                                            </>
                                        ) : (
                                            <Button
                                                variant="ghost"
                                                size="sm"
                                                className="text-destructive"
                                                disabled={busy !== null}
                                                title="SIGKILL 端口上那个不是本实例起的进程，然后重新起服务"
                                                onClick={() => setConfirmForce(row.name)}
                                            >
                                                强制重起
                                            </Button>
                                        )
                                    ) : null}
                                    <Button
                                        variant="ghost"
                                        size="sm"
                                        onClick={() => {
                                            if (openLog === row.name) {
                                                setOpenLog(null);
                                                return;
                                            }
                                            setOpenLog(row.name);
                                            void showLog(row.name);
                                        }}
                                    >
                                        日志
                                    </Button>
                                </div>
                            </div>
                            {openLog === row.name ? (
                                <pre className="border-border text-muted-foreground max-h-64 overflow-auto border-t px-3 py-2 font-mono text-xs whitespace-pre-wrap">
                                    {logText === '' ? '（日志是空的）' : logText}
                                </pre>
                            ) : null}
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
}
