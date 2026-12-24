// PageAssistant.tsx —— 主 app 的全局悬浮页面助手（批 12 / u24；批 16 补底栏配置；批 26 按钮与控制重排）。
//
// 任一页右侧都能看到的助手：
//   · 对话落在内置「页面助手」会话（server 启动时建好；落库有历史）；
//   · 发消息带当前页面地址；页面内容由 read_page 现读；页面工具只注入这个会话；
//   · 底栏与主聊天同一份 ComposerBar；页面助手不在 chat.list 里（store 过滤），
//     所以给 ComposerBar 一份只含 id / type / botId 的合成 Chat。
//
// 批 26（2026-12-24 用户）的形态 / 按钮：
//   · 两种形态：float 悬浮窗（收起成浮动球）/ docked 黏合到右侧（与左侧导航栏同构：
//     收缩也占右侧窄栏、不浮动盖住任务对话；展开时可占宽）；
//   · 标题栏：左侧头像 = 放大/缩小（展开 ⇄ 收起）；右侧图标 = page.eval / 自动收缩（pin）/
//     悬浮 ⇄ 黏合到右侧（原最小化按钮位）；
//   · 自动收缩：悬浮与黏合都有 —— 鼠标离开面板区域就收缩；黏合态鼠标移进窄栏自动展开；
//   · 浮动球头像：状态与任务图标一致（在跑绿 + 呼吸动效 / 出错红 / 常态），角上挂 ? / 未读 / 草稿。

import { useEffect, useRef, useState } from 'react';

import { Bot, PanelRight, Pin, PinOff } from 'lucide-react';

