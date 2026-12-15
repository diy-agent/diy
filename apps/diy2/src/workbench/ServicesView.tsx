// ServicesView.tsx —— 「设置 → 外部服务」这一页（##66 / ##72 / ##74，用户 2026-12-12）。
//
// 读者：想确认「崩溃收集（Bugsink）现在跑着没有 / 为什么没跑 / 端口被谁占了」的人。
//
// 一条行的信息层次（2026-12-12 用户裁：「这个里面太乱了」）：
//   · **只暴露核心**：名字 / 状态徽章 / 状态行（端口 · pid）/ 地址；
//   · 「怎么用」与 DSN 收进**折叠**里，默认收起（要看才点，不占版面）；
//   · 动作区**紧贴日志框上方**，`强制` 是常驻勾选项、默认不勾（勾上则停止 / 重起会强杀端口上的占用者）；
//   · 失败进**每行自己的标准错误框**，并把该行日志尾巴一起展开 —— 原因在日志里，不该混进帮助区。
//
// 两个口径仍然写死：状态是**现算**的（服务端每次 list 都探端口 / pid / 健康）；
// `autoStart` 是**下次启动**才生效的开关，与「现在起 / 停」是两件事。
//
// 2026-12-15（##110）：下面多了一段「外送出口（监控）」—— OTLP 外送（Langfuse 之类）
// 不是本机进程，状态在服务端熔断器里（正常 / 已挂起 + 原因）。监控类挂起**不通知用户**，
// 只在这一页显示（用户原话：「只在服务处挂错误，暂停服务即可」）。

import { diy2, type ManagedExportRow, type ManagedServiceRow } from '@diy-agent/entity-chat';
import { Alert, AlertDescription, AlertTitle, Badge, Button, Checkbox, Switch } from '@diy-agent/ui-shadcn';
import * as React from 'react';

const STATE_TEXT: Record<ManagedServiceRow['state'], string> = {
    running: '运行中',
    starting: '启动中',
    failed: '失败',
    blocked: '端口被占',
    stopped: '已停',
};

function stateClass(state: ManagedServiceRow['state']): string {
    switch (state) {
        case 'running':
            return 'border-transparent bg-primary/15 text-primary';
        case 'starting':
            return 'border-transparent bg-muted text-foreground';
        case 'failed':
            return 'border-transparent bg-destructive/15 text-destructive';
        case 'blocked':
            return 'border-transparent bg-muted text-foreground';
        default:
            return 'border-border bg-transparent text-muted-foreground';
    }
}

/** 状态行：端口 / pid / 「不是本实例起的」—— 一行字，不铺开 */
function lineOf(row: ManagedServiceRow): string {
    const parts: string[] = [];
    if (row.port !== null) parts.push(`:${String(row.port)}`);
    if (row.pid !== null) parts.push(`pid ${String(row.pid)}`);
    return parts.join(' · ');
}

