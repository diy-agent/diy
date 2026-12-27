// picker-sheet.tsx —— 所有 chip 选择器共用的半屏弹层外壳（u103 / u104 / u105）。
//
// 一个壳 = 贴视口顶的 fixed 弹层 + 左列表 / 右详情分栏 + 底边拖高度 + 中线拖宽度：
//   · 高度：所有选择器共用同一份状态与 localStorage 记忆（沿用 slash 弹层的高度 key）；
//   · 宽度：中线（左右分隔条）可拖 + 键盘 ←/→ 调，存 PICKER_SHEET_SPLIT_KEY；
//   · 列表：顶部可放筛选条（u104：@ 任务/项目/全局，# WorkItem/WorkItem批次）；
//   · 详情：右侧占剩余宽，内容由调用方给（SkillDetailPane / MentionDetailPane）。
//
// 只导出组件（Vite Fast Refresh 要求），纯函数在 slash-sheet.ts。
import * as React from 'react';

import { X } from 'lucide-react';

import {
    clampPickerSplitWidth,
    clampSlashSheetHeight,
    SLASH_SHEET_BOTTOM_GAP,
    SLASH_SHEET_MIN_HEIGHT,
} from './slash-sheet';

export type PickerKind = 'slash' | 'mention' | 'ref' | 'skill';

export interface PickerSheetProps {
    kind: PickerKind;
    /** aria-label（slash 命令 / 提及 / 引用 / 技能） */
    label: string;
    height: number | null;
    onHeight: (next: number) => void;
    splitWidth: number;
    onSplitWidth: (next: number) => void;
    /** 左上筛选条（u104）；不传就不留这一行 */
    filters?: React.ReactNode | undefined;
    /** 左侧列表（自己渲染 ul / 滚动交给壳的 overflow-auto） */
    list: React.ReactNode;
    /** 右侧详情（选中项的详细信息） */
    detail: React.ReactNode;
    /** 关闭（点外部 / 右上角关闭按钮） */
    onClose: () => void;
}

