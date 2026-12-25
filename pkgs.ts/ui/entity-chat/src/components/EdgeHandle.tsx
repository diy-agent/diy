// EdgeHandle.tsx —— 侧栏边缘那颗可拖的窄小把手（批 26 u67）。
//
// 两侧侧栏（左导航 / 右黏合助手）共用一份：
//   · 位置：贴侧栏内侧边缘、竖直方向默认居中；按住可沿边缘上下拖拉移动（记 localStorage，按高度比例存）；
//   · 点击：展开 / 缩回（不拖时算点击，拖过 3px 算移动、不触发切换）；
//   · 透明度：默认 60%（淡而不隐形，不遮挡底下图标），鼠标靠近（hover 所在侧栏 / 把手本身）时变不透明；
//   · 颜色（u76）：用侧栏 surface token（bg-sidebar-accent / border-sidebar-ring / text-sidebar-foreground），
//     不用 bg-popover —— 在暗色下 popover 与 sidebar 几乎同色。 
//   · 形状（u71）：不是一根细条 —— 圆角小牌 + 箭头（收缩/展开时箭头方向翻转），
//     用伸缩箭头隐喻表示「点了会把侧栏往哪边收 / 展开」。

import { ChevronLeft, ChevronRight } from 'lucide-react';
import * as React from 'react';

import { cn } from '@diy-agent/ui-shadcn';

const HANDLE_H = 48;
const HANDLE_W = 12;
const KEY_PREFIX = 'diy2:edge-handle:';
const DRAG_THRESHOLD = 3;

function loadFraction(storageKey: string): number {
    try {
        const stored = localStorage.getItem(KEY_PREFIX + storageKey);
        if (stored !== null && stored !== '') {
            const raw = Number(stored);
            if (Number.isFinite(raw) && raw >= 0 && raw <= 1) return raw;
        }
    } catch {
        /* 存储不可用：用缺省 */
    }
    return 0.5;
}

function saveFraction(storageKey: string, value: number): void {
    try {
        localStorage.setItem(KEY_PREFIX + storageKey, String(value));
    } catch {
        /* 存储不可用：本次会话仍生效 */
    }
}

export interface EdgeHandleProps {
    /** left = 左侧栏（把手贴其右缘）；right = 右侧栏（把手贴其左缘） */
    side: 'left' | 'right';
    /** localStorage 键（按侧栏各存各的上下位置） */
    storageKey: string;
    /** 所属侧栏当前是否展开（只用于 aria / tooltip 文案） */
    expanded: boolean;
    /** 点击切换展开 / 缩回 */
    onToggle: () => void;
    /** 自定义 tooltip（缺省按 expanded 说「收起 / 展开」） */
    title?: string;
    /** 额外定位覆盖（如右侧黏合助手展开成浮层时，把把手跟到浮层左缘） */
    style?: React.CSSProperties;
    className?: string;
    'data-agent-id'?: string;
}

export function EdgeHandle({
    side,
    storageKey,
    expanded,
    onToggle,
    title,
    style,
    className,
    'data-agent-id': dataAgentId,
}: EdgeHandleProps): React.JSX.Element {
    const [fraction, setFraction] = React.useState<number>(() => loadFraction(storageKey));
    const fractionRef = React.useRef(fraction);
    const [dragging, setDragging] = React.useState(false);
    const suppressClickRef = React.useRef(false);
    const dragRef = React.useRef<{
        startY: number;
        moved: boolean;
        top: number;
        height: number;
        host: HTMLElement;
    } | null>(null);
    const endRef = React.useRef<(() => void) | null>(null);

    React.useEffect(
        () => () => {
            endRef.current?.();
        },
        [],
    );

    const label = title ?? (expanded ? '收起侧栏' : '展开侧栏');

    const onPointerDown = (event: React.PointerEvent<HTMLButtonElement>): void => {
        if (event.button !== 0) return;
        event.stopPropagation();
        const host = event.currentTarget.parentElement;
        if (host === null) return;
        const rect = host.getBoundingClientRect();
        if (rect.height <= HANDLE_H) return;
        suppressClickRef.current = false;
        const drag = {
            startY: event.clientY,
            moved: false,
            top: rect.top,
            height: rect.height,
            host,
        };
        dragRef.current = drag;
        const onMove = (ev: PointerEvent): void => {
            if (dragRef.current !== drag) return;
            if (!drag.moved && Math.abs(ev.clientY - drag.startY) > DRAG_THRESHOLD) {
                drag.moved = true;
                suppressClickRef.current = true;
                setDragging(true);
            }
            if (!drag.moved) return;
            const usable = drag.height - HANDLE_H;
            const y = Math.min(Math.max(0, ev.clientY - drag.top - HANDLE_H / 2), usable);
            const next = usable <= 0 ? 0.5 : y / usable;
            fractionRef.current = next;
            setFraction(next);
        };
        const finish = (): void => {
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', finish);
            window.removeEventListener('pointercancel', finish);
            endRef.current = null;
            const active = dragRef.current;
            dragRef.current = null;
            setDragging(false);
            if (active?.moved === true) saveFraction(storageKey, fractionRef.current);
        };
        endRef.current = finish;
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', finish);
        window.addEventListener('pointercancel', finish);
    };

    return (
        <button
            type="button"
            data-agent-id={dataAgentId}
            aria-label={label}
            title={label}
            aria-expanded={expanded}
            data-edge-handle={side}
            className={cn(
                'absolute top-0 z-40 flex items-center justify-center rounded-full border border-sidebar-ring bg-sidebar-accent text-sidebar-foreground shadow-sm opacity-60 transition-opacity hover:opacity-100 focus-visible:opacity-100 group-hover:opacity-100',
                dragging ? 'cursor-grabbing opacity-100' : 'cursor-grab',
                side === 'left' ? 'right-0' : 'left-0',
                className,
            )}
            style={{
                width: HANDLE_W,
                height: HANDLE_H,
                top: `calc(${String(fraction * 100)}% - ${String(fraction * HANDLE_H)}px)`,
                ...style,
            }}
            onPointerDown={onPointerDown}
            onClick={(event) => {
                event.stopPropagation();
                if (suppressClickRef.current) {
                    suppressClickRef.current = false;
                    return;
                }
                onToggle();
            }}
        >
            {/* u71：伸缩箭头 —— 左侧栏展开时指向收起方向（左），收起时指向展开方向（右）；
                右侧栏反过来（往右收 / 往左展） */}
            {(() => {
                const pointsLeft = side === 'left' ? expanded : !expanded;
                return pointsLeft ? (
                    <ChevronLeft data-handle-arrow="left" className="size-2.5" aria-hidden />
                ) : (
                    <ChevronRight data-handle-arrow="right" className="size-2.5" aria-hidden />
                );
            })()}
        </button>
    );
}
