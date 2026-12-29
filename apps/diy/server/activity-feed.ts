// activity-feed.ts —— 全局活动流的串行推送器（u174）。
//
// 「谁在跑 / 几个作业在跑」走一条实例级广播流。快照计算 activityFrame() 是**异步**的
// （要逐个 actor 问 runningBots），两条入口都会触发它：
//   · 事件广播（turn 起停 / 作业起停）
//   · 新订阅者首帧（attachActivity）
//
// 以前两处各自 `void activityFrame().then(...)`，没有任何串行化：
//   · 两次并发调用可能乱序 resolve —— 旧的 running 帧后到，把刚推过的 idle 帧盖掉，
//     之后再无变化就不推 → 前端「运行中」永久卡住（u174：实际已停、刷新才对）；
//   · attach 要等首帧算完才把 sink 加进集合 —— 这段窗口里发生的广播会被漏掉，
//     而它手里的旧快照随后又直接发给新 sink。
//
// 现在收口成一条**串行泵**：
//   · 同一时刻只算一份快照；算的过程中又有请求 → 记 pending，算完再算一轮（只让最新一次生效）；
//   · 每个 sink 记最后一次发过的 key（同帧不重复推）；新 sink **先登记**再触发首帧，
//     登记后发生的广播都会进到这份快照里；
//   · reset 时 epoch +1：在途计算的结果回来发现 epoch 变了就丢弃，不污染下一个实例。

export type ActivitySink<T> = (frame: T) => void;

export interface ActivityFeedOptions<T> {
    /** 算当前快照（可能异步；由泵保证串行调用） */
    computeFrame: () => Promise<T>;
    /** 快照内容真的变了（与上一次发布的不同）时调用 */
    onFrame?: (frame: T) => void;
}

export interface ActivityFeed<T> {
    /** 状态可能变了：尽快算一份新快照推给所有订阅者（合并计算期间的多次调用） */
    broadcast(): void;
    /** 新订阅者：先登记 sink 再算首帧（与广播共用同一条泵，不漏也不被旧快照盖新） */
    attach(sink: ActivitySink<T>): () => void;
    /** 关服 / 重开：清空订阅与去重键，丢弃在途结果 */
    reset(): void;
}

interface Entry<T> {
    sink: ActivitySink<T>;
    /** 上一次发给这个 sink 的帧 key（undefined = 还没发过） */
    lastKey: string | undefined;
}

export function createActivityFeed<T>(options: ActivityFeedOptions<T>): ActivityFeed<T> {
    let sinks = new Set<Entry<T>>();
    let lastKey = '';
    let pumpRunning = false;
    let pumpPending = false;
    let epoch = 0;

    const publish = (frame: T): void => {
        const key = JSON.stringify(frame);
        if (key !== lastKey) {
            lastKey = key;
            options.onFrame?.(frame);
        }
        for (const entry of sinks) {
            if (entry.lastKey === key) continue;
            entry.lastKey = key;
            entry.sink(frame);
        }
    };

    const request = (): void => {
        pumpPending = true;
        if (pumpRunning) return;
        pumpRunning = true;
        const myEpoch = epoch;
        void (async () => {
            try {
                while (pumpPending) {
                    pumpPending = false;
                    let frame: T;
                    try {
                        frame = await options.computeFrame();
                    } catch {
                        // 背景推活动：库已关（测试 / 关服）就算了；本轮的 pending 已清，
                        // 下一次事件 / 新订阅会重新触发，不会把泵卡死
                        if (myEpoch !== epoch) return;
                        continue;
                    }
                    // 关服 / 重开后才回来的旧快照：直接丢弃，别推给下一实例的订阅者
                    if (myEpoch !== epoch) return;
                    publish(frame);
                }
            } finally {
                if (myEpoch === epoch) pumpRunning = false;
            }
        })();
    };

    return {
        broadcast: request,
        attach(sink) {
            const entry: Entry<T> = { sink, lastKey: undefined };
            sinks.add(entry);
            // 先登记再触发首帧：登记后任何广播都会进这份快照，不存在「窗口期丢掉」的盲区；
            // 首帧也走同一条串行泵（计算期间的广播记 pending，不会乱序覆盖）
            request();
            return () => {
                sinks.delete(entry);
            };
        },
        reset() {
            epoch += 1;
            sinks = new Set();
            lastKey = '';
            pumpRunning = false;
            pumpPending = false;
        },
    };
}
