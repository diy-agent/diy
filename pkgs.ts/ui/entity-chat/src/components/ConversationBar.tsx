// ConversationBar.tsx —— 对话区的房间能力（菜单 / 操作）。
//
// 曾经还画过「表面切换」tab（Astryx / shadcn）—— 2026-12-21 只剩 shadcn 一面，
// 注册表与 tab 一并删了（`surface.ts` / `surfaces/registry.tsx` 已删）。
// 无状态、无副作用：房间能力由调用方给（整页形态来自 `useChatDialogs()`，工作台来自 `DialogsProvider`）。

import { CheckCircle2, Plus, Settings } from 'lucide-react';
import * as React from 'react';

import { taskStatusOf, type Chat } from '../model';
import { actions } from '../store';
import { MenuButton, type MenuItem } from './Menu';

/**
 * 房间级能力：加成员 / 房间设置 / 关闭任务。
 *
 * 原来这些还有一颗「任务面板」按钮 —— 它只在「本层自己画右侧面板」时才有意义，
 * 而工作台把面板放进 dock 的右区（有它自己的开关），所以那颗留在 `App` 里，不下沉到这。
 */
/**
 * 房间级菜单项（**只有数据**，不含触发器）。
 *
 * 2026-12-09 用户：「聊天 view 有两个 `⋯`，合并成一个」。工作台把这一组项交给
 * 区域标题栏那颗 `⋯`（`AreaDef.menuItems`），自己就不再画第二颗；整页形态仍由
 * `ChatMenu` 用一个 `⋯` 装上 —— 两处读的是**同一个函数**，不会各写一份。
 */
export function chatMenuItems(
    chat: Chat,
    opts: { onAddMember?: (() => void) | undefined; onOpenSettings: () => void },
): MenuItem[] {
    const openTask = chat.type !== 'project' && taskStatusOf(chat) === 'open';
    // 子任务的关闭入口照给（2026-12-26）：服务端按「已完成」判（无未结需求 + 批已收 + 委派已收口）
    // —— 放行就关掉收进历史，未完成则拒并说清差什么（错误由 `setChatStatus` 兜到页面 error）。
    // 重开仍归父任务 / 委派口径，不在本菜单（没关闭的才看得到本菜单）。
    const closeable = openTask;
    return [
        ...(opts.onAddMember === undefined
            ? []
            : [{ key: 'member', label: '加成员', icon: <Plus className="size-3.5" />, onClick: opts.onAddMember }]),
        {
            key: 'settings',
            label: '房间设置',
            icon: <Settings className="size-3.5" />,
            onClick: opts.onOpenSettings,
        },
        ...(closeable
            ? [
                  {
                      key: 'close',
                      label: '关闭任务',
                      icon: <CheckCircle2 className="size-3.5" />,
                      onClick: () => void actions.setChatStatus(chat.id, 'closed'),
                  },
              ]
            : []),
    ];
}

export function ChatMenu({
    chat,
    onAddMember,
    onOpenSettings,
}: {
    chat: Chat;
    /** BotRole 下成员从角色派生，没有「加成员」动作 —— 不传就不画那一项 */
    onAddMember?: (() => void) | undefined;
    onOpenSettings: () => void;
}) {
    return (
        <MenuButton
            title="房间操作"
            items={chatMenuItems(chat, {
                ...(onAddMember === undefined ? {} : { onAddMember }),
                onOpenSettings,
            })}
        />
    );
}
