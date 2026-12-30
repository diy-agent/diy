// tests/in-flight.test.ts —— 同名请求的并发去重（singleFlight）：钉三条语义。
//
// 为什么要它（Work #288）：房间 actor 懒建（botOf）期间 `bots` 里还没有这一项 ——
// 多标签页同时发 chat.history / chat.sessions 会各起一份 BotRuntime.create（含全房
// chat_entries / maxOrderTurnOf 扫描 / 会话快照加载），几份重活同时压进单线程
// store-worker，把所有点查（turnLookup / lastItemAtByChat 等）都堵成几百毫秒。
//
// 语义（缺一不可）：
//   · 在飞期间同一 key 的并发调用复用同一个 Promise（run 只跑一次）；
//   · 落定后再调照常重新跑（**不缓存结果** —— 不引入任何陈旧窗口）；
//   · 失败不粘住：等待者都收到同一个 reject，下一次调用重新跑。

import { describe, expect, it } from 'vitest';

import { singleFlight } from '../server/in-flight';

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));

describe('singleFlight', () => {
    it('并发调用复用同一个 Promise：run 只跑一次', async () => {
        let calls = 0;
        const once = singleFlight(
            (key: string) => key,
            async (key: string) => {
                calls += 1;
                await tick();
                return key;
            },
        );
        const [a, b, c] = await Promise.all([once('room-1'), once('room-1'), once('room-1')]);
        expect([a, b, c]).toEqual(['room-1', 'room-1', 'room-1']);
        expect(calls).toBe(1);
    });

    it('不同 key 各自跑（互不相干）', async () => {
        const keys: string[] = [];
        const once = singleFlight(
            (key: string) => key,
            async (key: string) => {
                keys.push(key);
                await tick();
                return key;
            },
        );
        await Promise.all([once('a'), once('b')]);
        expect(keys.sort()).toEqual(['a', 'b']);
    });

    it('落定后不缓存：下一次调用重新跑', async () => {
        let calls = 0;
        const once = singleFlight(
            (key: string) => key,
            async () => {
                calls += 1;
                await tick();
                return calls;
            },
        );
        expect(await once('k')).toBe(1);
        expect(await once('k')).toBe(2);
        expect(calls).toBe(2);
    });

    it('失败不粘住：等待者都 reject，下一次调用重新跑', async () => {
        let calls = 0;
        const once = singleFlight(
            (key: string) => key,
            async () => {
                calls += 1;
                await tick();
                if (calls === 1) throw new Error('首次失败');
                return 'ok';
            },
        );
        const settled = await Promise.allSettled([once('k'), once('k')]);
        expect(settled.map((item) => item.status)).toEqual(['rejected', 'rejected']);
        expect(await once('k')).toBe('ok');
        expect(calls).toBe(2);
    });
});
