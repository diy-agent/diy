// ConversationAreaBar.tsx —— 对话区标题栏右端的宿主扩展：表面切换 + 区域菜单项。
//
// 用户 2026-11-24 的原话：「Astryx、shadcn 这俩 tab 上移为 view 级别，再缩小一行空白行」。
// 也就是说它们该长在**区域标题栏**（`wb-area-bar` 那张「对话」条）上，而不是对话内容顶上
// 再占一行。
//
// 2026-12-09 用户：「聊天 view 有两个 `⋯` 扩展菜单，合并成一个」——
// 原来是 `RoomMenu` 自己画一颗 `⋯`，紧挨着区域头那颗「呈现形态」的 `⋯`。
// 现在房间操作**作为区域菜单里的第二组**出现（`AreaDef.menuItems`），
// 与「标签页 / 折叠 / 格子」之间用分隔线隔开；这里只留表面切换。
//
// 分工：`SurfaceTabs` / `roomMenuItems` 是 entity-chat 导出的无状态件（选中状态在它的
// `surface.ts` 模块 store 里；房间能力由这里从 `RoomDialogsProvider` 取）。

import { roomMenuItems, SurfaceTabs, useRoomDialogsContext, useSelectedRoom } from '@diy-agent/entity-chat';
import { DropdownMenuItem } from '@diy-agent/ui-shadcn';

export function ConversationAreaBar() {
    const room = useSelectedRoom();
    if (room === undefined) return null;
    return <SurfaceTabs />;
}

/** 区域菜单里的「房间操作」那一组（渲染在形态组之后、分隔线之下） */
export function ConversationMenuItems() {
    const room = useSelectedRoom();
    const dialogs = useRoomDialogsContext();
    if (room === undefined) return null;
    return (
        <>
            {roomMenuItems(room, { onOpenSettings: dialogs.openSettings }).map((item) => (
                <DropdownMenuItem key={item.key} onClick={() => item.onClick()}>
                    {item.icon}
                    {item.label}
                </DropdownMenuItem>
            ))}
        </>
    );
}
