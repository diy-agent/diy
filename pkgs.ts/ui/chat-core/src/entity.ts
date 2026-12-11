// entity.ts —— 容器参与者的纯函数（委托给 protocol，前端不另写一份规则）。
//
// 词表：Room 是容器（项目/任务/股票…都行）；Bot 是身份；RoomMember 是它在这个房间里的绑定；
// BotSession 是 bot 在某个 room 里的那条原生对话（后端概念，前端不需要）。

import { answeringMemberOf, botIdsOf, botsOf as botsInRoom } from '@diy-agent/protocol';
import type { Bot, RoomLike, RoomView } from './types';

/** 默认应答的 bot：没有 @ 时只有它说话（= 房间里唯一的那个 bot） */
export function answeringBotOf(room: RoomLike, bots: Record<string, Bot>): Bot | undefined {
    const member = answeringMemberOf(room);
    return member === undefined ? undefined : bots[member.botId];
}

export function botsOf(room: RoomLike, bots: Record<string, Bot>): Bot[] {
    return botsInRoom(room, bots);
}

export function memberIdsOf(room: RoomLike): string[] {
    return botIdsOf(room);
}

/**
 * 容器的目录：自己的 `dir` 优先，其次所属项目的 `dir`。
 *
 * 2026-12-11（u248）：域字段已经摊在行上，不再从 `room.data` 里挖 —— 行本身就是域的投影。
 */
export function dirOf(room: RoomView, rooms: RoomView[]): string {
    const own = room.dir;
    if (typeof own === 'string' && own !== '') return own;
    const parent = typeof room.projectId === 'string' ? rooms.find((entry) => entry.id === room.projectId) : undefined;
    const parentDir = parent?.dir;
    return typeof parentDir === 'string' && parentDir !== '' ? parentDir : '—';
}
