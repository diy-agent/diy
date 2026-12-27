// UpdateView.tsx —— 「设置 → 更新」这一页（2026-12-27）。
//
// 两层更新分开显示、分开触发：
//   · 壳（@diy-agent/diy，Electron 主进程）：GitHub Releases + electron-updater 整包更新（低频）；
//   · 内容（@diy-agent/app-diy，server + web + cli）：npm 拉新版本 → 停 server → 新入口重启 → 刷新窗口（不重启壳）。
//
// 入口都在 preload 的 contextBridge 上：`window.diyUpdater` / `window.diyContentUpdater`。
// 浏览器直开 `diy web` 时两个对象都没有 —— 页面要说清「更新只在桌面壳里可用」，不能装作按钮能用。

import { Badge, Button } from '@diy-agent/ui-shadcn';
import * as React from 'react';

export type UpdatePhase =
    | 'unsupported'
    | 'idle'
    | 'checking'
    | 'available'
    | 'downloading'
    | 'downloaded'
    | 'waiting-for-turn'
    | 'installing'
    | 'restarting'
    | 'error';

export type ShellUpdateStatus = {
    phase: UpdatePhase;
    currentVersion: string;
    latestVersion?: string;
    progress?: number;
    error?: string;
};

export type ContentUpdateStatus = {
    phase: UpdatePhase;
    currentVersion: string;
    currentSource?: 'runtime' | 'bundled';
    latestVersion?: string;
    registry?: string;
    error?: string;
};

type ShellApi = {
    status(): Promise<ShellUpdateStatus>;
    check(): Promise<ShellUpdateStatus>;
    download(): Promise<ShellUpdateStatus>;
    install(): Promise<ShellUpdateStatus>;
    onStatus(cb: (status: ShellUpdateStatus) => void): () => void;
};

type ContentApi = {
    status(): Promise<ContentUpdateStatus>;
    check(): Promise<ContentUpdateStatus>;
    install(): Promise<ContentUpdateStatus>;
    onStatus(cb: (status: ContentUpdateStatus) => void): () => void;
};

declare global {
    interface Window {
        diyUpdater?: ShellApi;
        diyContentUpdater?: ContentApi;
    }
}

const PHASE_LABEL: Record<string, string> = {
    idle: '空闲',
    checking: '检查中…',
    available: '有新版本',
    downloading: '下载中…',
    downloaded: '已下载，等安装',
    'waiting-for-turn': '等当前轮结束…',
    installing: '安装中…',
    restarting: '重启服务并刷新…',
    unsupported: '不可用',
    error: '出错',
};

function phaseBadge(phase: string): React.JSX.Element {
    const label = PHASE_LABEL[phase] ?? phase;
    if (phase === 'error') return <Badge variant="destructive">{label}</Badge>;
    if (phase === 'available' || phase === 'downloaded') return <Badge>{label}</Badge>;
    return <Badge variant="secondary">{label}</Badge>;
}

function ShellCard(): React.JSX.Element {
    const api = window.diyUpdater;
    const [status, setStatus] = React.useState<ShellUpdateStatus | undefined>(undefined);
    const [note, setNote] = React.useState<string | undefined>(undefined);
    const [busy, setBusy] = React.useState(false);

    React.useEffect(() => {
        if (api === undefined) return;
        let alive = true;
        void api.status().then((s) => {
            if (alive) setStatus(s);
        });
        const off = api.onStatus((s) => {
            if (alive) setStatus(s);
        });
        return () => {
            alive = false;
            off();
        };
    }, [api]);

    const run = (action: () => Promise<ShellUpdateStatus>): void => {
        if (api === undefined || busy) return;
        setBusy(true);
        setNote(undefined);
        void action()
            .then((s) => setStatus(s))
            .catch((error: unknown) => setNote(error instanceof Error ? error.message : String(error)))
            .finally(() => setBusy(false));
    };

    return (
        <div className="space-y-3 rounded-lg border border-border bg-card p-3">
            <div className="flex items-center gap-2">
                <h3 className="text-sm font-semibold text-foreground">桌面壳（Electron 应用）</h3>
                {status === undefined ? null : phaseBadge(status.phase)}
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
                壳走 GitHub Releases + electron-updater 整包更新（低频）。更新前会等当前轮结束（`/api/idle`），
                再退出安装并自动重开窗口。
            </p>
            {status === undefined ? (
                <div className="text-xs text-muted-foreground">读取中…</div>
            ) : (
                <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
                    <dt className="text-muted-foreground">当前版本</dt>
                    <dd className="tabular-nums">{status.currentVersion}</dd>
                    {status.latestVersion !== undefined ? (
                        <>
                            <dt className="text-muted-foreground">最新版本</dt>
                            <dd className="tabular-nums">{status.latestVersion}</dd>
                        </>
                    ) : null}
                    {status.progress !== undefined ? (
                        <>
                            <dt className="text-muted-foreground">下载进度</dt>
                            <dd className="tabular-nums">{status.progress}%</dd>
                        </>
                    ) : null}
                    {status.error !== undefined ? (
                        <>
                            <dt className="text-muted-foreground">错误</dt>
                            <dd className="text-destructive">{status.error}</dd>
                        </>
                    ) : null}
                </dl>
            )}
            <div className="flex flex-wrap items-center gap-2">
                <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || api === undefined || status?.phase === 'checking'}
                    onClick={() => run(() => api!.check())}
                >
                    检查更新
                </Button>
                {status?.phase === 'available' ? (
                    <Button size="sm" disabled={busy} onClick={() => run(() => api!.download())}>
                        下载更新
                    </Button>
                ) : null}
                {status?.phase === 'downloaded' || status?.phase === 'waiting-for-turn' ? (
                    <Button size="sm" disabled={busy} onClick={() => run(() => api!.install())}>
                        更新并重启
                    </Button>
                ) : null}
            </div>
            {note !== undefined ? <div className="text-xs text-destructive">{note}</div> : null}
        </div>
    );
}

