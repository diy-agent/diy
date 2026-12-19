// ChaosDock —— dev 构建的**全局悬浮故障注入框**（2026-12-19 用户：设置页太绕，做成悬浮按钮）。
//
// 三个决定：
//   ① 长在**所有页面**右下角（不占布局、不挑页面）—— 要造故障的时刻总是在「正要发一句话 / 看某个视图」；
//   ② 按**当前页面 view 情况**筛：每个预设自带 `views`（`room:chat` / `room:next-request` /
//      `settings:dev` …），不适用于当前页的默认收起（「显示全部」才放开）—— 不用在 13 条里找；
//   ③ 分类过滤（模型请求 / 呈现策略 / 换段 / 未检出破坏）：点 chip 收窄，服务端文案不另写一份。
//
// 可拖动（2026-12-19 用户）：整个悬浮块（折叠的按钮 / 展开面板的标题栏）按住就能拖，
// 位置记 localStorage（视口变化会被夹回可视区）；拖动超过 4px 不触发按钮点击。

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

const POS_KEY = 'dev:chaos-dock-pos';

interface Pos {
    x: number;
    y: number;
}

function readPos(): Pos | null {
    if (typeof window === 'undefined') return null;
    try {
        const raw = localStorage.getItem(POS_KEY);
        if (raw === null) return null;
        const parsed = JSON.parse(raw) as { x?: unknown; y?: unknown };
        return typeof parsed.x === 'number' && typeof parsed.y === 'number' ? { x: parsed.x, y: parsed.y } : null;
    } catch {
        return null;
    }
}

function clampPos(x: number, y: number, width: number, height: number): Pos {
    const maxX = Math.max(0, window.innerWidth - Math.min(width, window.innerWidth));
    const maxY = Math.max(0, window.innerHeight - Math.min(height, window.innerHeight));
    return { x: Math.min(Math.max(0, x), maxX), y: Math.min(Math.max(0, y), maxY) };
}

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

    // ── 拖动（折叠按钮 / 展开面板共用一套位置）──
    const dockRef = React.useRef<HTMLDivElement | null>(null);
    const [pos, setPos] = React.useState<Pos | null>(() => readPos());
    const dragRef = React.useRef<{ dx: number; dy: number; moved: boolean; startX: number; startY: number } | null>(
        null,
    );
    /** 刚拖完的那次 click 要吞掉（否则拖按钮 = 展开 / 收起） */
    const suppressClickRef = React.useRef(false);
    const [dragging, setDragging] = React.useState(false);

    // 位置持久化（拖完 / 松手后写一次）；视口变化或展开后尺寸变化时夹回可视区
    React.useEffect(() => {
        if (pos === null || dragging) return;
        try {
            localStorage.setItem(POS_KEY, JSON.stringify(pos));
        } catch {
            /* 存储不可用：本次会话仍生效 */
        }
    }, [pos, dragging]);

    React.useEffect(() => {
        if (!dev || pos === null) return;
        const clampNow = (): void => {
            const el = dockRef.current;
            if (el === null) return;
            setPos((prev) => {
                if (prev === null) return prev;
                const next = clampPos(prev.x, prev.y, el.offsetWidth, el.offsetHeight);
                return next.x === prev.x && next.y === prev.y ? prev : next;
            });
        };
        clampNow();
        window.addEventListener('resize', clampNow);
        return () => window.removeEventListener('resize', clampNow);
    }, [dev, pos, open]);

    const beginDrag = (event: React.PointerEvent<HTMLElement>): void => {
        if (event.button !== 0) return;
        // 内部控件（输入框 / 下拉等）不抢拖动；按钮按各自 onClick 走（折叠态的整颗按钮允许拖）
        const target = event.target as HTMLElement;
        if (target.closest('input,textarea,select,a,[data-no-drag]') !== null) return;
        const el = dockRef.current;
        if (el === null) return;
        suppressClickRef.current = false;
        const rect = el.getBoundingClientRect();
        dragRef.current = {
            dx: event.clientX - rect.left,
            dy: event.clientY - rect.top,
            moved: false,
            startX: event.clientX,
            startY: event.clientY,
        };
        setDragging(true);
    };

    const moveDrag = (event: React.PointerEvent<HTMLElement>): void => {
        const drag = dragRef.current;
        const el = dockRef.current;
        if (drag === null || el === null) return;
        if (!drag.moved && (Math.abs(event.clientX - drag.startX) > 4 || Math.abs(event.clientY - drag.startY) > 4)) {
            drag.moved = true;
            // 真正开始拖了才捕获指针：先捕获会把普通 click 的 target 抢到外层，折叠按钮点不开
            try {
                event.currentTarget.setPointerCapture(event.pointerId);
            } catch {
                /* 指针已释放 */
            }
        }
        if (!drag.moved) return;
        setPos(clampPos(event.clientX - drag.dx, event.clientY - drag.dy, el.offsetWidth, el.offsetHeight));
    };

    const endDrag = (event: React.PointerEvent<HTMLElement>): void => {
        const drag = dragRef.current;
        if (drag === null) return;
        dragRef.current = null;
        setDragging(false);
        if (drag.moved) suppressClickRef.current = true;
        try {
            event.currentTarget.releasePointerCapture(event.pointerId);
        } catch {
            /* 指针已释放 */
        }
    };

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

    const positionStyle: React.CSSProperties = pos === null ? {} : { left: pos.x, top: pos.y };
    const anchorClass = pos === null ? 'bottom-4 right-4' : '';

    if (!open) {
        return (
            <div
                ref={dockRef}
                data-chaos-dock
                className={`fixed z-50 ${anchorClass} ${dragging ? 'cursor-grabbing' : 'cursor-grab'}`}
                style={positionStyle}
                onPointerDown={beginDrag}
                onPointerMove={moveDrag}
                onPointerUp={endDrag}
                onPointerCancel={endDrag}
            >
                <Button
                    variant="outline"
                    size="sm"
                    className="shadow-lg"
                    onClick={() => {
                        if (suppressClickRef.current) {
                            suppressClickRef.current = false;
                            return;
                        }
                        setOpen(true);
                    }}
                    title={`故障注入（dev）· 当前视图：${chaosViewLabel(view)} · 可拖动`}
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
        <div
            ref={dockRef}
            data-chaos-dock
            className={`fixed z-50 ${anchorClass} flex max-h-96 w-96 flex-col overflow-hidden rounded-lg border border-border bg-background text-sm shadow-2xl`}
            style={positionStyle}
        >
            {/* 标题栏（拖动把手）：当前视图 + 关闭 */}
            <div
                className={`flex items-center gap-2 border-b border-border px-3 py-2 select-none ${
                    dragging ? 'cursor-grabbing' : 'cursor-grab'
                }`}
                onPointerDown={(event) => {
                    // 标题栏里的按钮（收起）不抢拖动
                    if ((event.target as HTMLElement).closest('button') !== null) return;
                    beginDrag(event);
                }}
                onPointerMove={moveDrag}
                onPointerUp={endDrag}
                onPointerCancel={endDrag}
                title="拖动移动位置"
            >
                <Zap className="size-4 shrink-0 text-amber-500" aria-hidden="true" />
                <span className="font-medium">故障注入</span>
                <span className="truncate rounded-full bg-muted px-1.5 py-px text-xs text-muted-foreground">
                    当前视图：{chaosViewLabel(view)}
                </span>
                <Button
                    variant="ghost"
                    size="xs"
                    className="ml-auto shrink-0"
                    onClick={() => setOpen(false)}
                    title="收起"
                    data-no-drag
                >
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
