// hub.ts —— 一条 WS（@diy-agent/rpc），多路分发（房间 → server-stream）。
//
// 为什么不再用 SSE（实测）：浏览器同源 HTTP/1.1 只有 6 条并发连接，而且**按 profile 共用**。
// 每个打开着的对话页一条常驻 SSE，6 页就把池吃满 —— 之后连 `/chat` 的 POST 都发不出去
// （不是慢，是不返回），界面上就是「发送中 / 执行中」永远不结束。
//
// WebSocket 不占这个池：一个页面一条 WS，房间是这条连接上的 server-stream。
// 命令面仍是 REST（见 `./index.ts`），这里只负责事件流。
//
// 连接**惰性**：第一次 subscribe 才拨号；断线退避重连，重连后把还在被监听的话题重开一遍，
// 每条流的首帧是 `{ kind: 'ready' }` —— 上层据此补拉快照，填断线期间的空洞。
//
// 三层保命（2026-12-30，页面「停在上一个状态，刷新才好」的剩余故障）：
//  ① 建流失败不只静默返回：还有监听者就退避重试（以前 `openTopic` 一次失败就再也没人开）；
//  ② 静默卡死检测：服务端空闲时每 10s 发一条 `{ kind: 'keepalive' }`，这里跑巡检 ——
//     单条流超过 `idleTimeoutMs` 没有任何帧（含 keepalive）就判它卡死，abort + 重开（新流首帧
//     `ready` → 上层重拉快照）；心跳不投给监听者，只是存活信号；
//  ③ 建流 ack 期间退订不会泄漏流：controller 在 await ack 之前就登记，`stopTopic` 能取消它；
//     否则 ack 回来后会挂上一条**没人听**的流，下次订阅看到 controller 就复用它、永远等不到
//     新流的 `ready`（事件缺口再也补不上）。

import { ChannelClientBinding, type StreamHandle } from '@diy-agent/rpc';
import { WsTransport, connectWs, type WsLike } from '@diy-agent/rpc/ws/browser';
import type { StreamEvent } from '@diy-agent/chat-core';
import type { ActivityFrame } from '@diy-agent/protocol';

const RECONNECT = { baseMs: 500, maxMs: 30_000 } as const;
/** 服务端保活间隔 10s（diy-runtime/rpc.ts 的 DEFAULT_KEEPALIVE_MS）→ 30s 没帧才算卡死 */
const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
const DEFAULT_WATCHDOG_INTERVAL_MS = 5_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface StreamHubOptions {
    /** WS 端点；缺省按当前页推导（`ws(s)://<host>/rpc`） */
    rpcUrl?: string;
    /** 建连超时（透传 connectWs） */
    timeoutMs?: number;
    /** 单条话题流多久没收到**任何**帧（含 keepalive）就判定静默卡死并重开 */
    idleTimeoutMs?: number;
    /** 静默巡检间隔 */
    watchdogIntervalMs?: number;
    /** 重连 / 重开退避（测试用；缺省 `RECONNECT`） */
    reconnect?: { baseMs: number; maxMs: number };
    /** 建连函数（缺省 `connectWs`；测试注入内存 socket 用） */
    connect?: (url: string, options: { timeoutMs?: number }) => Promise<WsLike>;
}

/**
 * 服务端保活帧（`{ kind: 'keepalive' }`，见 diy-runtime/rpc.ts）。
 * 它只用于存活判断，**不是业务事件**：不投给监听者（监听者只认 StreamEvent / ActivityFrame）。
 */
function isKeepaliveFrame(value: unknown): boolean {
    if (value === null || typeof value !== 'object') return false;
    return (value as { kind?: unknown }).kind === 'keepalive';
}

