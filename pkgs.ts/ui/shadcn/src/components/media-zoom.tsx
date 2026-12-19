// media-zoom —— 媒体（图片 / mermaid 图）双击放大查看：半屏浮层 + 可拖高度 + 滚轮/按钮缩放 + 拖动平移。
//
// 为什么放在 ui-shadcn 的 components/（而不是 components/ui/）：
//   · 聊天的两套表面（entity-chat / agent-ui-shadcn）和 a2ui 的 MermaidBlock 都要用，
//     它是纯展示组件（props 进 DOM 出，不碰 store / RPC / 业务词表）；
//   · components/ui/ 只放 shadcn registry 的原样组件（会被 CLI 重跑覆盖），所以另放一层。
//
// 交互（2026-12-19 用户提）：
//   · 双击页内元素 → 打开浮层（默认宽 50vw、高 50vh，居中）；Esc / 点背景 / 关闭键收起；
//   · 浮层底边可拖动调高度；滚轮缩放（0.2×–8×）；按住内容拖动平移；
//   · 右侧一条竖向按钮条：放大 / 当前百分比 / 缩小 / 重置 / 关闭。

import * as React from 'react';
import { createPortal } from 'react-dom';
import { RotateCcwIcon, XIcon, ZoomInIcon, ZoomOutIcon } from 'lucide-react';

import { cn } from '../lib/cn';
import { Button } from './ui/button';

const MIN_SCALE = 0.2;
const MAX_SCALE = 8;
const ZOOM_STEP = 1.25;
const MIN_PANEL_HEIGHT = 160;
const VIEWPORT_MARGIN = 8;
/** 滚轮灵敏度：每个像素乘 exp(-deltaY * k)；普通鼠标一格（±100）≈ ±16% */
const WHEEL_ZOOM_SPEED = 0.0015;

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

export interface MediaZoomProps {
    /** 页内展示的元素：双击它打开放大浮层 */
    children: React.ReactNode;
    /** 放大浮层里画什么（通常是与 children 同内容、但不带页内尺寸限制的那份） */
    content: React.ReactNode;
    /** 浮层标题（aria-label） */
    title?: string;
    /** 触发包装标签：行内元素用 span（嵌在 <p> 里不非法），块级用 div */
    as?: 'span' | 'div';
    className?: string;
}

interface PanelBox {
    height: number;
    top: number;
}

