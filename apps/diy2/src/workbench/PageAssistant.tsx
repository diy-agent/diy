// PageAssistant.tsx —— 主 app 的全局悬浮页面助手（批 12 / u24；批 16 补回底栏配置 / 花费指示器）。
//
// 任一页（房间 / 设置 / 所有房间…）右侧都能看到的悬浮助手：
//   · 对话落在内置「页面助手」会话（server 启动时建好；落库有历史，不进会话侧栏）；
//   · 发消息带当前页面地址（模型知道「这个页面」是哪一页）；页面内容由 read_page 现读；
//   · 页面工具（read_page / guide_page / act_page）只注入这个会话；
//   · 底栏与主聊天同一份 ComposerBar：上下文占用 / 本会话花费 / 模型 + effort / 后台任务
//     （批 16：之前只挂了 Diy2ChatView 的 modeChip，这几枚漏挂；page-assistant 不在 chat.list
//      里，拿不到 Chat 行，所以给 ComposerBar 一个只含 id / type / botId 的合成 Chat ——
//      chips 只读这三个字段，bot 配置按 type='assistant' 反查）。
//
// pin 形态：float（悬浮窗，可拖可调）/ drawer（右侧抽屉，满高盖住内容）/
// dock（挤占屏幕的侧边栏位置：flex 兄弟，主区让宽，见 WorkbenchApp 的 flex 行）。
// 标题栏只留 2 颗图标按钮：悬浮态 = pin（回上次停靠形态）+ 收起；停靠/抽屉态 =
// pin（回悬浮）+ 抽屉⇄停靠切换（pin 记住上次选的是抽屉还是停靠，见 assistantPin）。

import { useEffect, useRef, useState } from 'react';

import { Columns2, PanelRight, Pin, PinOff } from 'lucide-react';

import { ComposerBar, Diy2ChatView, navigate, type Chat } from '@diy-agent/entity-chat';
import { Button, cn } from '@diy-agent/ui-shadcn';

import { AssistantWidthGrip } from './AssistantWidthGrip';
import {
    PAGE_ASSISTANT_CHAT_ID,
    setAssistantPin,
    useAssistantLastDock,
    useAssistantOpenSignal,
    useAssistantPin,
    useAssistantWidth,
    type AssistantPin,
    type DockedPin,
} from './assistantPin';
import { FloatingAssistant } from './FloatingAssistant';
import { EvalAvatarAux, PageEvalSwitch } from './PageEvalControls';
import { SETTINGS_SECTIONS } from './settings';

export { PAGE_ASSISTANT_CHAT_ID };

/** 页面助手不进 chat.list（不进侧栏）：给底栏 chips 的最小 Chat 骨架（它们只读 id / type / botId） */
const PAGE_ASSISTANT_CHAT: Chat = { id: PAGE_ASSISTANT_CHAT_ID, type: 'assistant', botId: '' };

const DOCK_LABEL: Record<DockedPin, string> = { drawer: '抽屉', dock: '停靠' };

function openModelSettings(): void {
    navigate(SETTINGS_SECTIONS.model.address);
}

function openCompactSettings(): void {
    navigate(SETTINGS_SECTIONS.compact.address);
}

