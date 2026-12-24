// FloatingAssistant.tsx —— 全局悬浮助手外壳（批 12：从 MigrationScreen 抽出，迁移页与主 app 共用）。
//
// 形态：默认展开、贴右垂直居中；标题栏（或收起的头像球）可拖动（脱手记 localStorage）；
// 右下角可调宽高（最小 320×300、夹在视口内）；标题栏右侧收起成头像球（点击展开）。
// 根节点带 `data-page-assistant-root`：页面桥取快照时临时隐藏这块（别让 agent 读到自己的对话）。
//
// 头像配色（批 6）：按设计 token 分层取高对比色 —— 外壳用 `bg-card` + `border-ring/60`，
// 内层头像盘用 `bg-primary text-primary-foreground`（暗色=近白盘/深色图标），hover 用 `bg-accent`。
// `collapsedAux`：收成头像球 / 抽屉轨道时叠在头像右上角的辅助图标（如页面助手的 page.eval 开关）。

import { useEffect, useRef, useState } from 'react';

import { Bot, Minus } from 'lucide-react';

import { Button, cn } from '@diy-agent/ui-shadcn';

import { AssistantWidthGrip } from './AssistantWidthGrip';
import { useAssistantWidth } from './assistantPin';

const ASSIST_DEFAULT_W = 384;
const ASSIST_DEFAULT_H = 640;
const ASSIST_MIN_W = 320;
const ASSIST_MIN_H = 300;
/** drawer 收起态（hover 展开前）的窄轨道宽（= w-8） */
const DRAWER_RAIL_W = 32;

export interface AssistantLayout {
    x: number;
    y: number;
    w: number;
    h: number;
}

