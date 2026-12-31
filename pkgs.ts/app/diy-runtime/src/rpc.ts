// rpc.ts —— diy 的 RPC 面（WebSocket）：房间事件流 + 订阅观测。
//
// 为什么先只搬事件流：常驻连接是浏览器「同源 6 条」上限的根因。命令面后来也搬进来了
// （`diy.models.list` 起走同一条连接；REST 只剩静态资源与 `/health`）。
// 一条 WS 上可以开多条 server-stream（每个房间一条），连接数从「打开的页面数」降到「1 条」。
//
// 协议复用 `@diy-agent/rpc`：请求 id / 流 / 取消 / 坏帧关闭终态都不在这里重写。

import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

import { ChannelServerBinding, RpcSchema, type EnvelopeTransport } from '@diy-agent/rpc';
import { WsTransport } from '@diy-agent/rpc/ws';
import { WebSocketServer, type WebSocket } from 'ws';
import { z } from 'zod';

import { checkLocalRequest, rejectLocalUpgrade } from './local-guard';

/** WS 端点；与 HTTP 共用同一个 server（`upgrade` 分流） */
export const RPC_PATH = '/rpc';

/**
 * 全局活动流在「这条连接在看什么」里的占位名（`streams()` 排查用）。
 *
 * **不是房间**：它只是一条实例级的流，客户端用同一个值发订阅（见 chat-transport-rpc 的
 * `ACTIVITY_TOPIC`）—— 两边必须一致，改一处就要改另一处。
 */
export const ACTIVITY_TOPIC = '@activity';

/** 与 `./stream.ts` 的帧同一形状：`ChatEvent | { kind: 'done' }` */
type Frame = unknown;
type Attach = (chatId: string, sink: (frame: Frame) => void) => () => void;

/**
 * 服务端保活帧的 kind（**不是业务事件**，客户端 StreamHub 消费它做存活判断、不投给监听者）。
 *
 * 为什么必须有：房间流只在有事发生时才吐帧。连接看着还在、流却不再产出（服务端卡住 /
 * 半开连接）时，客户端没有任何办法察觉 —— 页面就停在上一个状态（半截输出 / 缺 ask 卡片），
 * 刷新才恢复。空闲时定期发一条保活，客户端超过阈值没收到任何帧就判定静默卡死并重开。
 */
export const KEEPALIVE_KIND = 'keepalive';

/** 默认保活间隔（ms）：客户端 StreamHub 的静默阈值（缺省 30s）必须大于它 */
export const DEFAULT_KEEPALIVE_MS = 10_000;

/**
 * 单条连接允许攒的**待发字节**上限（2026-12-31 加固）：客户端标签页冻结 / 沉睡读不动时，
 * 内核 socket 缓冲写满后 `ws.send` 的剩余数据会堆在 Node 进程内存里，不设上限能涨到 GB 级把服务撑爆。
 * 超过这个量直接 terminate 这条连接（回收内存；客户端 StreamHub 会退避重连、ready 后重拉快照自愈）。
 */
export const DEFAULT_MAX_BUFFERED_BYTES = 16 * 1024 * 1024;

/** 单条流攒着的未消费帧上限（防御消费方真被卡住时无界增长；正常时消费方立刻取走） */
const MAX_QUEUED_FRAMES = 3000;

export const eventsApi = RpcSchema.group({
    children: {
        /**
         * 订阅一个房间。连上立刻先发一条 `{ kind: 'ready', keepaliveMs }`：
         * 客户端据此知道「从现在起事件连续了」，补拉一次快照填断线期间的空洞；
         * `keepaliveMs` 声明之后会按这个间隔发 `keepalive`（客户端据此决定要不要开静默看门狗）。
         */
        chat: RpcSchema.serverStream({ input: { chat: z.string() }, output: z.unknown() }),
        /**
         * 全局活动（实例级）：谁在跑 / 几个作业在跑。**不带房间号** —— 一条流汇报全实例，
         * 首个帧就是当前快照（而 `ready` 只说明「往后连续」，不是数据）。
         */
        activity: RpcSchema.serverStream({ input: {}, output: z.unknown() }),
        /** 当前连接与它们在看的房间（dev app / 排查用） */
        streams: RpcSchema.unary({
            input: {},
            output: z.array(z.object({ conn: z.string(), chats: z.array(z.string()), since: z.number() })),
        }),
    },
});