/**
 * `ready` 帧里的保活声明：`keepaliveMs > 0` = 服务端承诺按这个间隔发 keepalive；
 * 缺省 / 非法 / <=0 = 没声明（老服务端 / 保活被关）→ 客户端不应对这个话题启静默看门狗。
 *
 * 为什么必须握手（2026-12-30 部署偏斜）：build prod 先换静态资产、服务进程还没重启时，
 * 新客户端（带 30s 静默看门狗）向老服务端（不发 keepalive）收流 —— 每条流 30s 就被判死
 * 重开，所有房间的流每 ~35s 同时断一次（事件丢、RPC 风暴）。
 */
function readyPolicyOf(value: unknown): { keepaliveMs: number | null } | undefined {
    if (value === null || typeof value !== 'object') return undefined;
    const frame = value as { kind?: unknown; keepaliveMs?: unknown };
    if (frame.kind !== 'ready') return undefined;
    const ms = frame.keepaliveMs;
    return { keepaliveMs: typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : null };
}

const topicOfChat = (chatId: string): string => `chat:${chatId}`;
const chatOfTopic = (topic: string): string => topic.slice('chat:'.length);

/**
 * 活动流上「什么算数据」：只有 `{ kind: 'activity' }` 那一帧。
 *
 * 服务端的 `chatFrames` 对**每条** server-stream 都先发一条 `{ kind: 'ready' }`（「从现在起
 * 事件连续」），活动流也照发。而 `ActivityFrame` 里没有这个 kind —— 不挡掉的话，监听者按
 * `frame.chats` 取值就炸在 `undefined` 上，异常从 `pump` 的 for-await 里逃出来、把整条流
 * 判死：此后**再也不会有活动帧**，界面上就是「运行状态不更新，刷新页面才好」。
 *
 * 挡住的地方放在这里（话题语义的拥有者），不是每个监听者各写一遍 `if`。
 */
export function activityFrameOf(value: unknown): ActivityFrame | undefined {
    if (value === null || typeof value !== 'object') return undefined;
    const frame = value as { kind?: unknown; chats?: unknown; jobs?: unknown };
    if (frame.kind !== 'activity') return undefined;
    if (!Array.isArray(frame.chats) || typeof frame.jobs !== 'number') return undefined;
    return value as ActivityFrame;
}

/**
 * 实例级活动流的话题名（服务端 rpc.ts 的 `ACTIVITY_TOPIC` 必须同值）。
 *
 * 它不是房间：`openTopic` 据此改走 `activity` 那条 server-stream（不带房间参数）。
 */
const ACTIVITY_TOPIC = '@activity';

function defaultRpcUrl(): string | undefined {
    const where = (globalThis as { location?: { protocol: string; host: string } }).location;
    if (where === undefined) return undefined;
    return `${where.protocol === 'https:' ? 'wss' : 'ws'}://${where.host}/rpc`;
}

