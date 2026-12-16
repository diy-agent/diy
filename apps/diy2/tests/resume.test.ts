// 续跑总闸的单测：几件事必须钉住 ——
//   ① `off` 时**一次都不点火**（否则生产库副本里的未投递消息还是会被跑一遍）；
//   ② `off` 时给得出那句「为什么不续跑、怎么开」，且 `auto` 时不打（一个进程只说一次，
//      由入口调 `resumeNotice`；迁移页 onDone 那条路不该重复说）；
//   ③ 迁移态还没 app 时传 undefined 不炸（入口那两处就是这个形状）。

import { describe, expect, it, vi } from 'vitest';

import type { Diy2Config } from '../server/config';
import { recoverAll, recoverTargets, resumeIfEnabled, resumeNotice } from '../server/resume';

const configOf = (resume: 'auto' | 'off'): Diy2Config => ({ resume }) as Diy2Config;

describe('resumeIfEnabled', () => {
    it('off：不调用续跑', () => {
        const resume = vi.fn(async () => {});
        resumeIfEnabled(configOf('off'), resume);
        expect(resume).not.toHaveBeenCalled();
    });

    it('auto：点火一次', () => {
        const resume = vi.fn(async () => {});
        resumeIfEnabled(configOf('auto'), resume);
        expect(resume).toHaveBeenCalledTimes(1);
    });

    it('auto 但没有 app（迁移态）不炸', () => {
        expect(() => resumeIfEnabled(configOf('auto'), undefined)).not.toThrow();
    });
});

describe('resumeNotice', () => {
    it('off：给一句可执行的提示（带 --resume auto）', () => {
        expect(resumeNotice(configOf('off'))).toMatch(/--resume auto/);
    });

    it('auto：没什么好说的', () => {
        expect(resumeNotice(configOf('auto'))).toBeNull();
    });
});

describe('recoverTargets：只认领库里有未完结投递的房间（#119）', () => {
    it('没活的房间不去取 actor（懒建收益照旧）；有活的取到的都被列上', () => {
        const asked: string[] = [];
        const entries = recoverTargets({ pendingByChat: () => ({ 'chat-a': 2, 'chat-b': 1 }) }, (chatId) => {
            asked.push(chatId);
            return { recover: async () => {} };
        });
        expect(asked.sort()).toEqual(['chat-a', 'chat-b']);
        expect(entries.map(([id]) => id).sort()).toEqual(['chat-a', 'chat-b']);
    });

    it('actor 取不到（房间已删）的跳过，不炸也不占名单', () => {
        const entries = recoverTargets({ pendingByChat: () => ({ gone: 1, alive: 1 }) }, (chatId) =>
            chatId === 'alive' ? { recover: async () => {} } : undefined,
        );
        expect(entries.map(([id]) => id)).toEqual(['alive']);
    });

    it('认领到的房间真会跑 recover（接上 recoverAll 那条道）', async () => {
        const ran: string[] = [];
        await recoverAll(
            recoverTargets({ pendingByChat: () => ({ 'chat-a': 1 }) }, (chatId) => ({
                recover: async () => {
                    ran.push(chatId);
                },
            })),
            () => undefined,
        );
        expect(ran).toEqual(['chat-a']);
    });
});

describe('recoverAll：一个房间卡住不堵后面的', () => {
    const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

    it('慢房间还没跑完，快房间已经跑完了（并发，不是排队）', async () => {
        // 实测由来：fl-01a2457a-chat 重投时卡住，fl-01a246dc-chat 的 working 投递
        // 从头到尾没被碰过 —— 串行 for-await 让队列被前面堵死。
        const order: string[] = [];
        const chats = new Map<string, { recover: () => Promise<void> }>([
            [
                'slow',
                {
                    recover: async () => {
                        order.push('slow-start');
                        await sleep(120);
                        order.push('slow-done');
                    },
                },
            ],
            [
                'fast',
                {
                    recover: async () => {
                        order.push('fast-start');
                        await sleep(5);
                        order.push('fast-done');
                    },
                },
            ],
        ]);

        await recoverAll(chats, () => undefined);

        // 关键断言：fast 在 slow 结束**之前**就开始了
        expect(order.indexOf('fast-start')).toBeLessThan(order.indexOf('slow-done'));
        expect(order).toContain('slow-done');
        expect(order).toContain('fast-done');
    });

    it('一个房间抛错，其余照跑，且错误被报到 onError', async () => {
        const done: string[] = [];
        const failures: string[] = [];
        const chats: [string, { recover: () => Promise<void> }][] = [
            [
                'boom',
                {
                    recover: async () => {
                        throw new Error('炸了');
                    },
                },
            ],
            [
                'ok-1',
                {
                    recover: async () => {
                        done.push('ok-1');
                    },
                },
            ],
            [
                'ok-2',
                {
                    recover: async () => {
                        done.push('ok-2');
                    },
                },
            ],
        ];

        await expect(
            recoverAll(chats, (chatId) => {
                failures.push(chatId);
            }),
        ).resolves.toBeUndefined();

        expect(done.sort()).toEqual(['ok-1', 'ok-2']);
        expect(failures).toEqual(['boom']);
    });

    it('空名单不炸（新实例一个房间都没有时）', async () => {
        await expect(recoverAll(new Map(), () => undefined)).resolves.toBeUndefined();
    });

    it('全部跑完才 resolve（recoverActive 要等它们都排上）', async () => {
        let finished = 0;
        const chats = new Map<string, { recover: () => Promise<void> }>([
            [
                'a',
                {
                    recover: async () => {
                        await sleep(20);
                        finished += 1;
                    },
                },
            ],
            [
                'b',
                {
                    recover: async () => {
                        await sleep(10);
                        finished += 1;
                    },
                },
            ],
        ]);

        await recoverAll(chats, () => undefined);
        expect(finished).toBe(2);
    });
});