export function ServicesView() {
    const [rows, setRows] = React.useState<ManagedServiceRow[] | null>(null);
    const [exports, setExports] = React.useState<ManagedExportRow[]>([]);
    const [listError, setListError] = React.useState<string | null>(null);
    const [busy, setBusy] = React.useState<string | null>(null);
    const [openLog, setOpenLog] = React.useState<string | null>(null);
    const [logText, setLogText] = React.useState('');
    /** 按行：展开了「怎么用」的 */
    const [helpOpen, setHelpOpen] = React.useState<Record<string, boolean>>({});
    /** 按行：这一步没成的错误（标准错误框用它，不用页面顶上那一个） */
    const [errors, setErrors] = React.useState<Record<string, string>>({});
    /** 按行：勾了「强制」（停止 / 重起时带上 force；默认不勾） */
    const [force, setForce] = React.useState<Record<string, boolean>>({});

    const load = React.useCallback(async (): Promise<void> => {
        try {
            const back = await diy2.services.list();
            setRows(back.services);
            setExports(back.exports ?? []);
            /* **不在这里清行内错误**：`act` / `toggle` 的 finally 都会调 `load()`，
               清掉就等于「动作失败 → 立刻刷新列表 → 错误框被抹掉」，人只看到按钮闪一下。 */
        } catch (cause) {
            setListError(cause instanceof Error ? cause.message : String(cause));
        }
    }, []);

    React.useEffect(() => {
        void load();
    }, [load]);

    const showLog = React.useCallback(async (name: string): Promise<void> => {
        try {
            const back = await diy2.services.logs(name, 40);
            setLogText(back.text);
        } catch (cause) {
            setLogText(cause instanceof Error ? cause.message : String(cause));
        }
    }, []);

    const clearError = (name: string): void => {
        setErrors((prev) => {
            if (prev[name] === undefined) return prev;
            const next = { ...prev };
            delete next[name];
            return next;
        });
    };

    /** 动作没成：错误进这一行的错误框，并把日志尾巴一起展开（原因大多在日志里） */
    const failWith = async (name: string, cause: unknown): Promise<void> => {
        setErrors((prev) => ({ ...prev, [name]: cause instanceof Error ? cause.message : String(cause) }));
        setOpenLog(name);
        await showLog(name);
    };

    const act = async (row: ManagedServiceRow, action: 'start' | 'stop' | 'restart'): Promise<void> => {
        setBusy(`${row.name}:${action}`);
        const forced = force[row.name] === true;
        try {
            if (action === 'start') await diy2.services.start(row.name);
            else if (action === 'stop') await diy2.services.stop(row.name, forced || undefined);
            else await diy2.services.restart(row.name, forced || undefined);
            clearError(row.name);
        } catch (cause) {
            await failWith(row.name, cause);
        } finally {
            setBusy(null);
            await load();
            if (openLog === row.name) await showLog(row.name);
        }
    };

    const toggle = async (row: ManagedServiceRow, autoStart: boolean): Promise<void> => {
        setBusy(`${row.name}:config`);
        try {
            await diy2.services.config({ name: row.name, autoStart });
            clearError(row.name);
        } catch (cause) {
            await failWith(row.name, cause);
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

            {listError !== null ? (
                <Alert variant="destructive" className="mt-2">
                    <AlertTitle>读不了服务列表</AlertTitle>
                    <AlertDescription>{listError}</AlertDescription>
                </Alert>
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
                    {rows.map((row) => {
                        const err = errors[row.name];
                        const foreign = row.state === 'blocked' || (row.state === 'running' && !row.owned);
                        return (
                            <li key={row.name} className="border-border rounded-md border">
                                {/* ① 核心信息：名字 / 状态 / 端口 pid / 地址 */}
                                <div className="px-3 pt-2">
                                    <div className="flex flex-wrap items-center gap-2">
                                        <span className="font-medium">{row.name}</span>
                                        <Badge variant="outline" className={stateClass(row.state)}>
                                            {STATE_TEXT[row.state]}
                                        </Badge>
                                        <span className="text-muted-foreground text-xs">{lineOf(row)}</span>
                                        {row.state === 'running' && !row.owned ? (
                                            <span className="text-muted-foreground text-xs">（不是本实例起的）</span>
                                        ) : null}
                                        <Button
                                            variant="ghost"
                                            size="sm"
                                            className="text-muted-foreground h-6 px-1.5 text-xs"
                                            aria-expanded={helpOpen[row.name] === true}
                                            onClick={() =>
                                                setHelpOpen((prev) => ({ ...prev, [row.name]: prev[row.name] !== true }))
                                            }
                                        >
                                            {helpOpen[row.name] === true ? '收起说明' : '怎么用'}
                                        </Button>
                                    </div>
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
                                    {/* 状态自己的解释（「端口被 pid 123 占着」这类）：一行小字，不进帮助区 */}
                                    {row.message !== null ? (
                                        <div className="text-muted-foreground mt-0.5 text-xs">{row.message}</div>
                                    ) : null}
                                </div>

                                {/* ② 说明：默认收起 */}
                                {helpOpen[row.name] === true ? (
                                    <div className="border-border text-muted-foreground mx-3 mt-2 rounded border px-2.5 py-2 text-xs leading-relaxed">
                                        {row.usage !== '' ? (
                                            <div className="whitespace-pre-line">{row.usage}</div>
                                        ) : (
                                            <div>
                                                这份登记没写「怎么用」—— 在{' '}
                                                <code>~/.diy2/services/{row.name}/service.json</code> 里加{' '}
                                                <code>url</code> / <code>usage</code>，刷新就能看到。
                                            </div>
                                        )}
                                        {row.dsn !== '' ? (
                                            <div className="mt-1.5 flex items-center gap-1.5">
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
                                                <span className="opacity-80">（自动注入前端 RUM，不用手填）</span>
                                            </div>
                                        ) : null}
                                    </div>
                                ) : null}

                                {/* ③ 动作区：紧贴日志框上方（用户 2026-12-12 指定） */}
                                <div className="flex flex-wrap items-center justify-end gap-1.5 px-3 py-2">
                                    <label className="text-muted-foreground flex items-center gap-1.5 text-xs">
                                        随实例启动
                                        <Switch
                                            checked={row.autoStart}
                                            disabled={busy !== null}
                                            onCheckedChange={(next) => void toggle(row, next)}
                                        />
                                    </label>
                                    <label
                                        className="text-muted-foreground flex items-center gap-1.5 text-xs"
                                        title="勾上则「停止 / 重起」会强杀端口上那个不是本实例起的进程（与命令行 --force 同一套）"
                                    >
                                        <Checkbox
                                            checked={force[row.name] === true}
                                            disabled={busy !== null}
                                            onCheckedChange={(next) =>
                                                setForce((prev) => ({ ...prev, [row.name]: next === true }))
                                            }
                                        />
                                        强制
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
                                        {openLog === row.name ? '收起日志' : '日志'}
                                    </Button>
                                </div>

                                {/* ④ 失败：标准错误框（原因 + 下一步），紧挨着下面的日志 */}
                                {err !== undefined ? (
                                    <Alert variant="destructive" className="mx-3 mb-2">
                                        <AlertTitle>这一步没成</AlertTitle>
                                        <AlertDescription>
                                            <div className="whitespace-pre-line">{err}</div>
                                            {foreign ? (
                                                <div className="mt-1 opacity-90">
                                                    端口上不是本实例起的进程 —— 勾上「强制」再点「重起」即可强杀后重起。
                                                </div>
                                            ) : null}
                                        </AlertDescription>
                                    </Alert>
                                ) : null}

                                {/* ⑤ 日志框（失败时自动展开） */}
                                {openLog === row.name ? (
                                    <pre className="border-border text-muted-foreground max-h-64 overflow-auto border-t px-3 py-2 font-mono text-xs whitespace-pre-wrap">
                                        {logText === '' ? '（日志是空的；服务没起过时这里就是空的）' : logText}
                                    </pre>
                                ) : null}
                            </li>
                        );
                    })}
                </ul>
            )}

            {/* 外送出口（##110）：不是本机进程（没 pid / 端口），状态在服务端熔断器里。
                监控类：挂起只在这里显示异常，不向用户发通知（提示优先级 N3）。 */}
            <div className="mt-6">
                <div className="font-medium">外送出口（监控）</div>
                <div className="text-muted-foreground text-xs">
                    调用链 / 日志的 OTLP 外送。后端拒收（401 / 403）或连续失败 3 次会挂起
                    （暂停发送、不再写 spool、不再刷日志）；冷却后自动试探，成功就恢复。
                    监控类：只在这里显示异常，不通知用户。
                </div>
                {exports.length === 0 ? (
                    <div className="text-muted-foreground mt-2 text-xs">
                        没有配置外送出口（OTEL_EXPORTER_OTLP_ENDPOINT 或 <code>~/.diy2/langfuse.json</code>）。
                    </div>
                ) : (
                    <ul className="mt-2 flex flex-col gap-2">
                        {exports.map((row) => (
                            <li key={row.id} className="border-border rounded-md border px-3 py-2">
                                <div className="flex flex-wrap items-center gap-2">
                                    <span className="font-medium">{row.name}</span>
                                    <Badge
                                        variant="outline"
                                        className={
                                            row.health === 'ok'
                                                ? 'border-transparent bg-primary/15 text-primary'
                                                : 'border-transparent bg-destructive/15 text-destructive'
                                        }
                                    >
                                        {row.health === 'ok' ? '正常' : '已挂起'}
                                    </Badge>
                                    <span className="text-muted-foreground text-xs">{row.signal}</span>
                                    <span className="text-muted-foreground text-xs">
                                        {row.importance === 'monitor' ? '监控类（不通知）' : '功能类'}
                                    </span>
                                </div>
                                <div className="text-muted-foreground mt-0.5 text-xs">{row.endpoint}</div>
                                {row.message !== null ? (
                                    <div className="text-muted-foreground mt-0.5 text-xs">{row.message}</div>
                                ) : null}
                                {row.health === 'suspended' ? (
                                    <div className="text-muted-foreground mt-0.5 text-xs">
                                        挂起于 {row.since ?? '—'}（每 {Math.round(row.cooldownMs / 60_000)} 分钟试探一次，
                                        成功即恢复）
                                    </div>
                                ) : null}
                            </li>
                        ))}
                    </ul>
                )}
            </div>
        </div>
    );
}
