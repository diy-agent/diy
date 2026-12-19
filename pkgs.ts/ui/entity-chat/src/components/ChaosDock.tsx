// ChaosDock —— dev 构建的**全局悬浮故障注入框**（2026-12-19 用户：设置页太绕，做成悬浮按钮）。
//
// 三个决定：
//   ① 长在**所有页面**右下角（不占布局、不挑页面）—— 要造故障的时刻总是在「正要发一句话 / 看某个视图」；
//   ② 按**当前页面 view 情况**筛：每个预设自带 `views`（`room:chat` / `room:next-request` /
//      `settings:dev` …），不适用于当前页的默认收起（「显示全部」才放开）—— 不用在 13 条里找；
//   ③ 分类过滤（模型请求 / 呈现策略 / 换段 / 未检出破坏）：点 chip 收窄，服务端文案不另写一份。

import * as React from 'react';
import { X, Zap } from 'lucide-react';

import { Button, Input } from '@diy-agent/ui-shadcn';

import {
    chaosCategoriesOf,
    chaosCategoryLabelOf,
    chaosViewLabel,
    devChaos,
    filterChaosPresets,
    type ChaosPreset,
    type ChaosState,
} from '../devChaos';

function errorOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function hitsText(state: ChaosState | undefined): string {
    if (state === undefined) return '读状态中…';
    if (!state.enabled) return '注入已关（纯转发）';
    return state.hits === 0
        ? '注入已开，但还没有请求命中 —— 去任意房间发一句话'
        : `已命中 ${String(state.hits)} 次`;
}

