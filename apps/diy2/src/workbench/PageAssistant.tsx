// PageAssistant.tsx —— 主 app 的全局页面助手（批 26 简化为 dock 面板 + 可拖动浮动头像球）。
//
// 批 26（2026-12-24 用户）最终形态：
//   · 面板只保留 dock（贴右）一种位置，不再有「悬浮窗绝对坐标任意拖动」——和左侧导航栏同构：
//     - 固定态（pinned）：手动展开/折叠；展开占宽（主区让宽），折叠 = 28px 窄栏；
//     - 悬浮态（hover-float）：窄栏占位，hover 展开浮层覆盖（不挤主区），离开缩回；
//   · pin 按钮 = 固定 ⇄ 悬浮 两种导航态（同左侧导航栏的 pin）；边缘把手同构（点按展开/折叠）；
//   · 保留一颗浮动头像球（可拖动 + 记位置）；点它展开面板、再点折叠面板；
//     窄栏顶部头像也是入口（两个入口并存）；
//   · 头像状态与任务图标同口径（在跑绿 + 呼吸 / 出错红 / 常态）+ ? / 未读 / 草稿角标；
//   · 标题栏「⋯」扩展菜单里放故障注入（不再有右下角悬浮按钮）。

import { useEffect, useRef, useState } from 'react';

import { Bot, MoreHorizontal, Pin, PinOff, SlidersHorizontal, Zap } from 'lucide-react';

import {
    ComposerBar,
    Diy2ChatView,
    DraftBadge,
    EdgeHandle,
    PendingAskBadge,
    StatusMotionMark,
    UnreadBadge,
    navigate,
    useBrokenOf,
    useHasDraft,
    useMarkChatRead,
    usePendingAskOf,
    useRunningOf,
    useUnreadOf,
    type Chat,
} from '@diy-agent/entity-chat';
import {
    Button,
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
    cn,
} from '@diy-agent/ui-shadcn';

import { AssistantWidthGrip } from './AssistantWidthGrip';
import { requestChaosOpen } from './chaosOpen';
import { requestSwipeTuningOpen } from './swipeTuningOpen';
import {
    ASSISTANT_RAIL_W,
    PAGE_ASSISTANT_CHAT_ID,
    nextAssistantNavMode,
    setAssistantNavMode,
    setAssistantPanelOpen,
    useAssistantNavMode,
    useAssistantOpenSignal,
    useAssistantPanelOpen,
    useAssistantWidth,
} from './assistantPin';
import { EvalAvatarAux, PageEvalSwitch } from './PageEvalControls';
import { SETTINGS_SECTIONS } from './settings';

export { PAGE_ASSISTANT_CHAT_ID };

/** 页面助手不进侧栏：给底栏 chips 的最小 Chat 骨架（它们只读 id / type / botId） */
const PAGE_ASSISTANT_CHAT: Chat = { id: PAGE_ASSISTANT_CHAT_ID, type: 'assistant', botId: '' };

function openModelSettings(): void {
    navigate(SETTINGS_SECTIONS.model.address);
}

function openCompactSettings(): void {
    navigate(SETTINGS_SECTIONS.compact.address);
}

function AssistantBody(): React.JSX.Element {
    // 展开着的时候就算「看过它」—— 未读水位跟着清掉（收起 → 助手回话再积未读，头像亮蓝标）
    useMarkChatRead(PAGE_ASSISTANT_CHAT_ID);
    return (
        <Diy2ChatView
            chatId={PAGE_ASSISTANT_CHAT_ID}
            placeholder="问页面助手…（想在这个页面做什么）"
            emptyPrompt="问页面助手：它能读当前页面、指路高亮、按稳定目标帮你点。"
            composerExtras={
                <ComposerBar
                    chat={PAGE_ASSISTANT_CHAT}
                    onOpenModelSettings={openModelSettings}
                    onOpenCompactSettings={openCompactSettings}
                />
            }
            transformSend={(text) => `当前页面：${window.location.href}\n\n${text}`}
        />
    );
}

