// ChaosDock —— dev 构建的**全局悬浮故障注入框**（2026-12-19 用户：设置页太绕，做成悬浮按钮）。
//
// 交互（2026-12-19 两次追加）：
//   · 折叠态是右下角一颗按钮；点开是悬浮面板；**整块可拖动**（位置记 localStorage）；
//   · 按当前页面 view 筛预设 + 分类过滤（模型请求 / 呈现策略 / 换段 / 未检出破坏）；
//   · **可改大小**：浮动态拖右下角（宽高都改）；吸附在左右时拖内侧边改宽；上下时拖内侧边改高；
//   · **可吸附**：标题栏的九宫格图标点开「吸附区域图」（上/下/左/右/浮动），点哪个吸到哪边；
//     吸附后鼠标移开就缩成该边一个小图标，hover 再展开；拖动/改大小时不会误收。
//
// 位置/尺寸/吸附态全在 `dev:chaos-dock-layout`（localStorage）里；resize 事件会被夹回视口。

import * as React from 'react';
import { Grid2x2, X, Zap } from 'lucide-react';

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

const LAYOUT_KEY = 'dev:chaos-dock-layout';
/** 旧版只存了拖动坐标的键（兼容读一次） */
const LEGACY_POS_KEY = 'dev:chaos-dock-pos';

type DockMode = 'floating' | 'left' | 'right' | 'top' | 'bottom';
type Edge = 'floating' | 'left' | 'right' | 'top' | 'bottom';

interface Layout {
    mode: DockMode;
    pos: { x: number; y: number } | null;
    size: { w: number; h: number };
    /** 左右吸附时的宽 / 上下吸附时的高 */
    snapWidth: number;
    snapHeight: number;
}

const DEFAULT_LAYOUT: Layout = {
    mode: 'floating',
    pos: null,
    size: { w: 384, h: 384 },
    snapWidth: 360,
    snapHeight: 300,
};

function clampNum(value: number, min: number, max: number): number {
    return Math.min(Math.max(value, min), Math.max(min, max));
}

function readLayout(): Layout {
    if (typeof window === 'undefined') return DEFAULT_LAYOUT;
    try {
        const raw = localStorage.getItem(LAYOUT_KEY);
        if (raw !== null) {
            const parsed = JSON.parse(raw) as Partial<Layout>;
            const mode: DockMode =
                parsed.mode === 'left' || parsed.mode === 'right' || parsed.mode === 'top' || parsed.mode === 'bottom'
                    ? parsed.mode
                    : 'floating';
            const pos =
                parsed.pos !== null &&
                typeof parsed.pos?.x === 'number' &&
                typeof parsed.pos?.y === 'number'
                    ? { x: parsed.pos.x, y: parsed.pos.y }
                    : null;
            const w = typeof parsed.size?.w === 'number' ? parsed.size.w : DEFAULT_LAYOUT.size.w;
            const h = typeof parsed.size?.h === 'number' ? parsed.size.h : DEFAULT_LAYOUT.size.h;
            const snapWidth =
                typeof parsed.snapWidth === 'number' ? parsed.snapWidth : DEFAULT_LAYOUT.snapWidth;
            const snapHeight =
                typeof parsed.snapHeight === 'number' ? parsed.snapHeight : DEFAULT_LAYOUT.snapHeight;
            return { mode, pos, size: { w, h }, snapWidth, snapHeight };
        }
        // 兼容上一版只存坐标的格式
        const legacy = localStorage.getItem(LEGACY_POS_KEY);
        if (legacy !== null) {
            const p = JSON.parse(legacy) as { x?: unknown; y?: unknown };
            if (typeof p.x === 'number' && typeof p.y === 'number') {
                return { ...DEFAULT_LAYOUT, pos: { x: p.x, y: p.y } };
            }
        }
    } catch {
        /* 坏数据 / 存储不可用：用缺省 */
    }
    return DEFAULT_LAYOUT;
}