import {
    ComposerBar,
    Diy2ChatView,
    DraftBadge,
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
import { Button, cn } from '@diy-agent/ui-shadcn';

import { AssistantWidthGrip } from './AssistantWidthGrip';
import {
    ASSISTANT_RAIL_W,
    PAGE_ASSISTANT_CHAT_ID,
    setAssistantAutoCollapse,
    setAssistantPin,
    useAssistantAutoCollapse,
    useAssistantOpenSignal,
    useAssistantPin,
    useAssistantWidth,
} from './assistantPin';
import { FloatingAssistant } from './FloatingAssistant';
import { EvalAvatarAux, PageEvalSwitch } from './PageEvalControls';
import { SETTINGS_SECTIONS } from './settings';

export { PAGE_ASSISTANT_CHAT_ID };

/** 页面助手不进 chat.list（不进侧栏）：给底栏 chips 的最小 Chat 骨架（它们只读 id / type / botId） */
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

/** 浮动球 / 粘合窄栏里的头像盘：颜色与在跑动效跟任务图标同一口径（只有图标是 Bot） */
function AssistantAvatarDisc({ size = 'md' }: { size?: 'md' | 'sm' }): React.JSX.Element {
    const { running, broken } = useAssistantStatus();
    const ink = broken ? 'text-destructive' : running ? 'text-emerald-400' : 'text-primary-foreground';
    const disc = size === 'md' ? 'size-9' : 'size-8';
    const icon = size === 'md' ? 'size-5' : 'size-4';
    return (
        <span
            className={cn(
                'flex items-center justify-center rounded-full bg-primary shadow-sm',
                disc,
                ink,
            )}
        >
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

/** pin 按钮（批 26 改作「自动收缩」开关） */
function AutoCollapseToggle(): React.JSX.Element {
    const auto = useAssistantAutoCollapse();
    const title = auto ? '自动收缩：已开启（鼠标离开面板就收起，点击关闭）' : '自动收缩：已关闭（点击开启）';
    return (
        <Button
            variant="ghost"
            size="icon-xs"
            data-agent-id="page-assistant.autocollapse"
            aria-pressed={auto}
            className={auto ? 'text-primary' : 'text-muted-foreground'}
            title={title}
            aria-label={title}
            onClick={() => {
                setAssistantAutoCollapse(!auto);
            }}
        >
            {auto ? <Pin className="size-3.5" aria-hidden /> : <PinOff className="size-3.5" aria-hidden />}
        </Button>
    );
}

/** 原最小化按钮位：悬浮 ⇄ 黏合到右侧（两种形态之间切换） */
function DockToggle(): React.JSX.Element {
    const pin = useAssistantPin();
    const docked = pin === 'docked';
    const title = docked ? '取消黏合，回到悬浮' : '黏合到右侧';
    return (
        <Button
            variant="ghost"
            size="icon-xs"
            data-agent-id="page-assistant.dock"
            aria-pressed={docked}
            className={docked ? 'text-primary' : 'text-muted-foreground'}
            title={title}
            aria-label={title}
            onClick={() => {
                setAssistantPin(docked ? 'float' : 'docked');
            }}
        >
            <PanelRight className="size-3.5" aria-hidden />
        </Button>
    );
}

/** 标题栏右侧一组控制：脚本开关 + 自动收缩 + 悬浮⇄黏合 */
function AssistantHeaderControls(): React.JSX.Element {
    return (
        <>
            <PageEvalSwitch />
            <AutoCollapseToggle />
            <DockToggle />
        </>
    );
}

/**
 * docked：黏合到右侧（与左侧导航栏同构）。
 *   · 收缩也占右侧窄栏（不浮动盖住内容）；展开时占宽（主区让宽）。
 *   · 自动收缩开：鼠标移进窄栏自动展开、离开自动收缩；点头像也可切换。
 *   · 自动收缩关：点头像手动展开 / 收缩。
 */
function DockedAssistant({
    openSignal,
    autoCollapse,
}: {
    openSignal: number;
    autoCollapse: boolean;
}): React.JSX.Element {
    const width = useAssistantWidth();
    const [expanded, setExpanded] = useState(true);
    const [resizing, setResizing] = useState(false);
    const [flash, setFlash] = useState(false);
    const seenOpenSignal = useRef(openSignal);

    useEffect(() => {
        if (openSignal === seenOpenSignal.current) return;
        seenOpenSignal.current = openSignal;
        setExpanded(true);
        setFlash(true);
        const timer = setTimeout(() => {
            setFlash(false);
        }, 1200);
        return () => {
            clearTimeout(timer);
        };
    }, [openSignal]);

    return (
        <aside
            data-page-assistant-root
            {...(expanded ? {} : { 'data-docked-collapsed': 'true' })}
            {...(flash ? { 'data-open-flash': 'true' } : {})}
            onPointerEnter={() => {
                if (autoCollapse) setExpanded(true);
            }}
            onPointerLeave={() => {
                if (autoCollapse) setExpanded(false);
            }}
            className={cn(
                'relative z-60 flex h-full shrink-0 flex-col overflow-hidden border-l border-sidebar-border bg-sidebar text-sidebar-foreground text-sm',
                // ui-token-ok: 黏合态与左侧导航栏同一套宽度过渡（Sidebar 的 transition-[width]）
                resizing ? 'select-none' : 'transition-[width] duration-200',
                flash && 'ring-2 ring-ring ring-inset',
            )}
            style={{ width: expanded ? width : ASSISTANT_RAIL_W }}
        >
            {expanded ? (
                <>
                    <div className="flex shrink-0 items-center gap-2 border-b border-border bg-muted/40 px-3 py-2">
                        <button
                            type="button"
                            data-agent-id="page-assistant.toggle"
                            title="收起页面助手（缩到窄栏）"
                            aria-label="收起页面助手"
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
                            <div className="truncate text-xs text-muted-foreground">
                                读当前页面 · 指路高亮 · 按稳定目标点 / 填 / 滚
                            </div>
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
                <div className="flex justify-center pt-3">
                    <div className="relative">
                        <button
                            type="button"
                            data-agent-id="page-assistant.toggle"
                            title="展开页面助手"
                            aria-label="展开页面助手"
                            className="relative flex size-11 items-center justify-center rounded-full border border-ring/60 bg-card shadow-sm hover:bg-accent"
                            onClick={() => {
                                setExpanded(true);
                            }}
                        >
                            <AssistantAvatarDisc size="sm" />
                            <AssistantStatusBadges />
                        </button>
                        <EvalAvatarAux />
                    </div>
                </div>
            )}
        </aside>
    );
}

export function PageAssistant(): React.JSX.Element {
    const pin = useAssistantPin();
    const openSignal = useAssistantOpenSignal();
    const autoCollapse = useAssistantAutoCollapse();
    if (pin === 'docked') return <DockedAssistant openSignal={openSignal} autoCollapse={autoCollapse} />;
    return (
        <FloatingAssistant
            title="页面助手"
            subtitle="读当前页面 · 指路高亮 · 按稳定目标点 / 填 / 滚"
            storageKey="diy2:page-assistant.pos"
            headerExtra={<AssistantHeaderControls />}
            collapsedAvatar={<AssistantAvatarDisc />}
            collapsedBadges={<AssistantStatusBadges />}
            collapsedAux={<EvalAvatarAux />}
            defaultOpen={false}
            openSignal={openSignal}
            autoCollapse={autoCollapse}
        >
            <AssistantBody />
        </FloatingAssistant>
    );
}