/** 状态口径与任务图标一致：上一轮出错 > 在跑 > 常态；未读 / 待答提问 / 草稿各自戴角标 */
function useAssistantStatus(): {
    running: boolean;
    broken: boolean;
    unread: number;
    asking: number;
    draft: boolean;
} {
    const running = useRunningOf(PAGE_ASSISTANT_CHAT_ID) > 0;
    const broken = useBrokenOf(PAGE_ASSISTANT_CHAT_ID) > 0;
    const unread = useUnreadOf(PAGE_ASSISTANT_CHAT_ID);
    const asking = usePendingAskOf(PAGE_ASSISTANT_CHAT_ID);
    const draft = useHasDraft(PAGE_ASSISTANT_CHAT_ID);
    return { running, broken, unread, asking, draft };
}

/** 头像盘：颜色与在跑动效跟任务图标同一口径（只有图标是 Bot） */
function AssistantAvatarDisc({ size = 'md' }: { size?: 'md' | 'rail' }): React.JSX.Element {
    const { running, broken } = useAssistantStatus();
    const ink = broken ? 'text-destructive' : running ? 'text-emerald-400' : 'text-primary-foreground';
    const disc = size === 'md' ? 'size-9' : 'size-5';
    const icon = size === 'md' ? 'size-5' : 'size-3';
    return (
        <span className={cn('flex items-center justify-center rounded-full bg-primary shadow-sm', disc, ink)}>
            {running ? (
                <StatusMotionMark icon={Bot} iconClass={icon} />
            ) : (
                <Bot className={icon} aria-hidden />
            )}
        </span>
    );
}

/** 头像角上的状态小图：? = 有提问等你答，未读 = 有未读，铅笔 = 有未提交草稿 */
function AssistantStatusBadges(): React.JSX.Element {
    const { asking, unread, draft } = useAssistantStatus();
    return (
        <>
            {asking > 0 ? <PendingAskBadge title={`${asking} 个提问等你回答`} /> : null}
            {unread > 0 ? <UnreadBadge count={unread} /> : null}
            {draft ? <DraftBadge /> : null}
        </>
    );
}

/** pin 按钮：固定 ⇄ 悬浮（与左侧导航栏同一套 pin 逻辑） */
function PinModeToggle(): React.JSX.Element {
    const mode = useAssistantNavMode();
    const next = nextAssistantNavMode(mode);
    const label = mode === 'pinned' ? '固定' : '悬浮';
    const nextLabel = next === 'pinned' ? '固定' : '悬浮';
    const title = `面板态：${label}（点击切到${nextLabel}态）`;
    return (
        <Button
            variant="ghost"
            size="icon-xs"
            data-agent-id="page-assistant.pin"
            data-nav-mode={mode}
            className="text-muted-foreground"
            title={title}
            aria-label={title}
            onClick={() => {
                setAssistantNavMode(next);
            }}
        >
            {mode === 'pinned' ? <Pin className="size-3.5" aria-hidden /> : <PinOff className="size-3.5" aria-hidden />}
        </Button>
    );
}

