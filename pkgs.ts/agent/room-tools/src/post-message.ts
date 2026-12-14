// tools/post-message.ts —— 往**另一个 bot** 发一条消息（以本 bot 的身份）。
//
// 为什么需要它：跨 bot 发消息一直是缺的 —— `chat.chat` 把作者写死成 human，
// 于是「A 任务告诉 B 任务一件事」在数据里会被记成「用户本人说的」，而 agent 根本没有入口。
// 而 `say()` 内部本来就支持任意作者（系统通知、结论转投都在用），缺的只是出口。
//
// 措辞（2026-12-14 用户口径）：一个 bot 一段会话，**没有「房间」这个容器** ——
// 「发给谁」就是「发给哪个 bot」，所以工具叫 `post_message`、参数叫 `to`，
// 门面里的字段也叫 `fromBotId` / `toBotId`（不再是 `fromRoomId` / `toRoomId`）。
//
// 权限边界由宿主把关（`BotsHost`）：目标 bot 不存在 / 已删 / 不接受外来消息 —— 都要**说清楚**，
// 别用 undefined 静默吞掉（那会变成「发了但没人收到」）。

import { tool } from 'ai';
import { z } from 'zod';

/** 一个可投的目标 bot（工具描述里要列出来，模型才知道能发给谁） */
export interface BotBrief {
    id: string;
    name: string;
}

/** 宿主侧的门面：列 bot + 把一条消息投进指定 bot 的会话 */
export interface BotsHost {
    /** 现在可投的 bot（`excludeBotId` = 自己，不列免得发给自己） */
    list(excludeBotId?: string): readonly BotBrief[];
    /**
     * 以 `fromBotId` 的身份往 `toBotId` 投一条。
     * 失败要给人话（bot 不在 / 已删 / 不接受外来消息），不要返回 undefined。
     */
    post(input: {
        fromBotId: string;
        toBotId: string;
        text: string;
    }): Promise<{ ok: true; itemId: string } | { ok: false; error: string }>;
}

/**
 * 一轮最多发几条。
 *
 * 为什么要有上限：跨 bot 消息会**叫醒**那边的 bot（跑一整轮），而那边的回复又可能再发回来 ——
 * 两个 agent 互相 @ 能把机器烧穿（这也是 diy1 时代踩过的）。3 条足够说清一件事。
 */
const MAX_POSTS_PER_TURN = 3;

/** 工具看到的门面（会话已把「我是谁」绑好了：工具不需要、也不该知道自己的 botId） */
export interface BotPoster {
    list(): readonly BotBrief[];
    post(input: { toBotId: string; text: string }): Promise<{ ok: true; itemId: string } | { ok: false; error: string }>;
}

export function postMessageTool(host: BotPoster) {
    let posted = 0;
    return tool({
        description:
            '往**另一个 bot** 发一条消息（以你自己的身份，不是用户）。' +
            '用途：把结论 / 请求告诉另一个任务或会议 —— 对方会像收到人话一样读到它。' +
            `一轮最多 ${String(MAX_POSTS_PER_TURN)} 条；能当面说清的事不要发消息。` +
            '返回 ok 只表示**已送达对方**，不代表对方同意或处理成功 —— ' +
            '对方怎么回应你看不到，**别因为没看到回复就重发**。',
        inputSchema: z.object({
            to: z
                .string()
                .min(1)
                .describe('目标 bot：id（task-xxx / proj:xxx）或名字（先用 conversation 里的列表看一眼）'),
            text: z.string().min(1).describe('要对那边说的话（一两句，说明你这边在做什么、需要什么）'),
        }),
        execute: async ({ to, text }) => {
            if (posted >= MAX_POSTS_PER_TURN) {
                return { ok: false as const, error: `一轮最多发 ${String(MAX_POSTS_PER_TURN)} 条，已经用完了` };
            }
            const targets = host.list();
            const hit = targets.find((candidate) => candidate.id === to) ?? targets.find((candidate) => candidate.name === to);
            if (hit === undefined) {
                const names = targets.map((candidate) => `${candidate.name}(${candidate.id})`).join('、');
                return { ok: false as const, error: `找不到「${to}」这个 bot。可投的：${names}` };
            }
            posted += 1;
            return host.post({ toBotId: hit.id, text });
        },
    });
}