export class StreamHub {
    /** undefined = 没有可推导的地址（SSR / 单测）：不连、也不报错 —— 事件流在这里不是必需品 */
    private readonly rpcUrl: string | undefined;
    private readonly timeoutMs: number;
    private readonly idleTimeoutMs: number;
    private readonly watchdogIntervalMs: number;
    private readonly reconnect: { baseMs: number; maxMs: number };
    private readonly connect: (url: string, options: { timeoutMs?: number }) => Promise<WsLike>;
    /**
     * 话题 → 监听者。连接断着也留着：重连后照这张表重开。
     *
     * 值是 `unknown`：房间话题送 `StreamEvent`、`@activity` 送 `ActivityFrame` —— 两条流的
     * 帧型不同，但「按话题分发」这套机制一模一样，不为此分两个 hub。
     */
    private readonly topics = new Map<string, Set<(event: unknown) => void>>();
    /** 话题 → 单条流意外结束后重开的次数（成功收到帧就归零）：退避用 */
    private readonly streamAttempts = new Map<string, number>();
    /**
     * 正在开的流（同一个话题可能被 watch 和 post 同时要，别开两遍）。
     *
     * 记着它属于哪条连接：换连接后旧的 inflight 不能复用（它属于死掉的 binding，结果只会是
     * false）—— 不然重连后这个话题永远不会在新连接上开流（静默死亡）。
     */
    private readonly starting = new Map<string, { binding: ChannelClientBinding; promise: Promise<boolean> }>();
    /** 话题 → 取消信号（stop 时 abort；rpc 会同时给服务端发 cancel 帧） */
    private readonly controllers = new Map<string, AbortController>();
    /** 话题 → 最近一次收到帧（含 keepalive）的时刻：静默卡死巡检用 */
    private readonly lastFrameAt = new Map<string, number>();
    /**
     * 话题 → 服务端在 `ready` 帧里声明的保活间隔（ms；null = 没声明 → 不启用看门狗）。
     * 没进表 = 还没收到 ready（建流 ack 还在路上），此时沿用缺省阈值兜底。
     */
    private readonly readyKeepalive = new Map<string, number | null>();
    /** 正在后台退避重开的话题（同一话题只会有一个重开循环） */
    private readonly reopening = new Set<string>();
    private watchdog: ReturnType<typeof setInterval> | undefined;
    private transport: WsTransport | undefined;
    private binding: ChannelClientBinding | undefined;
    /** 等连接的命令调用（首次 refresh 可能早于 watch） */
    private readonly waiters = new Set<{
        resolve: (binding: ChannelClientBinding) => void;
        reject: (error: Error) => void;
    }>();
    private started = false;
    private closed = false;
    private attempt = 0;
    /** 退避重连的 sleep 中途叫醒（wake() 用：从睡眠/后台回来别干等 30s） */
    private wakeSleep: (() => void) | undefined;
    /** 页面级唤醒监听（visibilitychange / online）是否已装、卸载函数 */
    private wakeListenersOff: (() => void) | undefined;
    /** 连接状态监听的记录（首次连上 / 断开 / 重连都会回调；只报变化，不重复报） */
    private readonly connectionListeners = new Set<(connected: boolean) => void>();
    private connected = false;

    constructor(options: StreamHubOptions = {}) {
        this.rpcUrl = options.rpcUrl ?? defaultRpcUrl();
        this.timeoutMs = options.timeoutMs ?? 10_000;
        this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
        this.watchdogIntervalMs = options.watchdogIntervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS;
        this.reconnect = options.reconnect ?? RECONNECT;
        this.connect = options.connect ?? connectWs;
    }

    /**
     * 订阅一个话题（房间）。返回退订函数。
     *
     * 已经连着会立刻开流；正在连 / 断着时只登记，等连上后由重连循环统一重开。
     */
    subscribe(topic: string, listener: (event: StreamEvent) => void): () => void {
        return this.listen(topic, listener as (event: unknown) => void);
    }

    /**
     * 订阅**实例级活动**（谁在跑 / 几个作业在跑）。首帧是当前快照，不是 `ready`。
     *
     * 与房间流同一条连接、同一套重连：断线重连后这张表里的活动话题也会被重开一遍。
     */
    subscribeActivity(listener: (frame: ActivityFrame) => void): () => void {
        return this.listen(ACTIVITY_TOPIC, listener as (event: unknown) => void);
    }

    private listen(topic: string, listener: (event: unknown) => void): () => void {
        let set = this.topics.get(topic);
        if (set === undefined) {
            set = new Set();
            this.topics.set(topic, set);
        }
        set.add(listener);
        this.start();
        if (this.binding !== undefined) {
            // 第一次建流失败也要兜住：还有监听者就退避重试（以前失败了就静默死着）
            void this.ensure(topic).then((ok) => {
                if (!ok) this.reopen(topic);
            });
        }

        return () => {
            const current = this.topics.get(topic);
            if (current === undefined) return;
            current.delete(listener);
            if (current.size > 0) return;
            this.topics.delete(topic);
            this.stopTopic(topic);
        };
    }

