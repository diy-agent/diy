// PageAssistant.tsx —— 主 app 的全局悬浮页面助手（批 12 / u24）。
//
// 任一页（房间 / 设置 / 所有房间…）右侧都能看到的悬浮助手：
//   · 对话落在内置「页面助手」会话（server 启动时建好；落库有历史，不进会话侧栏）；
//   · 发消息带当前页面地址（模型知道「这个页面」是哪一页）；页面内容由 read_page 现读；
//   · 页面工具（read_page / guide_page / act_page）只注入这个会话。

import { Diy2ChatView } from '@diy-agent/entity-chat';

import { FloatingAssistant } from './FloatingAssistant';

/** 内置页面助手会话 id（与 apps/diy2/server/app.ts 的 PAGE_ASSISTANT_CHAT_ID 一致） */
export const PAGE_ASSISTANT_CHAT_ID = 'page-assistant';

export function PageAssistant(): React.JSX.Element {
    return (
        <FloatingAssistant
            title="页面助手"
            subtitle="读当前页面 · 指路高亮 · 按编号点 / 填 / 滚"
            storageKey="diy2:page-assistant.pos"
        >
            <Diy2ChatView
                chatId={PAGE_ASSISTANT_CHAT_ID}
                placeholder="问页面助手…（想在这个页面做什么）"
                emptyPrompt="问页面助手：它能读当前页面、指路高亮、按编号帮你点。"
                transformSend={(text) => `当前页面：${window.location.href}\n\n${text}`}
            />
        </FloatingAssistant>
    );
}