function AssistantBody(): React.JSX.Element {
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

/** pin：悬浮 ⇄ 上次钉住形态（抽屉/停靠，记住上次选的那个） */
function PinToggle({ pin, lastDock }: { pin: AssistantPin; lastDock: DockedPin }): React.JSX.Element {
    const pinned = pin !== 'float';
    const title = pinned ? '取消钉住（回到悬浮）' : `钉住（回上次：${DOCK_LABEL[lastDock]}）`;
    return (
        <Button
            variant="ghost"
            size="icon-xs"
            data-agent-id="page-assistant.pin.toggle"
            aria-pressed={pinned}
            className="text-muted-foreground"
            title={title}
            aria-label={title}
            onClick={() => {
                setAssistantPin(pinned ? 'float' : lastDock);
            }}
        >
            {pinned ? <Pin className="size-3.5" aria-hidden /> : <PinOff className="size-3.5" aria-hidden />}
        </Button>
    );
}

/** 钉住态的第二个按钮：抽屉 ⇄ 停靠（记住上次选的那个，pin 回切时用它） */
function DockSwitch({ pin }: { pin: DockedPin }): React.JSX.Element {
    const next: DockedPin = pin === 'dock' ? 'drawer' : 'dock';
    const title = `切到${DOCK_LABEL[next]}态`;
    return (
        <Button
            variant="ghost"
            size="icon-xs"
            data-agent-id="page-assistant.pin.swap"
            className="text-muted-foreground"
            title={title}
            aria-label={title}
            onClick={() => {
                setAssistantPin(next);
            }}
        >
            {next === 'drawer' ? <PanelRight className="size-3.5" aria-hidden /> : <Columns2 className="size-3.5" aria-hidden />}
        </Button>
    );
}

/**
 * dock：挤占屏幕的侧边栏位置（占据布局，不是浮层；底色同侧栏，与主面板拉开层次）。
 *
 * 停靠态一直可见、没有「展开」动作 —— 恢复清单里点「页面助手」时用一圈短暂高亮当可见反馈
 * （否则点了什么都不发生，用户会以为没生效）。
 */
function DockAssistant({
    pin,
    lastDock,
    openSignal,
}: {
    pin: DockedPin;
    lastDock: DockedPin;
    openSignal?: number | undefined;
}): React.JSX.Element {
    const width = useAssistantWidth();
    const [flash, setFlash] = useState(false);
    const seenOpenSignal = useRef(openSignal);
    useEffect(() => {
        if (openSignal === undefined || openSignal === seenOpenSignal.current) return;
        seenOpenSignal.current = openSignal;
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
            {...(flash ? { 'data-open-flash': 'true' } : {})}
            className={cn(
                'relative z-60 flex h-full shrink-0 flex-col overflow-hidden border-l border-sidebar-border bg-sidebar text-sidebar-foreground text-sm',
                flash && 'ring-2 ring-ring ring-inset',
            )}
            style={{ width }}
        >
            <div className="flex shrink-0 items-center gap-2 border-b border-border bg-muted/40 px-3 py-2">
                <div className="min-w-0">
                    <div className="font-medium">页面助手</div>
                    <div className="truncate text-xs text-muted-foreground">读当前页面 · 指路高亮 · 按稳定目标点 / 填 / 滚</div>
                </div>
                <div className="ml-auto flex shrink-0 items-center gap-1" data-no-drag>
                    <PageEvalSwitch />
                    <PinToggle pin={pin} lastDock={lastDock} />
                    <DockSwitch pin={pin} />
                </div>
            </div>
            {/* `floating-assistant`：与浮窗同一套高度链（flex 栏 + min-h-0），否则消息区不滚、被 overflow-hidden 裁死 */}
            <div className="floating-assistant min-h-0 flex-1 overflow-hidden">
                <AssistantBody />
            </div>
            <AssistantWidthGrip />
        </aside>
    );
}

export function PageAssistant(): React.JSX.Element {
    const pin = useAssistantPin();
    const lastDock = useAssistantLastDock();
    const openSignal = useAssistantOpenSignal();
    if (pin === 'dock') return <DockAssistant pin={pin} lastDock={lastDock} openSignal={openSignal} />;
    // 全局助手 float 态默认收成头像球（批 23 u54）；drawer 态靠自己的 hover 展开，保持展开
    // headerExtra：float 只给 pin（第二颗是 FloatingAssistant 自己的收起）；drawer 给 pin + 抽屉⇄停靠
    // 都带 page.eval 的「脚本」菜单项（批 6）
    const headerExtra =
        pin === 'drawer' ? (
            <>
                <PageEvalSwitch />
                <PinToggle pin={pin} lastDock={lastDock} />
                <DockSwitch pin={pin} />
            </>
        ) : (
            <>
                <PageEvalSwitch />
                <PinToggle pin={pin} lastDock={lastDock} />
            </>
        );
    return (
        <FloatingAssistant
            title="页面助手"
            subtitle="读当前页面 · 指路高亮 · 按稳定目标点 / 填 / 滚"
            storageKey="diy2:page-assistant.pos"
            pin={pin}
            headerExtra={headerExtra}
            collapsedAux={<EvalAvatarAux />}
            defaultOpen={pin !== 'float'}
            openSignal={openSignal}
        >
            <AssistantBody />
        </FloatingAssistant>
    );
}