    /**
     * 确保这条话题的流已经开了（发送前用：先订阅再发，事件才不会漏）。
     * 没连上时返回 false，调用方自己决定继续发还是等 —— 消息不该被事件流堵住。
     */
    ensure(topic: string): Promise<boolean> {
        this.start();
        if (this.closed || this.rpcUrl === undefined) return Promise.resolve(false);
        const binding = this.binding;
        if (binding === undefined) return Promise.resolve(false);
        // 先看 inflight（等 ack）：建流中 controllers 里可能已经先登记了取消信号
        const inflight = this.starting.get(topic);
        if (inflight !== undefined && inflight.binding === binding) return inflight.promise;
        if (this.controllers.has(topic)) return Promise.resolve(true);

        const promise = this.openTopic(topic, binding);
        const record = { binding, promise };
        this.starting.set(topic, record);
        const done = (): void => {
            if (this.starting.get(topic) === record) this.starting.delete(topic);
        };
        void promise.then(done, done);
        return promise;
    }

    /**
     * 发一条命令（`diy.chat.list` 这类）。没有连接就等（首次 refresh 早于 watch），
     * 等不到（超时 / 关闭）就抛 —— 命令不能静默丢。
     */
    async invoke<T>(method: string, input: unknown, options?: { header?: Record<string, unknown> }): Promise<T> {
        const binding = await this.connection();
        return binding.invoke<unknown, T>(method, { input }, options);
    }

    /**
     * 订阅 WS 连接状态（`true` = 刚连上，含首次与重连；`false` = 刚断开）。
     *
     * 用途：旁路 UI（恢复提示横条）在后端重启、页面自动重连之后要**重新补拉**数据 ——
     * 房间流会靠首帧 `ready` 自己 reload，但实例级快照（`diy.recovery.list`）没人叫它重拉。
     * 返回取消函数。
     */
    onConnectionChange(listener: (connected: boolean) => void): () => void {
        this.connectionListeners.add(listener);
        return () => {
            this.connectionListeners.delete(listener);
        };
    }

    private setConnected(next: boolean): void {
        if (this.connected === next) return;
        this.connected = next;
        for (const listener of this.connectionListeners) {
            try {
                listener(next);
            } catch (error) {
                console.error('[StreamHub] 连接状态监听者抛错：', error);
            }
        }
    }

    private connection(): Promise<ChannelClientBinding> {
        if (this.binding !== undefined) return Promise.resolve(this.binding);
        if (this.closed) return Promise.reject(new Error('rpc 连接已关闭'));
        this.start();
        return new Promise<ChannelClientBinding>((resolve, reject) => {
            const waiter = { resolve, reject };
            this.waiters.add(waiter);
            setTimeout(() => {
                if (!this.waiters.delete(waiter)) return;
                reject(new Error(`rpc 连接超时（${this.timeoutMs}ms）`));
            }, this.timeoutMs);
        });
    }

    private settleWaiters(binding?: ChannelClientBinding): void {
        for (const waiter of this.waiters) {
            if (binding === undefined) waiter.reject(new Error('rpc 连接断开'));
            else waiter.resolve(binding);
        }
        this.waiters.clear();
    }

    /**
     * 从睡眠 / 后台恢复时叫一下（visibilitychange 变可见 / online 事件会自动调；也可手动调）：
     *   · 连接断着 → 立刻结束退避等待、马上重连（不等 backoff 上限 30s）；
     *   · 连接在、但某条流超过阈值没收到任何帧（含 keepalive）→ 立刻 abort 重开
     *     （新流首帧 ready → 上层重拉快照填睡眠期间的空洞；不等 30s 静默看门狗）。
     */
    wake(): void {
        if (this.closed || this.rpcUrl === undefined) return;
        if (this.binding === undefined) {
            this.attempt = 0;
            this.wakeSleep?.();
            return;
        }
        const now = Date.now();
        for (const [topic, controller] of [...this.controllers]) {
            const keepaliveMs = this.readyKeepalive.get(topic);
            // 阈值：min(idleTimeoutMs, max(15s, 2×keepalive))—— 测试能调小 idleTimeoutMs，生产取 20s
            const threshold = Math.min(this.idleTimeoutMs, Math.max(15_000, (keepaliveMs ?? 10_000) * 2));
            const last = this.lastFrameAt.get(topic) ?? 0;
            if (now - last <= threshold) continue;
            this.controllers.delete(topic);
            this.lastFrameAt.delete(topic);
            this.readyKeepalive.delete(topic);
            controller.abort();
            this.reopen(topic);
        }
    }

