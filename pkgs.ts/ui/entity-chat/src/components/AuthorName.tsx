// AuthorName —— 发言人的显示名（2026-11-29）。
//
// 背景：任务/项目**自带的那个主 bot**才是发言主体（用户：「甚至可以认为任务 == bot」）。
// 所以跨房间发言时要显示成「它所属的任务 / 项目名」，而不是出生模板名 ——
// 否则一个房间里会出现好几个「任务助手」，谁也分不清谁是谁。
//
// 分工：图标由 `BotAvatar` 按 `homeRoomId` 决定（folder / list / bot），这里只管名字。
// 拿不到归属（老数据 / 全局助手 / 人类）就退回作者自己的名字，不伪造。

import type { Author } from '@diy-agent/chat-core';

import { useStore } from '../store';

export function AuthorName({ author }: { author: Author }) {
    const shell = useStore();
    // 不走 `roomOf()`：React Compiler 会按参数缓存外部函数调用，房名变了而 id 没变时会拿到旧值
    const home = shell.bots[author.id]?.homeRoomId;
    const room = home === undefined ? undefined : shell.rooms.find((entry) => entry.id === home);
    const data = room?.data as { title?: string; name?: string } | undefined;
    const label = data?.title ?? data?.name ?? author.name;

    return (
        <span className="font-medium" style={{ color: author.color }} title={author.name}>
            {label}
        </span>
    );
}
