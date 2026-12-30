// in-flight.ts —— 同名请求的**并发去重**（单飞）：在飞期间后来者复用同一个 Promise，失败不缓存。
//
// 为什么要有（Work #288）：房间 actor 懒建（botOf）期间 `bots` 里还没有这一项 —— 多标签页
// 同时发 chat.history / chat.sessions 会各起一份 BotRuntime.create（每次含全房 chat_entries /
// maxOrderTurnOf 全房 json 扫描 / 会话快照加载）。单线程 store-worker 被几份重活同时压住后，
// 所有点查（turnLookup / lastItemAtByChat 等）都只能在后面排队（实测 715~2200ms）。
//
// 口径：**只去重「同一时刻已经在飞的那一次」**，落定后不缓存结果 —— 下一次调用照常重新跑，
// 不引入任何陈旧窗口；失败也不粘住（等待者都收到同一个 reject，下一问重新跑）。

/**
 * 按 key 做在飞去重。
 *
 * @param keyOf 从入参取出「同名」的键（同一键的并发调用共享一次 run）
 * @param run 真正要跑的那次异步工作
 */
export function singleFlight<A, K, V>(keyOf: (arg: A) => K, run: (arg: A) => Promise<V>): (arg: A) => Promise<V> {
    const inflight = new Map<K, Promise<V>>();
    return (arg: A) => {
        const key = keyOf(arg);
        const existing = inflight.get(key);
        if (existing !== undefined) return existing;
        const promise = run(arg);
        inflight.set(key, promise);
        const settle = (): void => {
            if (inflight.get(key) === promise) inflight.delete(key);
        };
        // 只挂清理用的处理器：原 promise 的 reject 仍交给调用方，不会被这里吞掉；
        // 也不能用 .finally()（它会派生一条没人接的 promise，reject 时变成 unhandledRejection）。
        void promise.then(settle, settle);
        return promise;
    };
}
