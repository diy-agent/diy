// activity-feed.test.ts —— 全局活动流串行推送器（u174）的回归测试。
//
// 判据：
//   · 广播乱序：旧快照后到不得覆盖新状态（两次并发请求不并行算，算完再补一轮最新）；
//   · 新订阅竞态：attach 先登记 sink，窗口期内的广播不漏、旧快照不会把新状态盖回去；
//   · 去重：同一帧不重复推给同一个 sink，但新 sink 仍能拿到首帧；
//   · reset：关服 / 重开后在途结果作废，不污染下一实例。

import { describe, expect, it } from 'vitest';

import { createActivityFeed } from '../server/activity-feed';

interface Frame {
    kind: 'activity';
    chats: Array<{ id: string; botIds: string[] }>;
    jobs: number;
}

const runningFrame = (id: string): Frame => ({ kind: 'activity', chats: [{ id, botIds: ['b1'] }], jobs: 0 });
const idleFrame: Frame = { kind: 'activity', chats: [], jobs: 0 };

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** 可控的 computeFrame：每次调用挂一个 deferred，由测试决定何时 / 用哪份快照 resolve */
function controlledFeed() {
    const resolvers: Array<(frame: Frame) => void> = [];
    const rejected: Array<(error: Error) => void> = [];
    const changed: Frame[] = [];
    const feed = createActivityFeed<Frame>({
        computeFrame: () =>
            new Promise<Frame>((resolve, reject) => {
                resolvers.push(resolve);
                rejected.push(reject);
            }),
        onFrame: (frame) => changed.push(frame),
    });
    return { feed, resolvers, rejected, changed };
}

describe('createActivityFeed', () => {
    it('广播乱序：串行算，旧快照后到也不能盖掉新状态', async () => {
        const { feed, resolvers } = controlledFeed();
        const got: Frame[] = [];
        feed.attach((frame) => got.push(frame));
        // 首帧还没算完，状态连续变两次（turn 开始 → 立刻结束）
        feed.broadcast();
        feed.broadcast();
        // 串行：同一时刻只有一份快照在算（旧实现会并发算、乱序 resolve）
        expect(resolvers).toHaveLength(1);

        // 第一份（running）先回来 → 推送它，然后立刻补算最新状态
        resolvers[0]!(runningFrame('c1'));
        await tick();
        expect(got.at(-1)).toEqual(runningFrame('c1'));
        expect(resolvers).toHaveLength(2);

        // 最新状态（idle）回来 → 必须覆盖掉 running（不能是旧快照后再也没变化）
        resolvers[1]!(idleFrame);
        await tick();
        expect(got.at(-1)).toEqual(idleFrame);
        expect(resolvers).toHaveLength(2);
    });

    it('新订阅竞态：窗口期内的广播不漏，旧快照不把新状态盖回去', async () => {
        const { feed, resolvers } = controlledFeed();
        const got: Frame[] = [];
        feed.attach((frame) => got.push(frame));
        // 首帧计算中，状态变成 idle —— 旧实现这条广播发给还没登记的 sink（漏），
        // 随后首帧带着旧 running 快照把它盖住并永久卡住
        feed.broadcast();
        expect(resolvers).toHaveLength(1);

        resolvers[0]!(runningFrame('c1'));
        await tick();
        // 首帧之后泵还欠一轮最新快照：它必须被算出来并送到新 sink
        expect(resolvers).toHaveLength(2);
        resolvers[1]!(idleFrame);
        await tick();
        expect(got.at(-1)).toEqual(idleFrame);
    });

    it('去重：同一帧不重复推给同一个 sink；新 sink 仍拿得到首帧', async () => {
        const { feed, resolvers, changed } = controlledFeed();
        const gotA: Frame[] = [];
        feed.attach((frame) => gotA.push(frame));
        resolvers[0]!(runningFrame('c1'));
        await tick();
        expect(gotA).toEqual([runningFrame('c1')]);
        expect(changed).toEqual([runningFrame('c1')]);

        // 内容没变：再算一次也不重推、不触发 onFrame
        feed.broadcast();
        resolvers[1]!(runningFrame('c1'));
        await tick();
        expect(gotA).toEqual([runningFrame('c1')]);
        expect(changed).toEqual([runningFrame('c1')]);

        // 新订阅者仍要拿到当前快照（首帧不能因为全局去重被吞掉）
        const gotB: Frame[] = [];
        feed.attach((frame) => gotB.push(frame));
        resolvers[2]!(runningFrame('c1'));
        await tick();
        expect(gotB).toEqual([runningFrame('c1')]);
        expect(gotA).toEqual([runningFrame('c1')]);
    });

    it('reset：在途快照作废，不污染下一实例的订阅者', async () => {
        const { feed, resolvers } = controlledFeed();
        const oldGot: Frame[] = [];
        feed.attach((frame) => oldGot.push(frame));
        expect(resolvers).toHaveLength(1);

        feed.reset();
        // 旧实例的在途计算现在才回来 → 丢弃
        resolvers[0]!(runningFrame('old'));
        await tick();

        const newGot: Frame[] = [];
        feed.attach((frame) => newGot.push(frame));
        expect(resolvers).toHaveLength(2);
        resolvers[1]!(idleFrame);
        await tick();
        expect(oldGot).toEqual([]);
        expect(newGot).toEqual([idleFrame]);
    });
});