/** 所有选择器共用的半屏弹层外壳 */
export function PickerSheet({
    kind,
    label,
    height,
    onHeight,
    splitWidth,
    onSplitWidth,
    filters,
    list,
    detail,
    onClose,
}: PickerSheetProps): React.JSX.Element {
    const rootRef = React.useRef<HTMLDivElement | null>(null);
    // 点弹层外部任意位置关掉（pointerdown 捕获阶段：不会漏掉里面的 preventDefault）
    React.useEffect(() => {
        const onPointerDown = (event: PointerEvent): void => {
            const root = rootRef.current;
            if (root === null) return;
            if (event.target instanceof Node && root.contains(event.target)) return;
            onClose();
        };
        document.addEventListener('pointerdown', onPointerDown, true);
        return () => document.removeEventListener('pointerdown', onPointerDown, true);
    }, [onClose]);
    const widthStyle = splitWidth;
    const heightStyle =
        height === null
            ? '50%'
            : `min(${String(Math.max(SLASH_SHEET_MIN_HEIGHT, height))}px, calc(100vh - ${String(SLASH_SHEET_BOTTOM_GAP)}px))`;
    return (
        <div
            ref={rootRef}
            data-picker-sheet={kind}
            {...(kind === 'slash' ? { 'data-slash-sheet': '' } : {})}
            role="dialog"
            aria-label={label}
            className="fixed inset-x-0 top-0 z-50 flex flex-col bg-popover shadow-lg"
            style={{ height: heightStyle }}
        >
            <button
                type="button"
                data-picker-close
                aria-label="关闭"
                title="关闭"
                onClick={onClose}
                className="absolute top-2 right-2 z-10 inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
                <X className="size-4" />
            </button>
            <div className="flex min-h-0 flex-1">
                <div
                    className="flex min-h-0 shrink-0 flex-col border-r border-border"
                    style={{ width: `min(${String(widthStyle)}px, calc(100vw - 240px))` }}
                >
                    {filters}
                    <div className="min-h-0 flex-1 overflow-auto">{list}</div>
                </div>
                {/* u105：中线可拖（改左右宽度）；键盘 ←/→ 也能调 */}
                <div
                    data-picker-divider
                    role="separator"
                    aria-orientation="vertical"
                    aria-label="拖动调节分栏宽度"
                    tabIndex={0}
                    title="拖动调节分栏宽度（←/→ 也可调）"
                    onPointerDown={(event) => {
                        event.preventDefault();
                        event.currentTarget.setPointerCapture(event.pointerId);
                    }}
                    onPointerMove={(event) => {
                        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
                        onSplitWidth(clampPickerSplitWidth(event.clientX, window.innerWidth));
                    }}
                    onPointerUp={(event) => {
                        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                            event.currentTarget.releasePointerCapture(event.pointerId);
                        }
                    }}
                    onKeyDown={(event) => {
                        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
                        event.preventDefault();
                        onSplitWidth(
                            clampPickerSplitWidth(
                                splitWidth + (event.key === 'ArrowRight' ? 24 : -24),
                                window.innerWidth,
                            ),
                        );
                    }}
                    className="w-1 shrink-0 cursor-col-resize touch-none bg-border/60 hover:bg-primary/30 focus-visible:bg-primary/30 focus-visible:outline-none"
                />
                <div className="min-w-0 flex-1 overflow-y-auto p-4 pr-10">{detail}</div>
            </div>
            {/* 底边拖高度（u88）：所有选择器共用同一份高度记忆 */}
            <div
                data-slash-sheet-resize
                role="separator"
                aria-orientation="horizontal"
                aria-label="拖动调节高度"
                tabIndex={0}
                title="拖动调节高度（↑↓ 也可调）"
                onPointerDown={(event) => {
                    event.preventDefault();
                    event.currentTarget.setPointerCapture(event.pointerId);
                }}
                onPointerMove={(event) => {
                    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
                    onHeight(clampSlashSheetHeight(event.clientY, window.innerHeight));
                }}
                onPointerUp={(event) => {
                    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                        event.currentTarget.releasePointerCapture(event.pointerId);
                    }
                }}
                onKeyDown={(event) => {
                    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
                    event.preventDefault();
                    const base = height ?? window.innerHeight / 2;
                    onHeight(
                        clampSlashSheetHeight(base + (event.key === 'ArrowDown' ? 24 : -24), window.innerHeight),
                    );
                }}
                className="flex h-2 shrink-0 cursor-row-resize touch-none items-center justify-center border-t border-border bg-muted/60 hover:bg-primary/15 focus-visible:bg-primary/15 focus-visible:outline-none"
            >
                <div className="h-0.5 w-8 rounded-full bg-muted-foreground/60" />
            </div>
        </div>
    );
}

export interface PickerFilterOption {
    readonly value: string;
    readonly label: string;
}

/** 选择器左上角的筛选条（u104）：一排可切换的类别按钮；点它们不抢输入框焦点 */
export function PickerFilterBar({
    options,
    value,
    onChange,
}: {
    options: readonly PickerFilterOption[];
    value: string;
    onChange: (next: string) => void;
}): React.JSX.Element {
    return (
        <div
            data-picker-filters
            className="flex shrink-0 items-center gap-1 border-b border-border px-2 py-1"
        >
            {options.map((option) => {
                const active = option.value === value;
                return (
                    <button
                        key={option.value}
                        type="button"
                        aria-pressed={active}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => onChange(option.value)}
                        className={`rounded px-1.5 py-0.5 text-xs ${
                            active ? 'bg-accent text-foreground' : 'text-muted-foreground hover:bg-muted/60'
                        }`}
                    >
                        {option.label}
                    </button>
                );
            })}
        </div>
    );
}
