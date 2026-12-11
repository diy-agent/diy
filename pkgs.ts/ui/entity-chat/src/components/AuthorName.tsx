// AuthorName —— 发言人的显示名（2026-11-29）。
//
// 背景：任务/项目**自带的那个主 bot**才是发言主体（用户：「甚至可以认为任务 == bot」）。
// 所以跨房间发言时要显示成「它所属的任务 / 项目名」，而不是出生模板名 ——
// 否则一个房间里会出现好几个「任务助手」，谁也分不清谁是谁。
//
// 分工：图标由 `BotAvatar` 按 `homeRoomId` 决定（folder / list / bot），这里只管名字。
// 拿不到归属（老数据 / 全局助手 / 人类）就退回作者自己的名字，不伪造。

import { botDisplayName, type Author } from '@diy-agent/chat-core';

import { useStore } from '../store';

export function AuthorName({ author, roomId }: { author: Author; roomId?: string }) {
    const shell = useStore();
    // 名字随身份表走（2026-12-02 用户：「bot 本身不应该有 name，name 属于依附的对象」）：
    // 身份表里实例的名字已经从任务 / 项目 / 工作流+步骤派生，改名后**下一帧就变** ——
    // 不再读消息作者快照（那是写入那一刻的旧名），也不再拿归属房间名兜底（会盖掉步骤名）。
    // 房间内统一叫 `bot`（见 chat-core 的 `botDisplayName`）；跨房间引用才用实体名
    const label = botDisplayName(shell.bots, author.id, roomId, author.name);

    return (
        <span className="font-medium" style={{ color: author.color }} title={author.name}>
            {label}
        </span>
    );
}