function readAssistantLayout(storageKey: string): AssistantLayout | null {
    try {
        const raw = localStorage.getItem(storageKey);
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

export interface FloatingAssistantProps {
    /** 标题栏标题 */
    title: string;
    /** 标题栏副标题（一句话说清这个助手能干什么） */
    subtitle?: string;
    /** 是否可用（false → 显示 reason 而不是 children） */
    available?: boolean;
    reason?: string;
    /** localStorage 键（位置 / 尺寸）—— 各宿主各存各的 */
    storageKey: string;
    /** 形态：float = 悬浮窗（可拖可调）；drawer = 右侧抽屉（满高、盖在内容上） */
    pin?: 'float' | 'drawer';
    /** 标题栏右侧附加内容（如形态切换器）；画在收起按钮左边 */
    headerExtra?: React.ReactNode;
    /** 收成头像球 / 抽屉轨道时，叠在头像右上角的辅助图标（节点自备绝对定位；需与头像同层级） */
    collapsedAux?: React.ReactNode;
    /** 初始是不是展开态（缺省 true）；主 app 的全局页面助手 float 态传 false —— 默认收成头像球 */
    defaultOpen?: boolean;
    /** 外部要求展开的信号（自增）；变了就把面板展开（恢复提示清单里点「页面助手」靠它） */
    openSignal?: number;
    /** z-index 等额外类 */
    className?: string;
    children: React.ReactNode;
}

/**
 * 悬浮外壳：默认展开、贴右垂直居中；标题栏（或折叠态头像）可拖动，脱手记位置（localStorage）；
 * 标题栏右侧收起成头像球（点击展开）。
 */
export function FloatingAssistant({
    title,
    subtitle,
    available = true,
    reason,
    storageKey,
    defaultOpen = true,
    openSignal,
    className,
    children,
    pin = 'float',
    headerExtra,
    collapsedAux,
}: FloatingAssistantProps): React.JSX.Element {
    const [open, setOpen] = useState(defaultOpen);
    const [layout, setLayout] = useState<AssistantLayout | null>(() => readAssistantLayout(storageKey));
    const [dragging, setDragging] = useState(false);
    const [resizing, setResizing] = useState(false);
    const drawerWidth = useAssistantWidth();
    const [drawerHover, setDrawerHover] = useState(false);
    const rootRef = useRef<HTMLDivElement | null>(null);
    const dragRef = useRef<{ dx: number; dy: number; moved: boolean; startX: number; startY: number } | null>(null);
    const resizeRef = useRef<{ startX: number; startY: number; x: number; y: number; w: number; h: number } | null>(null);
    const leftResizeRef = useRef<{ startX: number; right: number; x: number; y: number; w: number; h: number } | null>(null);
    const suppressClickRef = useRef(false);
    const endDragRef = useRef<(() => void) | null>(null);

    // 卸载时把挂着的拖动监听摘掉
    useEffect(() => () => endDragRef.current?.(), []);

    // 外部展开信号（只响应变化，不在首次挂载时抢 defaultOpen）
    // 抽屉态不看 `open`（只看 hover）：点亮 drawerHover 让抽屉真的展开，否则点「页面助手」没反应。
    const seenOpenSignal = useRef(openSignal);
    useEffect(() => {
        if (openSignal === undefined || openSignal === seenOpenSignal.current) return;
        seenOpenSignal.current = openSignal;
        setOpen(true);
        if (pin === 'drawer') setDrawerHover(true);
        setLayout((prev) => (prev === null ? null : clampAssistantLayout(prev)));
    }, [openSignal, pin]);

    // 位置/尺寸写盘（拖动/调大小中不写，脱手后再落）
    useEffect(() => {
        if (dragging || resizing) return;
        try {
            if (layout === null) localStorage.removeItem(storageKey);
            else localStorage.setItem(storageKey, JSON.stringify(layout));
        } catch {
            /* 存储不可用：本次会话仍生效 */
        }
    }, [layout, dragging, resizing, storageKey]);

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

    // 调大小（拖右下角）：pointer capture 在把手上，move/up 走把手的事件。
    // 贴右边 / 贴底时那块已经顶到视口边，再往右（下）没有余量（默认停靠右边时只有 16px）：
    // 改成**右边（下边）钉住、往左（上）长** —— 否则「宽度可调」在停靠态等于只能加 16px。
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
        const right = r.x + r.w;
        const bottom = r.y + r.h;
        const dockRight = right >= vw - 1;
        const dockBottom = bottom >= vh - 1;
        const wantW = r.w + (event.clientX - r.startX);
        const wantH = r.h + (event.clientY - r.startY);
        const w = Math.round(Math.max(ASSIST_MIN_W, Math.min(wantW, dockRight ? right : vw - r.x)));
        const h = Math.round(Math.max(ASSIST_MIN_H, Math.min(wantH, dockBottom ? bottom : vh - r.y)));
        setLayout({
            x: dockRight ? Math.max(0, right - w) : r.x,
            y: dockBottom ? Math.max(0, bottom - h) : r.y,
            w,
            h,
        });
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

    // 调宽度（拖左边缘）：停靠在右边时右下角已顶到视口边，往左拖才是直觉的「拉宽」
    const beginResizeLeft = (event: React.PointerEvent<HTMLElement>): void => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        const el = rootRef.current;
        if (el === null) return;
        const rect = el.getBoundingClientRect();
        leftResizeRef.current = {
            startX: event.clientX,
            right: rect.right,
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

    const moveResizeLeft = (event: React.PointerEvent<HTMLElement>): void => {
        const r = leftResizeRef.current;
        if (r === null) return;
        const wantW = r.w - (event.clientX - r.startX);
        const w = Math.round(Math.max(ASSIST_MIN_W, Math.min(wantW, r.right)));
        setLayout({ x: Math.max(0, r.right - w), y: r.y, w, h: r.h });
    };

    const endResizeLeft = (event: React.PointerEvent<HTMLElement>): void => {
        if (leftResizeRef.current === null) return;
        leftResizeRef.current = null;
        setResizing(false);
        try {
            event.currentTarget.releasePointerCapture(event.pointerId);
        } catch {
            /* 已释放 */
        }
    };

    const drawer = pin === 'drawer';
    const anchorClass = layout === null ? 'right-4 top-1/2 -translate-y-1/2' : '';
    const layoutStyle: React.CSSProperties = layout === null ? {} : { left: layout.x, top: layout.y };
    const panelStyle: React.CSSProperties =
        layout === null
            ? { width: 'min(384px, calc(100vw - 1rem))', height: 'min(640px, calc(100vh - 2rem))' }
            : { left: layout.x, top: layout.y, width: layout.w, height: layout.h };

    // drawer（右侧贴边抽屉）：沿用导航栏（Sidebar hover-float）那种**同一个元素宽度过渡**——
    // 收起 = 窄轨道（32px，只露头像），hover 展开到 drawerWidth（200ms width 过渡），不再
    // 「收起/展开是两套 DOM」造成瞬时跳变、鼠标擦到右缘就整块弹出来（误触）。
    if (drawer) {
        return (
            <aside
                ref={rootRef}
                data-page-assistant-root
                {...(drawerHover ? {} : { 'data-drawer-collapsed': 'true' })}
                className={cn(
                    'group fixed inset-y-0 right-0 z-60 flex flex-col overflow-hidden border-l border-sidebar-border bg-sidebar text-sidebar-foreground text-sm',
                    drawerHover && 'shadow-xl',
                    // ui-token-ok: 抽屉 hover 展开/收起宽度过渡（与 EntityChat Sidebar hover-float 同一套 transition-[width]）
                    resizing ? 'select-none' : 'transition-[width] duration-200',
                    className,
                )}
                style={{ width: drawerHover ? drawerWidth : DRAWER_RAIL_W }}
                onPointerEnter={() => {
                    setDrawerHover(true);
                }}
                onPointerLeave={() => {
                    setDrawerHover(false);
                }}
            >
                {drawerHover ? null : (
                    <span className="absolute top-2 left-1/2 -translate-x-1/2">
                        <span
                            aria-hidden
                            className="flex size-6 items-center justify-center rounded-full bg-primary text-primary-foreground ring-1 ring-ring/40"
                        >
                            <Bot className="size-3.5" />
                        </span>
                        {collapsedAux}
                    </span>
                )}
                <div
                    className={cn(
                        'flex shrink-0 items-center gap-2 border-b border-border bg-muted/40 px-3 py-2 select-none',
                        drawerHover ? '' : 'invisible',
                    )}
                >
                    <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground ring-1 ring-ring/40">
                        <Bot className="size-3.5" aria-hidden />
                    </span>
                    <div className="min-w-0">
                        <div className="font-medium">{title}</div>
                        {subtitle === undefined ? null : (
                            <div className="truncate text-xs text-muted-foreground">{subtitle}</div>
                        )}
                    </div>
                    <div className="ml-auto flex shrink-0 items-center gap-1" data-no-drag>
                        {headerExtra}
                    </div>
                </div>
                <div className={cn('floating-assistant min-h-0 flex-1 overflow-hidden', drawerHover ? '' : 'invisible')}>
                    {available ? (
                        children
                    ) : (
                        <div className="p-3 text-sm text-muted-foreground">{reason ?? '模型不可用'}</div>
                    )}
                </div>
                <AssistantWidthGrip onDraggingChange={setResizing} />
            </aside>
        );
    }

    if (!open) {
        return (
            <div
                ref={rootRef}
                data-page-assistant-root
                className={cn(
                    'group fixed z-60 select-none',
                    anchorClass,
                    dragging ? 'cursor-grabbing' : 'cursor-grab',
                    className,
                )}
                style={layoutStyle}
                onPointerDown={beginDrag}
            >
                <button
                    type="button"
                    data-agent-id="page-assistant.toggle"
                    className="flex size-12 items-center justify-center rounded-full border border-ring/60 bg-card text-foreground shadow-xl hover:bg-accent hover:text-accent-foreground"
                    title={`${title}（可拖动 · 点击展开）`}
                    aria-label={`展开${title}`}
                    onClick={() => {
                        if (suppressClickRef.current) {
                            suppressClickRef.current = false;
                            return;
                        }
                        setOpen(true);
                        setLayout((prev) => (prev === null ? null : clampAssistantLayout(prev)));
                    }}
                >
                    <span className="flex size-9 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-sm">
                        <Bot className="size-5" aria-hidden />
                    </span>
                </button>
                {collapsedAux}
            </div>
        );
    }

    return (
        <div
            ref={rootRef}
            data-page-assistant-root
            className={cn(
                'fixed z-60 flex flex-col overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground text-sm shadow-2xl',
                anchorClass,
                (dragging || resizing) && 'select-none',
                className,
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
                <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground ring-1 ring-ring/40">
                    <Bot className="size-3.5" aria-hidden />
                </span>
                <div className="min-w-0">
                    <div className="font-medium">{title}</div>
                    {subtitle === undefined ? null : (
                        <div className="truncate text-xs text-muted-foreground">{subtitle}</div>
                    )}
                </div>
                <div className="ml-auto flex shrink-0 items-center gap-1" data-no-drag>
                    {headerExtra}
                    {headerExtra === undefined ? null : (
                        <span className="mx-0.5 h-4 w-px bg-border" aria-hidden />
                    )}
                    <Button
                        variant="ghost"
                        size="icon-xs"
                        data-agent-id="page-assistant.minimize"
                        className="text-muted-foreground"
                        title="收起成头像"
                        aria-label={`收起${title}`}
                        onClick={() => {
                            setOpen(false);
                        }}
                    >
                        <Minus aria-hidden />
                    </Button>
                </div>
            </div>
            <div className="floating-assistant min-h-0 flex-1 overflow-hidden">
                {available ? (
                    children
                ) : (
                    <div className="p-3 text-sm text-muted-foreground">{reason ?? '模型不可用'}</div>
                )}
            </div>
            {/* 左边缘：调宽度（贴右时向左拖才拉得开） */}
            <div
                data-no-drag
                role="separator"
                aria-label="拖动调整悬浮窗宽度"
                title="拖动调整宽度"
                className="absolute top-9 bottom-4 left-0 z-10 w-1.5 cursor-ew-resize"
                onPointerDown={beginResizeLeft}
                onPointerMove={moveResizeLeft}
                onPointerUp={endResizeLeft}
                onPointerCancel={endResizeLeft}
            />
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
                <span
                    className="pointer-events-none block size-2 rounded-br-sm border-r-2 border-b-2 border-current"
                    aria-hidden
                />
            </div>
        </div>
    );
}