export interface RpcStreamInfo {
    conn: string;
    chats: string[];
    since: number;
}

interface ConnState {
    conn: string;
    chats: Set<string>;
    since: number;
}

export interface RpcSocketOptions {
    /** 接到广播上（`app.ts` 的 `attach`）：返回 teardown */
    attach: Attach;
    /**
     * 接到**实例级活动**上：返回 teardown。
     *
     * 与 `attach` 分开是因为它不按房间分：一条流一个 sink，全实例的快照由宿主算好推。
     */
    attachActivity?: (sink: (frame: Frame) => void) => () => void;
    /** 房间当前是否存在（删掉的房间不该再被订阅） */
    hasChat: (chatId: string) => boolean | Promise<boolean>;
    /** 宿主在这里挂自己的 RPC 面（命令面：chats / bots / chat / …） */
    bind?: (server: ChannelServerBinding) => void;
    /** RPC 路径（组合根传 `/rpc`） */
    path: string;
    /** 空闲保活帧间隔（ms；<=0 关掉，测试用；缺省 `DEFAULT_KEEPALIVE_MS`） */
    keepAliveMs?: number;
    /** 单条连接待发字节上限（缺省 `DEFAULT_MAX_BUFFERED_BYTES`）；超了直接断连（客户端自愈）。测试可调小 */
    maxBufferedBytes?: number;
}

export interface RpcSocket {
    /**
     * 处理一条 upgrade。返回 true = 这条连接归我（`/rpc`）；
     * false = 别人处理（dev 里 vite 的 HMR），**不要动 socket**。
     */
    handleUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => boolean;
    /** 所有连接上正在订阅的房间（快照） */
    streams: () => RpcStreamInfo[];
    close: () => void;
}

/**
 * 一条「房间 → 订阅者」的异步队列。
 *
 * 事件是**推**进来的（广播），而 rpc 的 server-stream 是**拉**的（async generator）：
 * 这里做一次转换。取消（客户端断开 / 显式 cancel）走 signal，一条路径收尾。
 */
function chatFrames(
    chatId: string,
    signal: AbortSignal,
    attach: Attach,
    keepAliveMs: number,
): AsyncGenerator<Frame> {
    const queue: Frame[] = [];
    let wake: (() => void) | undefined;
    /** 队列被结构性帧塞满（无 streaming item 可丢）：结束这条流，客户端重连 + 快照自愈 */
    let overflowed = false;

    const ping = (): void => {
        const resolve = wake;
        wake = undefined;
        resolve?.();
    };

    const isStreamingItemFrame = (frame: Frame): boolean => {
        const value = frame as { kind?: unknown; item?: { status?: unknown } } | null;
        return value?.kind === 'item' && value.item?.status === 'streaming';
    };
    const enqueue = (frame: Frame): void => {
        if (queue.length >= MAX_QUEUED_FRAMES) {
            // 先丢最早的一条 streaming item：每条都是累计全文的整条快照，丢中间态不丢信息
            const index = queue.findIndex(isStreamingItemFrame);
            if (index >= 0) queue.splice(index, 1);
            else overflowed = true;
        }
        queue.push(frame);
        ping();
    };

    const off = attach(chatId, enqueue);
    const onAbort = (): void => ping();
    signal.addEventListener('abort', onAbort, { once: true });
    // 空闲保活：流没事发生也要定期吐一条 keepalive，让客户端的静默卡死检测有据可依
    let keepAlive: ReturnType<typeof setInterval> | undefined;
    if (keepAliveMs > 0) {
        keepAlive = setInterval(() => {
            enqueue({ kind: KEEPALIVE_KIND });
        }, keepAliveMs);
        (keepAlive as { unref?: () => void }).unref?.();
    }

    return (async function* () {
        try {
            // 声明保活间隔：客户端（StreamHub）据此启用静默看门狗；老服务端不带这个字段，
            // 新客户端看到缺省会关掉看门狗（不会把正常的空闲流当卡死每 30s 重开一遍）
            yield keepAliveMs > 0 ? { kind: 'ready', keepaliveMs: keepAliveMs } : { kind: 'ready' };
            while (!signal.aborted && !overflowed) {
                if (queue.length === 0) await new Promise<void>((resolve) => (wake = resolve));
                while (queue.length > 0 && !overflowed) yield queue.shift();
            }
        } finally {
            off();
            if (keepAlive !== undefined) clearInterval(keepAlive);
            signal.removeEventListener('abort', onAbort);
        }
    })();
}