export function MediaZoom({ children, content, title, as = 'span', className }: MediaZoomProps): React.ReactElement {
    const [open, setOpen] = React.useState(false);
    const [scale, setScale] = React.useState(1);
    const [offset, setOffset] = React.useState<{ x: number; y: number }>({ x: 0, y: 0 });
    const [panel, setPanel] = React.useState<PanelBox>({ height: MIN_PANEL_HEIGHT, top: 0 });
    const viewportRef = React.useRef<HTMLDivElement>(null);
    const panelRef = React.useRef<HTMLDivElement>(null);

    const openViewer = React.useCallback(() => {
        // 初始就是半屏（50vh），宽度由面板 CSS 定（50vw）
        const vh = window.innerHeight;
        const height = clamp(Math.round(vh * 0.5), MIN_PANEL_HEIGHT, vh - VIEWPORT_MARGIN * 2);
        const top = Math.max(VIEWPORT_MARGIN, Math.round((vh - height) / 2));
        setScale(1);
        setOffset({ x: 0, y: 0 });
        setPanel({ height, top });
        setOpen(true);
    }, []);

    const closeViewer = React.useCallback(() => setOpen(false), []);

    const resetZoom = React.useCallback(() => {
        setScale(1);
        setOffset({ x: 0, y: 0 });
    }, []);

    React.useEffect(() => {
        if (!open) return;
        const onKey = (event: KeyboardEvent): void => {
            if (event.key === 'Escape') closeViewer();
        };
        window.addEventListener('keydown', onKey);
        panelRef.current?.focus();
        return () => window.removeEventListener('keydown', onKey);
    }, [open, closeViewer]);

    // 滚轮缩放：必须 passive:false 才能 preventDefault（否则页面会跟着滚）
    React.useEffect(() => {
        if (!open) return;
        const el = viewportRef.current;
        if (el === null) return;
        const onWheel = (event: WheelEvent): void => {
            event.preventDefault();
            const factor = Math.exp(-event.deltaY * WHEEL_ZOOM_SPEED);
            setScale((prev) => clamp(prev * factor, MIN_SCALE, MAX_SCALE));
        };
        el.addEventListener('wheel', onWheel, { passive: false });
        return () => el.removeEventListener('wheel', onWheel);
    }, [open]);

    const startPan = (event: React.PointerEvent<HTMLDivElement>): void => {
        if (event.button !== 0) return;
        const startX = event.clientX;
        const startY = event.clientY;
        const originX = offset.x;
        const originY = offset.y;
        const onMove = (move: PointerEvent): void => {
            setOffset({ x: originX + (move.clientX - startX), y: originY + (move.clientY - startY) });
        };
        const onUp = (): void => {
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
    };

    const startResize = (event: React.PointerEvent<HTMLDivElement>): void => {
        event.preventDefault();
        event.stopPropagation();
        const startY = event.clientY;
        const startHeight = panel.height;
        const startTop = panel.top;
        const onMove = (move: PointerEvent): void => {
            const vh = window.innerHeight;
            const maxHeight = vh - VIEWPORT_MARGIN * 2;
            const nextHeight = clamp(startHeight + (move.clientY - startY), MIN_PANEL_HEIGHT, maxHeight);
            // 长高超过底边余量时把面板顶也往上提，保持底边不越界（往上拖不移动顶）
            const overflow = startTop + nextHeight - (vh - VIEWPORT_MARGIN);
            const nextTop = Math.max(VIEWPORT_MARGIN, startTop - Math.max(0, overflow));
            setPanel({ height: nextHeight, top: nextTop });
        };
        const onUp = (): void => {
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
    };

    const overlay =
        !open || typeof document === 'undefined'
            ? null
            : createPortal(
                  <div
                      data-slot="media-zoom-overlay"
                      className="fixed inset-0 z-50 bg-black/50"
                      onPointerDown={(event) => {
                          if (event.target === event.currentTarget) closeViewer();
                      }}
                  >
                      <div
                          ref={panelRef}
                          role="dialog"
                          aria-modal="true"
                          aria-label={title ?? '放大查看'}
                          tabIndex={-1}
                          data-slot="media-zoom-panel"
                          className="fixed flex flex-col overflow-hidden rounded-xl border border-border bg-card text-foreground shadow-lg outline-none"
                          style={{
                              left: '50%',
                              top: panel.top,
                              transform: 'translateX(-50%)',
                              width: 'clamp(20rem, 50vw, 94vw)',
                              height: panel.height,
                          }}
                          onPointerDown={(event) => event.stopPropagation()}
                      >
                          <div className="flex min-h-0 flex-1">
                              <div
                                  ref={viewportRef}
                                  data-slot="media-zoom-viewport"
                                  className="relative min-h-0 min-w-0 flex-1 cursor-grab overflow-hidden select-none active:cursor-grabbing"
                                  onPointerDown={startPan}
                              >
                                  <div
                                      className="flex h-full w-full items-center justify-center [&_img]:max-h-full [&_img]:max-w-full [&_img]:object-contain [&_svg]:h-auto [&_svg]:max-h-full [&_svg]:max-w-full"
                                      style={{
                                          transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})`,
                                          transformOrigin: 'center center',
                                      }}
                                  >
                                      {content}
                                  </div>
                              </div>
                              <div
                                  data-slot="media-zoom-strip"
                                  className="flex w-11 shrink-0 flex-col items-center justify-center gap-1 border-l border-border bg-card p-1"
                              >
                                  <Button
                                      variant="ghost"
                                      size="icon-sm"
                                      title="放大"
                                      aria-label="放大"
                                      onClick={() => setScale((prev) => clamp(prev * ZOOM_STEP, MIN_SCALE, MAX_SCALE))}
                                  >
                                      <ZoomInIcon />
                                  </Button>
                                  <span
                                      data-slot="media-zoom-percent"
                                      className="w-10 text-center text-xs tabular-nums text-muted-foreground"
                                  >
                                      {Math.round(scale * 100)}%
                                  </span>
                                  <Button
                                      variant="ghost"
                                      size="icon-sm"
                                      title="缩小"
                                      aria-label="缩小"
                                      onClick={() => setScale((prev) => clamp(prev / ZOOM_STEP, MIN_SCALE, MAX_SCALE))}
                                  >
                                      <ZoomOutIcon />
                                  </Button>
                                  <Button
                                      variant="ghost"
                                      size="icon-sm"
                                      title="重置缩放"
                                      aria-label="重置缩放"
                                      onClick={resetZoom}
                                  >
                                      <RotateCcwIcon />
                                  </Button>
                                  <Button
                                      variant="ghost"
                                      size="icon-sm"
                                      title="关闭（Esc）"
                                      aria-label="关闭"
                                      onClick={closeViewer}
                                  >
                                      <XIcon />
                                  </Button>
                              </div>
                          </div>
                          <div
                              data-slot="media-zoom-resize"
                              role="separator"
                              aria-orientation="horizontal"
                              aria-label="拖动调整高度"
                              title="拖动调整高度"
                              className="flex h-4 cursor-ns-resize items-center justify-center border-t border-border bg-muted/40"
                              onPointerDown={startResize}
                          >
                              <span className="h-1 w-8 rounded-full bg-muted-foreground/40" />
                          </div>
                      </div>
                  </div>,
                  document.body,
              );

    const Wrap = as === 'div' ? 'div' : 'span';
    return (
        <>
            <Wrap
                data-slot="media-zoom-trigger"
                className={cn('inline-block align-middle', className)}
                onDoubleClick={(event: React.MouseEvent) => {
                    event.preventDefault();
                    openViewer();
                }}
            >
                {children}
            </Wrap>
            {overlay}
        </>
    );
}