/** 标题栏最右的「⋯」扩展菜单：故障注入（批 26 u68 —— 不再用右下角悬浮按钮） */
function AssistantMoreMenu(): React.JSX.Element {
    return (
        <DropdownMenu>
            <DropdownMenuTrigger
                render={
                    <Button
                        variant="ghost"
                        size="icon-xs"
                        data-agent-id="page-assistant.more"
                        className="text-muted-foreground"
                        title="更多"
                        aria-label="更多操作"
                    />
                }
            >
                <MoreHorizontal className="size-3.5" aria-hidden />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-36">
                <DropdownMenuItem
                    onClick={() => {
                        requestChaosOpen();
                    }}
                >
                    <Zap className="size-3.5 text-amber-500" aria-hidden />
                    故障注入
                </DropdownMenuItem>
                <DropdownMenuItem
                    onClick={() => {
                        requestSwipeTuningOpen();
                    }}
                >
                    <SlidersHorizontal className="size-3.5" aria-hidden />
                    滑动参数
                </DropdownMenuItem>
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

/** 标题栏右侧一组控制：脚本开关 + 固定/悬浮 + ⋯扩展菜单 */
function AssistantHeaderControls(): React.JSX.Element {
    return (
        <>
            <PageEvalSwitch />
            <PinModeToggle />
            <AssistantMoreMenu />
        </>
    );
}

// ── 浮动头像球（可拖动 + 记位置）────────────────────────────────────────────

const BALL_KEY = 'diy2:page-assistant.ball';
const BALL_SIZE = 48;

function readBallPos(): { x: number; y: number } | null {
    try {
        const raw = localStorage.getItem(BALL_KEY);
        if (raw === null) return null;
        const parsed = JSON.parse(raw) as { x?: unknown; y?: unknown };
        if (typeof parsed.x !== 'number' || typeof parsed.y !== 'number') return null;
        return clampBall(parsed.x, parsed.y);
    } catch {
        return null;
    }
}

function clampBall(x: number, y: number): { x: number; y: number } {
    const maxX = Math.max(0, window.innerWidth - BALL_SIZE);
    const maxY = Math.max(0, window.innerHeight - BALL_SIZE);
    return { x: Math.min(Math.max(0, x), maxX), y: Math.min(Math.max(0, y), maxY) };
}

/** 浮动头像球：点展开 / 再点折叠；可拖到任意位置（localStorage 记坐标） */
function FloatingAvatarBall({
    expanded,
    onToggle,
}: {
    expanded: boolean;
    onToggle: () => void;
}): React.JSX.Element {
    const [pos, setPos] = useState<{ x: number; y: number } | null>(() => readBallPos());
    const [dragging, setDragging] = useState(false);
    const rootRef = useRef<HTMLDivElement | null>(null);
    const suppressClickRef = useRef(false);
    const dragRef = useRef<{ dx: number; dy: number; moved: boolean; startX: number; startY: number } | null>(null);
    const endDragRef = useRef<(() => void) | null>(null);

    useEffect(() => () => endDragRef.current?.(), []);

    useEffect(() => {
        if (dragging) return;
        try {
            if (pos === null) localStorage.removeItem(BALL_KEY);
            else localStorage.setItem(BALL_KEY, JSON.stringify(pos));
        } catch {
            /* 存储不可用：本次会话仍生效 */
        }
    }, [pos, dragging]);

    useEffect(() => {
        if (pos === null) return;
        const onResize = (): void => {
            setPos((prev) => (prev === null ? prev : clampBall(prev.x, prev.y)));
        };
        window.addEventListener('resize', onResize);
        return () => window.removeEventListener('resize', onResize);
    }, [pos === null]);

    const beginDrag = (event: React.PointerEvent<HTMLElement>): void => {
        if (event.button !== 0) return;
        const el = rootRef.current;
        if (el === null) return;
        const rect = el.getBoundingClientRect();
        suppressClickRef.current = false;
        const drag = {
            dx: event.clientX - rect.left,
            dy: event.clientY - rect.top,
            moved: false,
            startX: event.clientX,
            startY: event.clientY,
        };
        dragRef.current = drag;
        const onMove = (e: PointerEvent): void => {
            if (dragRef.current !== drag) return;
            if (!drag.moved && (Math.abs(e.clientX - drag.startX) > 4 || Math.abs(e.clientY - drag.startY) > 4)) {
                drag.moved = true;
                setDragging(true);
            }
            if (!drag.moved) return;
            setPos(clampBall(e.clientX - drag.dx, e.clientY - drag.dy));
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

    return (
        <div
            ref={rootRef}
            data-assistant-ball
            className={cn(
                'group fixed z-40 select-none',
                pos === null && 'top-1/2 right-4 -translate-y-1/2',
                dragging ? 'cursor-grabbing' : 'cursor-grab',
            )}
            style={pos === null ? undefined : { left: pos.x, top: pos.y }}
            onPointerDown={beginDrag}
        >
            <button
                type="button"
                data-agent-id="page-assistant.ball"
                aria-expanded={expanded}
                aria-label={expanded ? '折叠页面助手' : '展开页面助手'}
                title={expanded ? '折叠页面助手（可拖动）' : '展开页面助手（可拖动）'}
                className="relative flex size-12 items-center justify-center rounded-full border border-ring/60 bg-card text-foreground shadow-xl hover:bg-accent hover:text-accent-foreground"
                onClick={() => {
                    if (suppressClickRef.current) {
                        suppressClickRef.current = false;
                        return;
                    }
                    onToggle();
                }}
            >
                <AssistantAvatarDisc size="md" />
                <AssistantStatusBadges />
            </button>
            <EvalAvatarAux />
        </div>
    );
}

// ── dock 面板（同左侧导航栏：固定 / 悬浮 两态）─────────────────────────────

function DockedAssistant({ openSignal }: { openSignal: number }): React.JSX.Element {
    const width = useAssistantWidth();
    const mode = useAssistantNavMode();
    const pinnedOpen = useAssistantPanelOpen();
    const [hovered, setHovered] = useState(false);
    // 由浮动球 / 外部信号显式打开的（悬浮态下不因鼠标离开而自动收起；再点折叠）
    const [ballOpen, setBallOpen] = useState(false);
    const pointerInsideRef = useRef(false);
    const [resizing, setResizing] = useState(false);
    const [flash, setFlash] = useState(false);
    const seenOpenSignal = useRef(openSignal);

    useEffect(() => {
        if (openSignal === seenOpenSignal.current) return;
        seenOpenSignal.current = openSignal;
        setAssistantPanelOpen(true);
        setHovered(true);
        setBallOpen(true);
        setFlash(true);
        const timer = setTimeout(() => {
            setFlash(false);
        }, 1200);
        return () => {
            clearTimeout(timer);
        };
    }, [openSignal]);

    const hoverable = mode === 'hover-float';
    const expanded = hoverable ? hovered || ballOpen : pinnedOpen;
    const panelWidth = expanded ? width : ASSISTANT_RAIL_W;

    const setExpanded = (next: boolean): void => {
        if (hoverable) {
            setHovered(next);
            if (!next) setBallOpen(false);
        } else {
            setAssistantPanelOpen(next);
        }
    };
    const toggleExpanded = (): void => {
        setExpanded(!expanded);
    };
    // 浮动球：显式展开/折叠（悬浮态下点它不会被 hover 离开立刻收回去）
    const toggleFromBall = (): void => {
        if (hoverable) {
            if (expanded) {
                setHovered(false);
                setBallOpen(false);
            } else {
                setBallOpen(true);
            }
            return;
        }
        setAssistantPanelOpen(!pinnedOpen);
    };

    // 悬浮态：鼠标离开窄栏/浮层后自动收起；但菜单 / 弹窗开着时先不收（portal 在别处，
    // 否则鼠标一移进下拉菜单，面板就卸了菜单也点不到）—— 关掉后再由这个定时复核收起。
    useEffect(() => {
        if (!hoverable || !hovered || ballOpen) return;
        const timer = setInterval(() => {
            if (pointerInsideRef.current) return;
            if (document.querySelector('[role="menu"],[role="dialog"],[role="listbox"]') !== null) return;
            setHovered(false);
        }, 180);
        return () => {
            clearInterval(timer);
        };
    }, [hoverable, hovered, ballOpen]);

    // u70：固定态收起时彻底不占窄栏（彻底消失，通过头像球拉起）；
    // 只有浮动面板态（hover-float）才保留 28px 窄栏占位防遮挡。
    if (!hoverable && !expanded) {
        return <FloatingAvatarBall expanded={false} onToggle={toggleFromBall} />;
    }

    return (
        <>
            <aside
                data-page-assistant-root
                data-nav-mode={mode}
                {...(expanded ? {} : { 'data-docked-collapsed': 'true' })}
                {...(flash ? { 'data-open-flash': 'true' } : {})}
                onPointerEnter={() => {
                    pointerInsideRef.current = true;
                    setHovered(true);
                }}
                onPointerLeave={() => {
                    pointerInsideRef.current = false;
                    // 立即收起只在非悬浮态 / 无 portal 时；悬浮态交给上面的定时复核
                    if (!hoverable) return;
                    if (document.querySelector('[role="menu"],[role="dialog"],[role="listbox"]') === null && !ballOpen) {
                        setHovered(false);
                    }
                }}
                className={cn(
                    'group relative z-40 h-full shrink-0',
                    // ui-token-ok: 固定态展开/收起与左侧导航栏同一套宽度过渡（Sidebar 的 transition-[width]）
                    !hoverable && !resizing && 'transition-[width] duration-200',
                )}
                style={{ width: hoverable ? ASSISTANT_RAIL_W : width }}
            >
                <div
                    data-docked-panel
                    className={cn(
                        'flex flex-col overflow-hidden border-l border-sidebar-border bg-sidebar text-sidebar-foreground text-sm',
                        hoverable ? 'absolute inset-y-0 right-0 z-40' : 'relative h-full',
                        // ui-token-ok: 悬浮态窄栏展开浮层与侧栏同一套宽度过渡
                        resizing ? 'select-none' : 'transition-[width] duration-200',
                        expanded && 'shadow-xl',
                        flash && 'ring-2 ring-ring ring-inset',
                    )}
                    style={{ width: panelWidth }}
                >
                    {expanded ? (
                        <>
                            <div className="flex shrink-0 items-center gap-2 border-b border-border bg-muted/40 px-3 py-2">
                                <button
                                    type="button"
                                    data-agent-id="page-assistant.toggle"
                                    title="折叠页面助手（缩到窄栏）"
                                    aria-label="折叠页面助手"
                                    className="flex size-7 shrink-0 items-center justify-center rounded-full hover:bg-accent"
                                    onClick={() => {
                                        setExpanded(false);
                                    }}
                                >
                                    <span className="flex size-6 items-center justify-center rounded-full bg-primary text-primary-foreground ring-1 ring-ring/40">
                                        <Bot className="size-3.5" aria-hidden />
                                    </span>
                                </button>
                                <div className="min-w-0">
                                    <div className="font-medium">页面助手</div>
                                </div>
                                <div className="ml-auto flex shrink-0 items-center gap-1" data-no-drag>
                                    <AssistantHeaderControls />
                                </div>
                            </div>
                            <div className="floating-assistant min-h-0 flex-1 overflow-hidden">
                                <AssistantBody />
                            </div>
                            <AssistantWidthGrip onDraggingChange={setResizing} />
                        </>
                    ) : (
                        <div className="flex justify-center pt-2">
                            <div className="relative">
                                <button
                                    type="button"
                                    data-agent-id="page-assistant.toggle"
                                    title="展开页面助手"
                                    aria-label="展开页面助手"
                                    className="relative flex size-7 items-center justify-center rounded-full border border-ring/60 bg-card shadow-sm hover:bg-accent"
                                    onClick={() => {
                                        setExpanded(true);
                                    }}
                                >
                                    <AssistantAvatarDisc size="rail" />
                                    <AssistantStatusBadges />
                                </button>
                                <EvalAvatarAux />
                            </div>
                        </div>
                    )}
                </div>
                {/* 边缘把手：点击展开/折叠；悬浮态展开成浮层时跟到浮层左缘；固定态贴 aside 左缘 */}
                <EdgeHandle
                    side="right"
                    storageKey="assistant"
                    data-agent-id="page-assistant.handle"
                    expanded={expanded}
                    onToggle={toggleExpanded}
                    style={{ left: hoverable ? ASSISTANT_RAIL_W - panelWidth : 0 }}
                />
            </aside>
            <FloatingAvatarBall expanded={expanded} onToggle={toggleFromBall} />
        </>
    );
}

export function PageAssistant(): React.JSX.Element {
    const openSignal = useAssistantOpenSignal();
    return <DockedAssistant openSignal={openSignal} />;
}
