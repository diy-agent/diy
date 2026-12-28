// ConversationAreaBar.tsx —— 对话区标题栏右端的宿主扩展：区域菜单项（房间操作）。
//
// 2026-12-09 用户：「聊天 view 有两个 `⋯` 扩展菜单，合并成一个」——
// 原来是 `ChatMenu` 自己画一颗 `⋯`，紧挨着区域头那颗「呈现形态」的 `⋯`。
// 现在房间操作**作为区域菜单里的第二组**出现（`AreaDef.menuItems`），
// 与「标签页 / 折叠 / 格子」之间用分隔线隔开。
//
// 曾经这里还画过「表面切换」tab（2026-11-24 上移）；2026-12-21 只剩 shadcn 一面，
// 注册表与 tab 一并删了。
//
// 分工：`chatMenuItems` 是 entity-chat 导出的无状态件；房间能力由这里从 `DialogsProvider` 取。

import { chatMenuItems, useChatDialogsContext, useSelectedChat } from '@diy-agent/entity-chat';
import { DropdownMenuItem } from '@diy-agent/ui-shadcn';

/** 区域菜单里的「房间操作」那一组（渲染在形态组之后、分隔线之下） */
export function ConversationMenuItems() {
    const chat = useSelectedChat();
    const dialogs = useChatDialogsContext();
    // worker / subbot 会话是只读投影（没有房间级操作：改名 / 关闭任务之类不适用）
    if (chat === undefined || chat.type === 'worker') return null;
    return (
        <>
            {chatMenuItems(chat, { onOpenSettings: dialogs.openSettings }).map((item) => (
                <DropdownMenuItem key={item.key} onClick={() => item.onClick()}>
                    {item.icon}
                    {item.label}
                </DropdownMenuItem>
            ))}
        </>
    );
}
