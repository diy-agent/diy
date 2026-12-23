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
// pin 形态（lab 试探）：float（悬浮窗，可拖可调）/ drawer（右侧抽屉，满高盖住内容）/
// dock（挤占屏幕的侧边栏位置：flex 兄弟，主区让宽，见 WorkbenchApp 的 flex 行）。

import { ComposerBar, Diy2ChatView, navigate, type Chat } from '@diy-agent/entity-chat';
import { Button } from '@diy-agent/ui-shadcn';

import { AssistantWidthGrip } from './AssistantWidthGrip';
import { setAssistantPin, useAssistantPin, useAssistantWidth, type AssistantPin } from './assistantPin';
import { FloatingAssistant } from './FloatingAssistant';
import { SETTINGS_SECTIONS } from './settings';

/** 内置页面助手会话 id（与 apps/diy2/server/app.ts 的 PAGE_ASSISTANT_CHAT_ID 一致） */
export const PAGE_ASSISTANT_CHAT_ID = 'page-assistant';

/** 页面助手不进 chat.list（不进侧栏）：给底栏 chips 的最小 Chat 骨架（它们只读 id / type / botId） */
const PAGE_ASSISTANT_CHAT: Chat = { id: PAGE_ASSISTANT_CHAT_ID, type: 'assistant', botId: '' };

const PIN_OPTIONS: ReadonlyArray<readonly [AssistantPin, string]> = [
    ['float', '悬浮'],
    ['drawer', '抽屉'],
    ['dock', '停靠'],
];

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

function PinSwitch({ pin }: { pin: AssistantPin }): React.JSX.Element {
    return (
        <div className="flex shrink-0 items-center gap-0.5" data-no-drag>
            {PIN_OPTIONS.map(([value, label]) => (
                <Button
                    key={value}
                    variant="ghost"
                    size="xs"
                    aria-pressed={pin === value}
                    data-agent-id={`page-assistant.pin.${value}`}
                    className={`h-6 gap-1 px-1.5 text-xs ${
                        pin === value ? 'bg-primary/20 font-medium text-foreground ring-1 ring-primary/40' : 'text-muted-foreground'
                    }`}
                    title={`页面助手形态：${label}`}
                    onClick={() => {
                        setAssistantPin(value);
                    }}
                >
                    {label}
                </Button>
            ))}
        </div>
    );
}

/** dock：挤占屏幕的侧边栏位置（占据布局，不是浮层；底色同侧栏，与主面板拉开层次） */
function DockAssistant({ pin }: { pin: AssistantPin }): React.JSX.Element {
    const width = useAssistantWidth();
    return (
        <aside
            data-page-assistant-root
            className="relative z-60 flex h-full shrink-0 flex-col overflow-hidden border-l border-sidebar-border bg-sidebar text-sidebar-foreground text-sm"
            style={{ width }}
        >
            <div className="flex shrink-0 items-center gap-2 border-b border-border bg-muted/40 px-3 py-2">
                <div className="min-w-0">
                    <div className="font-medium">页面助手</div>
                    <div className="truncate text-xs text-muted-foreground">读当前页面 · 指路高亮 · 按稳定目标点 / 填 / 滚</div>
                </div>
                <div className="ml-auto">
                    <PinSwitch pin={pin} />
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
    if (pin === 'dock') return <DockAssistant pin={pin} />;
    // 全局助手 float 态默认收成头像球（批 23 u54）；drawer 态靠自己的 hover 展开，保持展开
    return (
        <FloatingAssistant
            title="页面助手"
            subtitle="读当前页面 · 指路高亮 · 按稳定目标点 / 填 / 滚"
            storageKey="diy2:page-assistant.pos"
            pin={pin}
            headerExtra={<PinSwitch pin={pin} />}
            defaultOpen={pin !== 'float'}
        >
            <AssistantBody />
        </FloatingAssistant>
    );
}