function clampPos(x: number, y: number, width: number, height: number): { x: number; y: number } {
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

const EDGE_ICON_CLASS: Record<Exclude<DockMode, 'floating'>, string> = {
    left: 'fixed left-0 top-1/2 z-50 -translate-y-1/2 rounded-r-md border border-l-0',
    right: 'fixed right-0 top-1/2 z-50 -translate-y-1/2 rounded-l-md border border-r-0',
    top: 'fixed top-0 left-1/2 z-50 -translate-x-1/2 rounded-b-md border border-t-0',
    bottom: 'fixed bottom-0 left-1/2 z-50 -translate-x-1/2 rounded-t-md border border-b-0',
};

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
    const [snapMenu, setSnapMenu] = React.useState(false);

    // ── 布局：浮动坐标/尺寸、吸附位、吸附后是否展开（hover 展开 / 移开变图标）──
    const dockRef = React.useRef<HTMLDivElement | null>(null);
    const [layout, setLayout] = React.useState<Layout>(() => readLayout());
    const [hovered, setHovered] = React.useState(false);
    const hideTimerRef = React.useRef<number | null>(null);
    const [dragging, setDragging] = React.useState(false);
    const [resizing, setResizing] = React.useState(false);
    const dragRef = React.useRef<{ dx: number; dy: number; moved: boolean; startX: number; startY: number } | null>(
        null,
    );
    const resizeRef = React.useRef<{
        edge: Edge;
        startX: number;
        startY: number;
        startW: number;
        startH: number;
        x: number;
        y: number;
    } | null>(null);
    const suppressClickRef = React.useRef(false);

    // 写盘（拖/改大小时不写，脱手后再落）
    React.useEffect(() => {
        if (dragging || resizing) return;
        try {
            localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout));
        } catch {
            /* 存储不可用：本次会话仍生效 */
        }
    }, [layout, dragging, resizing]);

    // 浮动位置 / 视口变化时夹回可视区
    React.useEffect(() => {
        if (!dev || layout.mode !== 'floating' || layout.pos === null) return;
        const clampNow = (): void => {
            const el = dockRef.current;
            if (el === null) return;
            setLayout((prev) => {
                if (prev.pos === null || prev.mode !== 'floating') return prev;
                const next = clampPos(prev.pos.x, prev.pos.y, prev.size.w, prev.size.h);
                return next.x === prev.pos.x && next.y === prev.pos.y ? prev : { ...prev, pos: next };
            });
        };
        clampNow();
        window.addEventListener('resize', clampNow);
        return () => window.removeEventListener('resize', clampNow);
    }, [dev, layout.mode, layout.pos, layout.size.w, layout.size.h, open]);

    React.useEffect(
        () => () => {
            if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
        },
        [],
    );

    const cancelHide = (): void => {
        if (hideTimerRef.current !== null) {
            window.clearTimeout(hideTimerRef.current);
            hideTimerRef.current = null;
        }
        setHovered(true);
    };
    const scheduleHide = (): void => {
        if (resizing || dragging || snapMenu) return;
        if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
        hideTimerRef.current = window.setTimeout(() => {
            hideTimerRef.current = null;
            setHovered(false);
        }, 180);
    };

    // ── 拖动（折叠按钮 / 浮动面板标题栏）──
    const beginDrag = (event: React.PointerEvent<HTMLElement>): void => {
        if (event.button !== 0 || layout.mode !== 'floating') return;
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
            // 真开始拖才捕获指针：先捕获会把普通 click 的 target 抢到外层（折叠按钮点不开）
            try {
                event.currentTarget.setPointerCapture(event.pointerId);
            } catch {
                /* 指针已释放 */
            }
        }
        if (!drag.moved) return;
        const next = clampPos(event.clientX - drag.dx, event.clientY - drag.dy, layout.size.w, layout.size.h);
        setLayout((prev) => ({ ...prev, pos: next }));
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
            /* 已释放 */
        }
    };

    // ── 改大小（浮动右下角；左右吸附拖内侧边改宽；上下吸附拖内侧边改高）──
    const beginResize = (edge: Edge) => (event: React.PointerEvent<HTMLElement>): void => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        const el = dockRef.current;
        if (el === null) return;
        const rect = el.getBoundingClientRect();
        resizeRef.current = {
            edge,
            startX: event.clientX,
            startY: event.clientY,
            startW: rect.width,
            startH: rect.height,
            x: rect.left,
            y: rect.top,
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
        const MIN_W = 300;
        const MIN_H = 200;
        if (r.edge === 'floating') {
            const w = clampNum(r.startW + (event.clientX - r.startX), MIN_W, vw - r.x);
            const h = clampNum(r.startH + (event.clientY - r.startY), MIN_H, vh - r.y);
            setLayout((prev) => ({ ...prev, size: { w, h } }));
        } else if (r.edge === 'left') {
            const w = clampNum(r.startW + (event.clientX - r.startX), 220, Math.min(vw, 720));
            setLayout((prev) => ({ ...prev, snapWidth: w }));
        } else if (r.edge === 'right') {
            const w = clampNum(r.startW + (r.startX - event.clientX), 220, Math.min(vw, 720));
            setLayout((prev) => ({ ...prev, snapWidth: w }));
        } else if (r.edge === 'top') {
            const h = clampNum(r.startH + (event.clientY - r.startY), 160, Math.min(vh, 720));
            setLayout((prev) => ({ ...prev, snapHeight: h }));
        } else {
            const h = clampNum(r.startH + (r.startY - event.clientY), 160, Math.min(vh, 720));
            setLayout((prev) => ({ ...prev, snapHeight: h }));
        }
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

    const snapTo = (mode: DockMode): void => {
        setSnapMenu(false);
        if (mode === 'floating') {
            setLayout((prev) => ({ ...prev, mode: 'floating' }));
            setHovered(false);
            setOpen(true);
            return;
        }
        setLayout((prev) => ({ ...prev, mode }));
        setHovered(true);
        cancelHide();
    };

    const reload = React.useCallback(() => {
        devChaos
            .state()
            .then(setState)
            .catch((cause: unknown) => setError(errorOf(cause)));
    }, []);

    React.useEffect(() => {
        if (!dev || !(open || hovered)) return;
        reload();
        devChaos
            .presets()
            .then(setPresets)
            .catch((cause: unknown) => setError(errorOf(cause)));
    }, [dev, open, hovered, reload]);

    if (!dev) return null;

    const run = (action: () => Promise<unknown>): void => {
        setBusy(true);
        setError(undefined);
        action()
            .then(() => reload())
            .catch((cause: unknown) => setError(errorOf(cause)))
            .finally(() => setBusy(false));
    };

    const floatingStyle: React.CSSProperties =
        layout.pos === null ? {} : { left: layout.pos.x, top: layout.pos.y };
    const floatingAnchorClass = layout.pos === null ? 'bottom-4 right-4' : '';

    // ── 折叠态（浮动：右下角按钮；吸附：边缘一个图标，hover 展开）──
    if (layout.mode === 'floating' && !open) {
        return (
            <div
                ref={dockRef}
                data-chaos-dock
                className={`fixed z-50 ${floatingAnchorClass} ${dragging ? 'cursor-grabbing' : 'cursor-grab'}`}
                style={floatingStyle}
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
                    title={`故障注入（dev）· 当前视图：${chaosViewLabel(view)} · 可拖动 / 可吸附`}
                >
                    <Zap className="size-3.5 text-amber-500" aria-hidden="true" />
                    故障注入
                    {state?.enabled === true ? ' · 开' : ''}
                </Button>
            </div>
        );
    }

    if (layout.mode !== 'floating' && !hovered) {
        const iconMode = layout.mode;
        return (
            <button
                type="button"
                data-chaos-dock
                className={`${EDGE_ICON_CLASS[iconMode]} z-50 flex items-center justify-center border-border bg-background p-1.5 text-amber-500 shadow-lg`}
                onMouseEnter={cancelHide}
                onClick={cancelHide}
                title="故障注入（hover 展开）"
            >
                <Zap className="size-4" aria-hidden="true" />
            </button>
        );
    }

    const categories = ['all', ...chaosCategoriesOf(presets)];
    const visible = filterChaosPresets(presets, { view, category, includeAllViews: allViews });
    const hiddenCount = filterChaosPresets(presets, { view, category, includeAllViews: true }).length - visible.length;

    const snapped = layout.mode !== 'floating';
    const rootClass = snapped
        ? `fixed z-50 flex flex-col overflow-hidden border border-border bg-background text-sm shadow-2xl rounded-none ${
              layout.mode === 'left'
                  ? 'left-0 top-0 h-screen'
                  : layout.mode === 'right'
                    ? 'right-0 top-0 h-screen'
                    : layout.mode === 'top'
                      ? 'top-0 left-0 right-0'
                      : 'bottom-0 left-0 right-0'
          }`
        : `fixed z-50 ${floatingAnchorClass} flex flex-col overflow-hidden rounded-lg border border-border bg-background text-sm shadow-2xl`;
    const rootStyle: React.CSSProperties =
        layout.mode === 'floating'
            ? { ...floatingStyle, width: layout.size.w, height: layout.size.h }
            : layout.mode === 'left' || layout.mode === 'right'
              ? { width: layout.snapWidth }
              : { height: layout.snapHeight };

    return (
        <div
            ref={dockRef}
            data-chaos-dock
            className={`${rootClass} relative`}
            style={rootStyle}
            onMouseEnter={snapped ? cancelHide : undefined}
            onMouseLeave={snapped ? scheduleHide : undefined}
        >
            {/* 标题栏（浮动态=拖动把手）：当前视图 + 吸附图 toggle + 关闭 */}
            <div
                className={`flex items-center gap-2 border-b border-border px-3 py-2 select-none ${
                    snapped ? '' : dragging ? 'cursor-grabbing' : 'cursor-grab'
                }`}
                onPointerDown={(event) => {
                    // 标题栏里的按钮不抢拖动
                    if ((event.target as HTMLElement).closest('button') !== null) return;
                    beginDrag(event);
                }}
                onPointerMove={moveDrag}
                onPointerUp={endDrag}
                onPointerCancel={endDrag}
                title={snapped ? undefined : '拖动移动位置'}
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
                    onClick={() => setSnapMenu((value) => !value)}
                    title="吸附位置（点击选择贴边区域）"
                    data-no-drag
                >
                    <Grid2x2 className="size-3.5" />
                </Button>
                <Button
                    variant="ghost"
                    size="xs"
                    className="shrink-0"
                    onClick={() => {
                        if (layout.mode === 'floating') {
                            setOpen(false);
                        } else {
                            snapTo('floating');
                            setOpen(false);
                        }
                    }}
                    title={snapped ? '取消吸附（回到浮动按钮）' : '收起'}
                    data-no-drag
                >
                    <X className="size-3.5" />
                </Button>
            </div>

            {/* 吸附区域图（九宫格：上/左/浮动/右/下） */}
            {snapMenu && (
                <div
                    className="absolute right-2 top-9 z-30 w-44 rounded-md border border-border bg-background p-2 shadow-xl"
                    data-no-drag
                >
                    <div className="grid grid-cols-3 grid-rows-3 gap-1 text-xs">
                        <div />
                        <button
                            type="button"
                            onClick={() => snapTo('top')}
                            className={`rounded-sm border py-1 ${
                                layout.mode === 'top'
                                    ? 'border-primary bg-primary/15 text-primary'
                                    : 'border-border text-muted-foreground hover:bg-muted'
                            }`}
                        >
                            上
                        </button>
                        <div />
                        <button
                            type="button"
                            onClick={() => snapTo('left')}
                            className={`rounded-sm border py-1 ${
                                layout.mode === 'left'
                                    ? 'border-primary bg-primary/15 text-primary'
                                    : 'border-border text-muted-foreground hover:bg-muted'
                            }`}
                        >
                            左
                        </button>
                        <button
                            type="button"
                            onClick={() => snapTo('floating')}
                            className={`rounded-sm border px-1 py-1 ${
                                layout.mode === 'floating'
                                    ? 'border-primary bg-primary/15 text-primary'
                                    : 'border-border text-muted-foreground hover:bg-muted'
                            }`}
                        >
                            浮动
                        </button>
                        <button
                            type="button"
                            onClick={() => snapTo('right')}
                            className={`rounded-sm border py-1 ${
                                layout.mode === 'right'
                                    ? 'border-primary bg-primary/15 text-primary'
                                    : 'border-border text-muted-foreground hover:bg-muted'
                            }`}
                        >
                            右
                        </button>
                        <div />
                        <button
                            type="button"
                            onClick={() => snapTo('bottom')}
                            className={`rounded-sm border py-1 ${
                                layout.mode === 'bottom'
                                    ? 'border-primary bg-primary/15 text-primary'
                                    : 'border-border text-muted-foreground hover:bg-muted'
                            }`}
                        >
                            下
                        </button>
                        <div />
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground">
                        吸附后鼠标移开缩小为图标，hover 展开；左右吸附拖内侧边改宽，上下拖内侧边改高
                    </p>
                </div>
            )}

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

            {/* 改大小的把手：浮动=右下角；左右吸附=内侧竖边；上下吸附=内侧横边 */}
            {layout.mode === 'floating' && (
                <div
                    data-no-drag
                    className="absolute bottom-0 right-0 z-10 size-4 cursor-nwse-resize"
                    title="拖动改宽高"
                    onPointerDown={beginResize('floating')}
                    onPointerMove={moveResize}
                    onPointerUp={endResize}
                    onPointerCancel={endResize}
                />
            )}
            {layout.mode === 'left' && (
                <div
                    data-no-drag
                    className="absolute right-0 top-0 bottom-0 z-10 w-1.5 cursor-col-resize"
                    title="拖动改宽"
                    onPointerDown={beginResize('left')}
                    onPointerMove={moveResize}
                    onPointerUp={endResize}
                    onPointerCancel={endResize}
                />
            )}
            {layout.mode === 'right' && (
                <div
                    data-no-drag
                    className="absolute left-0 top-0 bottom-0 z-10 w-1.5 cursor-col-resize"
                    title="拖动改宽"
                    onPointerDown={beginResize('right')}
                    onPointerMove={moveResize}
                    onPointerUp={endResize}
                    onPointerCancel={endResize}
                />
            )}
            {layout.mode === 'top' && (
                <div
                    data-no-drag
                    className="absolute bottom-0 left-0 right-0 z-10 h-1.5 cursor-row-resize"
                    title="拖动改高"
                    onPointerDown={beginResize('top')}
                    onPointerMove={moveResize}
                    onPointerUp={endResize}
                    onPointerCancel={endResize}
                />
            )}
            {layout.mode === 'bottom' && (
                <div
                    data-no-drag
                    className="absolute top-0 left-0 right-0 z-10 h-1.5 cursor-row-resize"
                    title="拖动改高"
                    onPointerDown={beginResize('bottom')}
                    onPointerMove={moveResize}
                    onPointerUp={endResize}
                    onPointerCancel={endResize}
                />
            )}
        </div>
    );
}