export function ChaosDock({ view }: { view: string }) {
    const dev = import.meta.env.DEV;
    const [open, setOpen] = React.useState(false);
    const [state, setState] = React.useState<ChaosState | undefined>(undefined);
    const [presets, setPresets] = React.useState<readonly ChaosPreset[]>([]);
    const [category, setCategory] = React.useState('all');
    const [allViews, setAllViews] = React.useState(false);
    const [manual, setManual] = React.useState('');
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState<string | undefined>(undefined);

    const reload = React.useCallback(() => {
        devChaos
            .state()
            .then(setState)
            .catch((cause: unknown) => setError(errorOf(cause)));
    }, []);

    React.useEffect(() => {
        if (!dev || !open) return;
        reload();
        devChaos
            .presets()
            .then(setPresets)
            .catch((cause: unknown) => setError(errorOf(cause)));
    }, [dev, open, reload]);

    if (!dev) return null;

    const run = (action: () => Promise<unknown>): void => {
        setBusy(true);
        setError(undefined);
        action()
            .then(() => reload())
            .catch((cause: unknown) => setError(errorOf(cause)))
            .finally(() => setBusy(false));
    };

    if (!open) {
        return (
            <div className="fixed bottom-4 right-4 z-50">
                <Button
                    variant="outline"
                    size="sm"
                    className="shadow-lg"
                    onClick={() => setOpen(true)}
                    title={`故障注入（dev）· 当前视图：${chaosViewLabel(view)}`}
                >
                    <Zap className="size-3.5 text-amber-500" aria-hidden="true" />
                    故障注入
                    {state?.enabled === true ? ' · 开' : ''}
                </Button>
            </div>
        );
    }

    const categories = ['all', ...chaosCategoriesOf(presets)];
    const visible = filterChaosPresets(presets, { view, category, includeAllViews: allViews });
    const hiddenCount = filterChaosPresets(presets, { view, category, includeAllViews: true }).length - visible.length;

    return (
        <div className="fixed bottom-4 right-4 z-50 flex max-h-96 w-96 flex-col overflow-hidden rounded-lg border border-border bg-background text-sm shadow-2xl">
            {/* 标题栏：当前视图 + 关闭 */}
            <div className="flex items-center gap-2 border-b border-border px-3 py-2">
                <Zap className="size-4 shrink-0 text-amber-500" aria-hidden="true" />
                <span className="font-medium">故障注入</span>
                <span className="rounded-full bg-muted px-1.5 py-px text-xs text-muted-foreground">
                    当前视图：{chaosViewLabel(view)}
                </span>
                <Button variant="ghost" size="xs" className="ml-auto" onClick={() => setOpen(false)} title="收起">
                    <X className="size-3.5" />
                </Button>
            </div>

            {/* 状态条：注入是否生效 / 命中次数 / 关掉 */}
            <div className="border-b border-border bg-muted/40 px-3 py-1.5 text-xs">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className={state?.enabled === true ? 'text-amber-500' : 'text-muted-foreground'}>
                        {hitsText(state)}
                    </span>
                    {state?.last !== undefined && (
                        <span className="truncate text-muted-foreground">
                            {new Date(state.last.at).toLocaleTimeString()} · {state.last.fault}
                        </span>
                    )}
                    {state?.enabled === true && (
                        <Button
                            variant="outline"
                            size="xs"
                            className="ml-auto"
                            disabled={busy}
                            onClick={() => run(() => devChaos.off())}
                        >
                            关掉注入
                        </Button>
                    )}
                </div>
                {state !== undefined && state.description.length > 0 && (
                    <ul className="mt-1 space-y-0.5 text-muted-foreground">
                        {state.description.map((line) => (
                            <li key={line} className="truncate" title={line}>
                                {line}
                            </li>
                        ))}
                    </ul>
                )}
            </div>

            {/* 分类过滤 + 视图过滤（默认只看当前视图适用的；不够看就放开） */}
            <div className="flex flex-wrap items-center gap-1 border-b border-border px-3 py-1.5 text-xs">
                {categories.map((key) => (
                    <button
                        key={key}
                        type="button"
                        onClick={() => setCategory(key)}
                        className={`rounded-full px-2 py-0.5 ${
                            category === key
                                ? 'bg-primary text-primary-foreground'
                                : 'bg-muted text-muted-foreground hover:bg-muted/70'
                        }`}
                    >
                        {key === 'all' ? '全部' : chaosCategoryLabelOf(key)}
                    </button>
                ))}
                <button
                    type="button"
                    onClick={() => setAllViews((value) => !value)}
                    className={`ml-auto rounded-full px-2 py-0.5 ${
                        allViews ? 'bg-amber-500/20 text-amber-600' : 'text-muted-foreground hover:bg-muted'
                    }`}
                    title="不看当前视图，列出全部预设"
                >
                    {allViews ? '已显示全部视图' : `仅当前视图适用${hiddenCount > 0 ? `（+${String(hiddenCount)}）` : ''}`}
                </button>
            </div>

            {error !== undefined && (
                <p className="border-b border-border px-3 py-1 text-xs text-destructive">{error}</p>
            )}

            {/* 预设列表（滚动） */}
            <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto p-2">
                {visible.length === 0 ? (
                    <div className="space-y-1 py-2 text-center text-xs text-muted-foreground">
                        <p>当前视图没有适用的预设</p>
                        {allViews ? null : (
                            <Button variant="outline" size="xs" onClick={() => setAllViews(true)}>
                                显示全部（{hiddenCount} 条）
                            </Button>
                        )}
                    </div>
                ) : (
                    visible.map((preset) => (
                        <div key={preset.id} className="rounded-md border border-border px-2 py-1.5">
                            <div className="flex items-center gap-1.5">
                                <span className="truncate text-xs font-medium">{preset.label}</span>
                                {preset.category !== undefined && (
                                    <span className="shrink-0 rounded-full bg-muted px-1.5 py-px text-xs text-muted-foreground">
                                        {chaosCategoryLabelOf(preset.category)}
                                    </span>
                                )}
                                <Button
                                    variant="outline"
                                    size="xs"
                                    className="ml-auto shrink-0"
                                    disabled={busy}
                                    onClick={() => run(() => devChaos.apply(preset.faults))}
                                >
                                    用这个
                                </Button>
                            </div>
                            <p className="mt-0.5 text-xs text-muted-foreground">{preset.note}</p>
                        </div>
                    ))
                )}
            </div>

            {/* 手写剧本（模型故障 / ctx: 前缀同一套 apply） */}
            <div className="flex items-center gap-2 border-t border-border p-2">
                <Input
                    value={manual}
                    placeholder="自定义：status=503,ctx:uncontrolled"
                    className="h-8 text-xs"
                    onChange={(event) => setManual(event.target.value)}
                />
                <Button
                    variant="outline"
                    size="xs"
                    disabled={busy || manual.trim() === ''}
                    onClick={() => run(() => devChaos.apply(manual.split(',').map((line) => line.trim())))}
                >
                    应用
                </Button>
            </div>
        </div>
    );
}