function ContentCard(): React.JSX.Element {
    const api = window.diyContentUpdater;
    const [status, setStatus] = React.useState<ContentUpdateStatus | undefined>(undefined);
    const [note, setNote] = React.useState<string | undefined>(undefined);
    const [busy, setBusy] = React.useState(false);

    React.useEffect(() => {
        if (api === undefined) return;
        let alive = true;
        void api.status().then((s) => {
            if (alive) setStatus(s);
        });
        const off = api.onStatus((s) => {
            if (alive) setStatus(s);
        });
        return () => {
            alive = false;
            off();
        };
    }, [api]);

    const run = (action: () => Promise<ContentUpdateStatus>): void => {
        if (api === undefined || busy) return;
        setBusy(true);
        setNote(undefined);
        void action()
            .then((s) => setStatus(s))
            .catch((error: unknown) => setNote(error instanceof Error ? error.message : String(error)))
            .finally(() => setBusy(false));
    };

    return (
        <div className="space-y-3 rounded-lg border border-border bg-card p-3">
            <div className="flex items-center gap-2">
                <h3 className="text-sm font-semibold text-foreground">内容（界面与服务端）</h3>
                {status === undefined ? null : phaseBadge(status.phase)}
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
                内容从 npm 拉新版本（并发探测 registry 取最快；大陆走 npmmirror），解到数据根{' '}
                <code>runtime/app-&lt;版本&gt;</code>；装好会停 server → 新版本重启 → 刷新窗口，不重启壳。
                失败会回退旧版本。
            </p>
            {status === undefined ? (
                <div className="text-xs text-muted-foreground">读取中…</div>
            ) : (
                <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
                    <dt className="text-muted-foreground">当前版本</dt>
                    <dd className="tabular-nums">
                        {status.currentVersion}
                        {status.currentSource !== undefined ? (
                            <span className="ml-1 text-muted-foreground">
                                （{status.currentSource === 'runtime' ? '已更新版本' : '内嵌快照'}）
                            </span>
                        ) : null}
                    </dd>
                    {status.latestVersion !== undefined ? (
                        <>
                            <dt className="text-muted-foreground">最新版本</dt>
                            <dd className="tabular-nums">{status.latestVersion}</dd>
                        </>
                    ) : null}
                    {status.registry !== undefined ? (
                        <>
                            <dt className="text-muted-foreground">更新源</dt>
                            <dd className="break-all">{status.registry}</dd>
                        </>
                    ) : null}
                    {status.error !== undefined ? (
                        <>
                            <dt className="text-muted-foreground">错误</dt>
                            <dd className="whitespace-pre-line break-words leading-relaxed text-destructive">
                                {status.error}
                            </dd>
                        </>
                    ) : null}
                </dl>
            )}
            <div className="flex flex-wrap items-center gap-2">
                <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || api === undefined || status?.phase === 'checking'}
                    onClick={() => run(() => api!.check())}
                >
                    检查内容更新
                </Button>
                {status?.phase === 'available' ? (
                    <Button size="sm" disabled={busy} onClick={() => run(() => api!.install())}>
                        安装并生效
                    </Button>
                ) : null}
            </div>
            {note !== undefined ? (
                <div className="whitespace-pre-line break-words text-xs leading-relaxed text-destructive">{note}</div>
            ) : null}
        </div>
    );
}

export function UpdateView(): React.JSX.Element {
    const available = window.diyUpdater !== undefined || window.diyContentUpdater !== undefined;
    return (
        <div className="h-full min-h-0 overflow-auto p-4">
            <div className="max-w-xl space-y-3">
                <div>
                    <h2 className="text-sm font-semibold text-foreground">更新</h2>
                    <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                        壳与内容分两层更新：壳（Electron 应用）走整包更新，内容（界面与服务端）走 npm 更新。
                    </p>
                </div>
                {!available ? (
                    <div className="rounded-lg border border-border bg-card p-3 text-xs text-muted-foreground">
                        当前不是在桌面客户端里运行（浏览器直开），更新入口只在桌面壳（`diy app`）里可用。
                    </div>
                ) : null}
                <ShellCard />
                <ContentCard />
            </div>
        </div>
    );
}
