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

import { ComposerBar, Diy2ChatView, navigate, type Chat } from '@diy-agent/entity-chat';

import { FloatingAssistant } from './FloatingAssistant';
import { SETTINGS_SECTIONS } from './settings';

/** 内置页面助手会话 id（与 apps/diy2/server/app.ts 的 PAGE_ASSISTANT_CHAT_ID 一致） */
export const PAGE_ASSISTANT_CHAT_ID = 'page-assistant';

/** 页面助手不进 chat.list（不进侧栏）：给底栏 chips 的最小 Chat 骨架（它们只读 id / type / botId） */
const PAGE_ASSISTANT_CHAT: Chat = { id: PAGE_ASSISTANT_CHAT_ID, type: 'assistant', botId: '' };

function openModelSettings(): void {
    navigate(SETTINGS_SECTIONS.model.address);
}

function openCompactSettings(): void {
    navigate(SETTINGS_SECTIONS.compact.address);
}

export function PageAssistant(): React.JSX.Element {
    return (
        <FloatingAssistant
            title="页面助手"
            subtitle="读当前页面 · 指路高亮 · 按稳定目标点 / 填 / 滚"
            storageKey="diy2:page-assistant.pos"
        >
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
        </FloatingAssistant>
    );
}
