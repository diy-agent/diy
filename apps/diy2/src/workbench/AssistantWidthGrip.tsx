// AssistantWidthGrip.tsx —— 页面助手嵌入右侧（drawer / dock）时左缘的竖条手柄：
// 拖它改宽度（握住整条竖边，左拖变宽、右拖变窄），双击还原缺省 384。
// 与侧栏右缘手柄同一套做法（EntityChat Sidebar 的 onGripDown）：指针捕获 + 拖时禁选文字
// + 途中只改内存、松手才写 localStorage。

import * as React from 'react';

import {
    ASSISTANT_WIDTH_DEFAULT,
    setAssistantWidth,
    useAssistantWidth,
} from './assistantPin';

export function AssistantWidthGrip({
    onDraggingChange,
}: {
    /** 拖拽开始/结束（调用方用来摘掉宽度过渡，否则宽度追着鼠标跑） */
    onDraggingChange?: (dragging: boolean) => void;
} = {}): React.JSX.Element {
    const width = useAssistantWidth();
    const onPointerDown = React.useCallback(
        (event: React.PointerEvent<HTMLDivElement>) => {
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            onDraggingChange?.(true);
            const startX = event.clientX;
            const startWidth = width;
            let latest = width;
            document.body.style.userSelect = 'none';
            const onMove = (ev: PointerEvent) => {
                // 手柄在左缘：指针往左 → clientX 变小 → 宽度变大
                latest = startWidth + (startX - ev.clientX);
                setAssistantWidth(latest, false);
            };
            const onUp = () => {
                window.removeEventListener('pointermove', onMove);
                window.removeEventListener('pointerup', onUp);
                window.removeEventListener('pointercancel', onUp);
                document.body.style.userSelect = '';
                setAssistantWidth(latest, true);
                onDraggingChange?.(false);
            };
            window.addEventListener('pointermove', onMove);
            window.addEventListener('pointerup', onUp);
            window.addEventListener('pointercancel', onUp);
        },
        [width, onDraggingChange],
    );
    return (
        <div
            data-no-drag
            role="separator"
            aria-orientation="vertical"
            aria-label="拖动调整页面助手宽度"
            title="拖动调整宽度（双击还原）"
            onPointerDown={onPointerDown}
            onDoubleClick={() => {
                setAssistantWidth(ASSISTANT_WIDTH_DEFAULT);
            }}
            className="absolute inset-y-0 left-0 z-10 w-1.5 cursor-col-resize touch-none hover:bg-foreground/10 active:bg-foreground/20"
        />
    );
}
