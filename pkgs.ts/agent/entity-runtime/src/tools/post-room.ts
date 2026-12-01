// tools/post-room.ts —— 往**别的房间**发一条消息（以本 bot 的身份）。
//
// 为什么需要它：跨 bot / 跨房间发消息一直是缺的 —— `chat.chat` 把作者写死成 human，
// 于是「A 任务告诉 B 任务一件事」在数据里会被记成「用户本人说的」，而 agent 根本没有入口。
// 而 `room.say()` 内部本来就支持任意作者（系统通知、结论转投都在用），缺的只是出口。
//
// 权限边界由宿主把关（`RoomsHost`）：房间不存在 / 已删 / 不接受外来消息 —— 都要**说清楚**，
// 别用 undefined 静默吞掉（那会变成「发了但没人收到」）。

import { tool } from 'ai';
import { z } from 'zod';

/** 一个可投的目标房间（工具描述里要列出来，模型才知道能发给谁） */
export interface RoomBrief {
    id: string;
    name: string;
}

/** 宿主侧的门面：列房间 + 把一条消息投进指定房间 */
export interface RoomsHost {
    /** 现在可投的房间（`excludeRoomId` = 当前房间，不列免得自己发给自己） */
    list(excludeRoomId?: string): readonly RoomBrief[];
    /**
     * 以 `fromBotId` 的身份往 `toRoomId` 投一条。
     * 失败要给人话（房间不在 / 已删 / 不接受外来消息），不要返回 undefined。
     */
    post(input: {
        fromRoomId: string;
        fromBotId: string;
        toRoomId: string;
        text: string;
    }): Promise<{ ok: true; itemId: string } | { ok: false; error: string }>;
}

/**
 * 一轮最多发几条。
 *
 * 为什么要有上限：跨房间消息会**叫醒**那边的成员（跑一整轮），而那边的回复又可能再发回来 ——
 * 两个 agent 互相 @ 能把机器烧穿（这也是 diy1 时代踩过的）。3 条足够说清一件事。
 */
const MAX_POSTS_PER_TURN = 3;

/** 工具看到的门面（房间已把「我是谁」绑好了：工具不需要、也不该知道自己的 botId） */
export interface RoomPoster {
    list(): readonly RoomBrief[];
    post(input: { toRoomId: string; text: string }): Promise<{ ok: true; itemId: string } | { ok: false; error: string }>;
}

export function postRoomTool(host: RoomPoster) {
    let posted = 0;
    return tool({
        description:
            '往**另一个房间**发一条消息（以你自己的身份，不是用户）。' +
            '用途：把结论 / 请求告诉另一个任务或会议 —— 对方成员会像收到人话一样读到它。' +
            `一轮最多 ${String(MAX_POSTS_PER_TURN)} 条；能当面说清的事不要发消息。` +
            '返回 ok 只表示**已送达对方房间**，不代表对方同意或处理成功 —— ' +
            '对方在自己房间里怎么回应你看不到，**别因为没看到回复就重发**。',
        inputSchema: z.object({
            room: z
                .string()
                .min(1)
                .describe('目标房间：id（task-xxx / proj:xxx）或房间名（先用 conversation 里的房间列表看一眼）'),
            text: z.string().min(1).describe('要对那边说的话（一两句，说明你这边在做什么、需要什么）'),
        }),
        execute: async ({ room, text }) => {
            if (posted >= MAX_POSTS_PER_TURN) {
                return { ok: false as const, error: `一轮最多发 ${String(MAX_POSTS_PER_TURN)} 条，已经用完了` };
            }
            const targets = host.list();
            const hit =
                targets.find((candidate) => candidate.id === room) ??
                targets.find((candidate) => candidate.name === room);
            if (hit === undefined) {
                const names = targets.map((candidate) => `${candidate.name}(${candidate.id})`).join('、');
                return { ok: false as const, error: `找不到房间「${room}」。可投的：${names}` };
            }
            posted += 1;
            return host.post({ toRoomId: hit.id, text });
        },
    });
}