export function createRpcSocket(options: RpcSocketOptions): RpcSocket {
    const path = options.path;
    const wss = new WebSocketServer({ noServer: true });
    const conns = new Map<WebSocket, ConnState>();
    let seq = 0;

    const streams = (): RpcStreamInfo[] =>
        [...conns.values()].map((state) => ({
            conn: state.conn,
            chats: [...state.chats],
            since: state.since,
        }));

    const keepAliveMs = options.keepAliveMs ?? DEFAULT_KEEPALIVE_MS;
    const maxBufferedBytes = options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES;

    wss.on('connection', (socket: WebSocket) => {
        const state: ConnState = { conn: `ws-${++seq}`, chats: new Set(), since: Date.now() };
        conns.set(socket, state);
        const rawTx = new WsTransport(socket);
        /*
         * 慢客户端保护（2026-12-31）：标签页冻结 / 沉睡读不动 → socket 缓冲写满后 `ws.send`
         * 的积压留在本进程内存里，不设上限能涨到 GB 级把服务 OOM 掉。超阈值直接 terminate
         * 这条连接（内存立刻回收；客户端 StreamHub 退避重连，新流 ready → 快照重拉，数据不丢）。
         */
        let droppedForBuffer = false;
        const tx: EnvelopeTransport = {
            send(payload: unknown): void {
                if (droppedForBuffer) return;
                if (socket.bufferedAmount > maxBufferedBytes) {
                    droppedForBuffer = true;
                    socket.terminate();
                    return;
                }
                rawTx.send(payload);
            },
            on: (handler) => rawTx.on(handler),
            onClose: (cb) => rawTx.onClose(cb),
        };
        const binding = new ChannelServerBinding(tx);

        binding._on('chat', eventsApi.chat, async function* ({ input, signal }) {
            const chat = input.chat;
            if (!(await options.hasChat(chat))) throw new Error(`会话不存在：${chat}`);
            state.chats.add(chat);
            try {
                yield* chatFrames(chat, signal, options.attach, keepAliveMs);
            } finally {
                state.chats.delete(chat);
            }
        });

        // 活动流：不校验房间（它不属于任何房间）。宿主没挂 attachActivity 就当成空流 ——
        // 老装配（只房间）照样能跑，只是客户端拿不到全局帧
        binding._on('activity', eventsApi.activity, async function* ({ signal }) {
            const attachActivity = options.attachActivity;
            if (attachActivity === undefined) {
                yield await new Promise<never>(() => undefined);
                return;
            }
            state.chats.add(ACTIVITY_TOPIC);
            try {
                // 活动流没有「房间号」这个维度：包一层把 `Attach` 的 (chatId, sink) 适配成 sink
                yield* chatFrames(ACTIVITY_TOPIC, signal, (_topic, sink) => attachActivity(sink), keepAliveMs);
            } finally {
                state.chats.delete(ACTIVITY_TOPIC);
            }
        });

        binding._on('streams', eventsApi.streams, async () => streams());
        options.bind?.(binding);

        socket.on('close', () => {
            conns.delete(socket);
        });
    });

    return {
        handleUpgrade(req, socket, head) {
            const url = new URL(req.url ?? '/', 'http://localhost');
            if (url.pathname !== path) return false;
            // 批 13 / u48：WS `/rpc` 与 HTTP 共用同一判据（Host + Origin 白名单，无 token）。
            // 拒绝时回 403 原文并关连接，不进入 WebSocket 握手。
            const check = checkLocalRequest(req);
            if (!check.ok) {
                rejectLocalUpgrade(socket, check.reason);
                return true;
            }
            wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
            return true;
        },
        streams,
        close() {
            conns.clear();
            for (const client of wss.clients) client.terminate();
            wss.close();
        },
    };
}