    /** 退避等待（可被 wake() 提前叫醒） */
    private sleepUnlessWoken(ms: number): Promise<void> {
        return new Promise((resolve) => {
            let settled = false;
            const finish = (): void => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (this.wakeSleep === finish) this.wakeSleep = undefined;
                resolve();
            };
            const timer = setTimeout(finish, ms);
            this.wakeSleep = finish;
        });
    }

    /** 装页面级唤醒监听（浏览器才有 document/window；Node 测试 / SSR 里自动跳过） */
    private installWakeListeners(): void {
        if (this.wakeListenersOff !== undefined) return;
        type Target = { addEventListener?: (type: string, cb: () => void) => void; removeEventListener?: (type: string, cb: () => void) => void };
        const doc = (globalThis as { document?: Target & { visibilityState?: string } }).document;
        const win = globalThis as unknown as Target;
        const onVisible = (): void => {
            if (doc?.visibilityState === 'hidden') return;
            this.wake();
        };
        doc?.addEventListener?.('visibilitychange', onVisible);
        win.addEventListener?.('online', onVisible);
        if (doc?.addEventListener === undefined && win.addEventListener === undefined) return;
        this.wakeListenersOff = () => {
            doc?.removeEventListener?.('visibilitychange', onVisible);
            win.removeEventListener?.('online', onVisible);
        };
    }

    close(): void {
        this.closed = true;
        this.wakeListenersOff?.();
        this.wakeListenersOff = undefined;
        this.wakeSleep?.();
        if (this.watchdog !== undefined) {
            clearInterval(this.watchdog);
            this.watchdog = undefined;
        }
        this.setConnected(false);
        this.topics.clear();
        // 快照必须：`stopTopic` 会从 `controllers` 里删（边遍历边改会跳过）
        // oxlint-disable-next-line no-useless-spread
        for (const topic of [...this.controllers.keys()]) this.stopTopic(topic);
        this.starting.clear();
        this.reopening.clear();
        this.lastFrameAt.clear();
        this.readyKeepalive.clear();
        this.transport?.close();
        this.transport = undefined;
        this.binding = undefined;
        this.settleWaiters();
    }

    // ── 连接循环 ────────────────────────────────────────────────

    private start(): void {
        if (this.started || this.closed || this.rpcUrl === undefined) return;
        this.started = true;
        this.installWakeListeners();
        void this.loop();
        if (this.watchdog === undefined) {
            this.watchdog = setInterval(() => this.checkStalls(), this.watchdogIntervalMs);
            (this.watchdog as { unref?: () => void }).unref?.();
        }
    }

    private async loop(): Promise<void> {
        const url = this.rpcUrl;
        if (url === undefined) return;
        while (!this.closed) {
            try {
                const transport = new WsTransport(await this.connect(url, { timeoutMs: this.timeoutMs }));
                if (this.closed) {
                    transport.close();
                    return;
                }
                this.transport = transport;
                this.binding = new ChannelClientBinding(transport);
                this.attempt = 0;
                this.settleWaiters(this.binding);
                this.setConnected(true);

                // 上次连接的流已经死了：清掉登记，重开还活着的那些话题
                this.controllers.clear();
                this.lastFrameAt.clear();
                this.readyKeepalive.clear();
                for (const topic of this.topics.keys()) {
                    void this.ensure(topic).then((ok) => {
                        if (!ok) this.reopen(topic);
                    });
                }

                await new Promise<void>((resolve) => {
                    transport.onClose(() => resolve());
                });
            } catch {
                /* 建连失败：走下面的退避 */
            }

            if (this.closed) {
                this.setConnected(false);
                return;
            }
            this.binding = undefined;
            this.transport = undefined;
            this.controllers.clear();
            this.lastFrameAt.clear();
            this.readyKeepalive.clear();
            this.settleWaiters();
            this.setConnected(false);

            const wait = Math.min(
                this.reconnect.maxMs,
                this.reconnect.baseMs * 2 ** Math.min(this.attempt, 6),
            );
            this.attempt += 1;
            await this.sleepUnlessWoken(wait);
        }
    }

    // ── 单条流 ──────────────────────────────────────────────────

    private async openTopic(topic: string, binding: ChannelClientBinding): Promise<boolean> {
        if (this.binding !== binding) return false;

        const controller = new AbortController();
        // 先登记取消信号：ack 还在路上时退订（stopTopic）也能把这次建流取消掉。
        // 否则 ack 回来后会给一条**没人听**的流挂上 controller，下次订阅看到 controllers 命中
        // 就直接复用旧流 —— 旧流不会再发 `ready`，缺口永远补不回来。
        this.controllers.set(topic, controller);
        // 等 ack 也计在静默巡检里：ack 永久挂住（服务端卡在查库）也要能被判死重开
        this.lastFrameAt.set(topic, Date.now());
        let handle: StreamHandle<unknown>;
        try {
            // 活动流不属任何房间：走 `activity` 那条 server-stream（入参为空）
            handle =
                topic === ACTIVITY_TOPIC
                    ? await binding.serverStream('activity', { input: {} }, { signal: controller.signal })
                    : await binding.serverStream(
                          'chat',
                          { input: { chat: chatOfTopic(topic) } },
                          { signal: controller.signal },
                      );
        } catch {
            if (this.controllers.get(topic) === controller) this.controllers.delete(topic);
            controller.abort();
            return false;
        }

        // 等 ack 期间连接换了 / 这期间被退订或替换：这条流作废，直接丢弃
        if (this.binding !== binding || this.controllers.get(topic) !== controller) {
            if (this.controllers.get(topic) === controller) this.controllers.delete(topic);
            controller.abort();
            return false;
        }

        this.lastFrameAt.set(topic, Date.now());
        void this.pump(topic, handle, controller);
        return true;
    }

    private async pump(topic: string, handle: StreamHandle<unknown>, controller: AbortController): Promise<void> {
        try {
            for await (const event of handle) {
                // 任何帧（含 keepalive / ready）都算「流还活着」
                this.lastFrameAt.set(topic, Date.now());
                this.streamAttempts.delete(topic);
                // ready 帧声明了服务端是否发 keepalive（决定这个话题要不要启静默看门狗）
                const ready = readyPolicyOf(event);
                if (ready !== undefined) this.readyKeepalive.set(topic, ready.keepaliveMs);
                // 保活帧只证明活着，不进业务事件（监听者类型里没有它）
                if (isKeepaliveFrame(event)) continue;
                const value = topic === ACTIVITY_TOPIC ? activityFrameOf(event) : event;
                // 活动流上的 `ready` / 认不出的帧：既不是数据，也不是终态，跳过就是了
                if (value === undefined) continue;
                for (const listener of this.topics.get(topic) ?? []) {
                    // 单个监听者抛错不能带走整条流：一条流喂多个监听者，谁炸谁负责
                    try {
                        listener(value);
                    } catch (error) {
                        console.error(`[StreamHub] 监听者抛错（${topic}）：`, error);
                    }
                }
            }
        } catch {
            /* 连接断了 / 被 abort：交给 loop 重连后重开 */
        } finally {
            // 不是我们主动停的（stopTopic / 巡检先删 controllers 再 abort）⇒ 这条流自己结束了
            if (this.controllers.get(topic) === controller) {
                this.controllers.delete(topic);
                this.reopen(topic);
            }
        }
    }

    /**
     * 单条流意外结束（服务端关流 / 这条流报错 / 静默卡死 / 建流失败）时把它重开。
     *
     * 不重开就等于**静默死亡**：`topics` 里还留着监听者，连接也还活着，所以整条连接的重连
     * 逻辑不会介入 —— 页面上表现为「状态卡住，刷新才好」。退避与整连接重连同参。
     *
     * 会一直重试到流真的开起来（或话题没了 / hub 关了）：建流失败（瞬时错误 / 连接正在重连）
     * 也不能把监听者静默丢下。同一话题只跑一个重开循环。
     */
    private reopen(topic: string): void {
        if (this.closed || !this.topics.has(topic) || this.reopening.has(topic)) return;
        this.reopening.add(topic);
        void (async () => {
            try {
                while (!this.closed && this.topics.has(topic) && !this.controllers.has(topic)) {
                    const attempt = this.streamAttempts.get(topic) ?? 0;
                    this.streamAttempts.set(topic, attempt + 1);
                    const wait = Math.min(
                        this.reconnect.maxMs,
                        this.reconnect.baseMs * 2 ** Math.min(attempt, 6),
                    );
                    await sleep(wait);
                    if (this.closed || !this.topics.has(topic) || this.controllers.has(topic)) return;
                    if (await this.ensure(topic)) return;
                }
            } finally {
                this.reopening.delete(topic);
            }
        })();
    }

    /**
     * 静默卡死巡检：单条流超过 `idleTimeoutMs` 没收到任何帧（服务端每 10s 发 keepalive）
     * 就判它卡死 —— abort 掉并重开（新流首帧 `ready` → 上层重拉快照填缺口）。
     *
     * 为什么需要：连接还活着、流却不再吐帧（服务端卡住 / 半开连接 / 标签页休眠后流已死），
     * 客户端没有任何别的信号能发现 —— 页面就停在上一个状态（半截输出 / 缺 ask 卡片）。
     */
    private checkStalls(): void {
        if (this.closed) return;
        const now = Date.now();
        // 边遍历边删是安全的（Map 迭代器跳过已删项）
        for (const topic of [...this.controllers.keys()]) {
            const controller = this.controllers.get(topic);
            if (controller === undefined) continue;
            const keepaliveMs = this.readyKeepalive.get(topic);
            // 服务端 ready 帧没声明 keepalive（老服务端 / 关掉保活）→ 看门狗没有依据，不启用
            if (keepaliveMs === null) continue;
            // 服务端声明了间隔就按「至少 3 个周期」算阈值（自洽，不靠两处常量各写一份）
            const limit = keepaliveMs === undefined ? this.idleTimeoutMs : Math.max(this.idleTimeoutMs, keepaliveMs * 3);
            const last = this.lastFrameAt.get(topic) ?? now;
            if (now - last <= limit) continue;
            console.error(`[StreamHub] 流静默超时（${topic}，${now - last}ms 无帧）→ 重开`);
            this.controllers.delete(topic);
            this.lastFrameAt.delete(topic);
            this.readyKeepalive.delete(topic);
            controller.abort();
            this.reopen(topic);
        }
    }

    private stopTopic(topic: string): void {
        const controller = this.controllers.get(topic);
        this.controllers.delete(topic);
        this.lastFrameAt.delete(topic);
        this.readyKeepalive.delete(topic);
        // ack 还在路上的建流也一并作废（不然它回来后会把 StreamHandle 挂上来，见 openTopic）
        this.starting.delete(topic);
        controller?.abort();
    }
}

export { topicOfChat };
