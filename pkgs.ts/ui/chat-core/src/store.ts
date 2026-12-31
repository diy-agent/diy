// store.ts —— ConversationStore：无框架的会话状态（get/subscribe/intents）。
//
// surface 只拿它渲染 + 发意图；不直接碰 client / fetch。

import type { AttachmentRef } from '@diy-agent/protocol';

import type { ChatClient } from './client';
import { applyEvent, emptyState, fromSnapshot, type ConversationState } from './reduce';
import { DEFAULT_CAPABILITIES, type Capabilities, type Command, type StreamEvent } from './types';

/** Error → 人能读的一句话（别把 "Error: ..." 前缀甩给用户） */
function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export interface ConversationModel {
    get(): ConversationState;
    subscribe(listener: () => void): () => void;
    readonly capabilities: Capabilities;
    /** 发送一条消息。resolve = 后端已受理（首条事件/建流成功），UI 据此清草稿；reject = 压根没发出去 */
    send(text: string, attachments?: readonly AttachmentRef[]): Promise<void>;
    /**
     * 把一份字节传进附件库，拿回 ref（粘贴 / 拖拽 / 选图）。
     *
     * 不存在 = 后端不支持附件（老服务端）：界面据此禁用贴图，而不是让人贴完再发现发不出去。
     */
    putAttachment?(input: {
        readonly name?: string;
        readonly mime?: string;
        readonly bytes: Uint8Array;
        readonly source?: 'paste' | 'drop' | 'pick' | 'tool';
    }): Promise<AttachmentRef>;
    cancel(): void;
    /** 只停某个成员（开会时用） */
    stop(botId?: string): void;
    /** 重拉快照（`limit` 缺省 = 服务端缺省的分页；`0` = 全量） */
    reload(limit?: number): void;
}

/**
 * 流式 item 更新（status=streaming）的通知节流（2026-12-31）：模型每吐一个 delta，服务端就推一条
 * 「整条 item」；一条事件一次 emit → 一帧一次整页重渲。长回合（几十步 / 几万输出 token）里
 * 上万条 delta 事件会把浏览器主线程占满 —— 页面卡在接收 delta 事件、点不动，刷新才看到已完成。
 *
 * 只节流 streaming item：首条立即发（有输出立刻可见），其后最多每 `STREAM_EMIT_MS` 发一次（最新状态）；
 * 其它事件（running / done item / turn.end / ask…）照旧立刻发（状态机收敛不拖）。
 */
const STREAM_EMIT_MS = 100;

export class ConversationStore implements ConversationModel {
    private state: ConversationState = emptyState();
    private readonly listeners = new Set<() => void>();
    private loadToken = 0;
    /** 节流计时器：streaming item 合帧通知（见 STREAM_EMIT_MS） */
    private emitTimer: ReturnType<typeof setTimeout> | undefined;
    private lastEmitAt = 0;
    /**
     * 在途 reload 期间到达的流事件：快照落地后按原序重放（2026-12-30）。
     *
     * 为什么必须有：ready（首次 / 重连 / 流重开）会重拉快照，而快照是服务端在**某个时刻**算的；
     * 快照计算完成之前、回包到达之前到达的流事件（半截输出、新 ask、turn.end…）如果只写进实时
     * state，就会被随后到来的 `fromSnapshot` 整体覆盖 —— 那些事件不会再来一遍，页面就永久停在
     * 旧状态（输出停在半截 / 进房间没有 ask 卡片，刷新才对）。
     */
    private reloadEvents: StreamEvent[] | undefined;

    readonly capabilities = DEFAULT_CAPABILITIES;

    private detachWatch: (() => void) | undefined;

    constructor(
        private readonly client: ChatClient,
        public readonly entityId: string,
    ) {
        this.attach();
    }

    /** 挂上常驻订阅（幂等）。切回房间 / 重连后复用同一个 store 时调它 */
    attach = (): void => {
        if (this.detachWatch !== undefined) return;
        // 常驻订阅：不依赖"我发过消息"，后台 bot 的提问 / 结论也能实时进来
        this.detachWatch = this.client.watch?.(this.entityId, (event) => this.apply(event));
    };

    /** 释放常驻订阅（切走房间 / 卸载时用）。连接是共用的，退订只是从话题上摘掉自己 */
    dispose = (): void => {
        this.detachWatch?.();
        this.detachWatch = undefined;
    };

    get = (): ConversationState => this.state;

    subscribe = (listener: () => void): (() => void) => {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    };

    private emit(next: ConversationState): void {
        this.state = next;
        this.emitNow();
    }

    /** 立刻通知订阅者（新的 state 已在 this.state 里）；顺带取消挂着的合帧通知 */
    private emitNow(): void {
        if (this.emitTimer !== undefined) {
            clearTimeout(this.emitTimer);
            this.emitTimer = undefined;
        }
        this.lastEmitAt = Date.now();
        for (const listener of this.listeners) listener();
    }

    /**
     * streaming item 的合帧通知：距上次通知满 STREAM_EMIT_MS 就立刻发，否则攒到计时器到点发
     * （state 已更新，`get()` 永远是最新；只是不每条都惊动 React 整页重渲）。
     */
    private emitCoalesced(): void {
        const wait = STREAM_EMIT_MS - (Date.now() - this.lastEmitAt);
        if (wait <= 0) {
            this.emitNow();
            return;
        }
        if (this.emitTimer !== undefined) return;
        this.emitTimer = setTimeout(() => {
            this.emitTimer = undefined;
            this.emitNow();
        }, wait);
    }

    private apply(event: StreamEvent): void {
        if (event.kind === 'ready') {
            // 每条流都以 ready 开头（首连 / 重连 / 静默流重开 / 主动重开）—— **一律重拉快照**。
            //
            // 为什么首次 ready 也不能省（2026-12-30）：构造时的 load 与流的 attach 是两条并发的
            // RPC，快照完全可能**早于**流建立（服务端 hasChat 查库是异步的，history 先跑完）——
            // 那中间产生的事件（首个 ask / 开头的输出）只存在于重拉的快照里。以前「首次 ready
            // 不重拉」把它们永久丢了：症状就是 ask 卡片不来 / 输出停在半截，刷新才对。
            this.reload();
            return;
        }
        // 在途 reload 期间先记账：快照回来时会在它之后重放（否则被 fromSnapshot 盖掉）
        this.reloadEvents?.push(event);
        const next = applyEvent(this.state, event);
        // 认不出的 frame（含 keepalive 被 mock 漏下来）不产生新对象：别白白惊动订阅者
        if (next === this.state) return;
        this.state = next;
        // 流式增量（逐 delta 的整条 item 更新）合帧通知；其余事件立刻通知
        if (event.kind === 'item' && event.item.status === 'streaming') this.emitCoalesced();
        else this.emitNow();
    }

    /** 箭头方法：surface 可以把 reload 直接当回调传（不解绑 this） */
    reload = (limit?: number): void => {
        const token = ++this.loadToken;
        // 多个 reload 同时在跑时只保留一份缓冲（最早那次开始时建，最新那次落地时消费）
        this.reloadEvents ??= [];
        void this.client
            .load(this.entityId, limit === undefined ? undefined : { limit })
            .then((snapshot) => {
                if (token !== this.loadToken) return;
                const events = this.reloadEvents ?? [];
                this.reloadEvents = undefined;
                let next = fromSnapshot(snapshot);
                // ephemeral 的「重试中」快照里没有：仍在跑的 bot 保留它，免得重连瞬间指示消失
                const retrying = Object.entries(this.state.retrying).filter(([botId]) =>
                    next.speaking.includes(botId),
                );
                if (retrying.length > 0) next = { ...next, retrying: Object.fromEntries(retrying) };
                // 重放：快照落地前到达的事件比快照新（或与快照重复，applyEvent 幂等 / 单调）
                for (const event of events) next = applyEvent(next, event);
                this.emit(next);
            })
            .catch((error: unknown) => {
                if (token !== this.loadToken) return;
                this.reloadEvents = undefined;
                this.emit({ ...this.state, error: messageOf(error) });
            });
    };

    /**
     * 「加载更早的」：**每次把窗口翻一倍**，不是一次全量。
     *
     * 2026-11-26：`limit = 0` 是“全都要”—— 几百兆的会话点一下就回几百兆，
     * JSON.parse + 渲染直接卡死。修了「进房间慢」不该在「看历史」上留一个更大的坑。
     * 翻倍的好处：第一次只多拉一倍（400→800），大多数时候一次就够；真要看全部也能
     * 点到头，而每一次回包都是可控的。
     */
    loadMore = (): void => this.reload(Math.max(400, this.state.items.length * 2));

    /**
     * 全量拉一次（`limit = 0`）。
     *
     * **界面不再用它**（见 `loadMore`）；留着是因为它仍是协议里合法的极值，
     * 调试 / 导出这类“确实要全部”的调用方还有用。别在 UI 上直接调它。
     */
    loadAll = (): void => this.reload(0);

    private post = (command: Command, options: { optimisticRunning?: boolean } = {}): Promise<void> =>
        new Promise((resolve, reject) => {
            const optimistic = options.optimisticRunning !== false;
            const wasRunning = this.state.running;
            // send 会在服务端开一轮，先乐观把 running 抬起（等首条事件或失败再收敛）；
            // cancel / stop 本身不启动任何一轮 —— 不能顺手置 true（否则服务端本来
            // 没在跑、也没有 running 事件可发时，界面永远停在「运行中」= 停止按钮、发不出消息，u174）。
            this.emit(optimistic ? { ...this.state, error: undefined, running: true } : { ...this.state, error: undefined });
            let accepted = false;
            /**
             * 「受理」的口径：POST 返回 200（服务端受理即返，不再挂到整轮结束）、
             * 收到首条事件、或本地主动 abort（那时消息多半已到后端）都算。
             */
            const accept = (): void => {
                if (accepted) return;
                accepted = true;
                resolve();
            };
            this.client
                .post(this.entityId, command, (event) => {
                    accept();
                    this.apply(event);
                })
                // 不在这里置 running=false：谁在说话由服务端的 running 事件决定，
                // 否则多 bot 并行时，先结束的那个会把还在说的那个一起标成空闲
                .catch((error: unknown) => {
                    const message = messageOf(error);
                    // abort 不是故障（例如调用方自己取消了这次请求），别弹错误条，
                    // 也别让 UI 把已经发出去的那句恢复成草稿
                    if (/abort/i.test(message)) {
                        // 还没任何事件就被 abort：乐观 running 也回落（真在跑的话服务端的 running 事件会再说）
                        if (optimistic && !accepted && this.state.running && this.state.speaking.length === 0) {
                            this.emit({ ...this.state, running: wasRunning });
                        }
                        accept();
                        return;
                    }
                    // 没被受理就失败：把乐观抬起的 running 放回去，否则界面停在「运行中」
                    // （发送按钮变成停止按钮、useComposer 也拦住提交）→ 用户发不出消息（u174）。
                    // 只有还是乐观态（speaking 为空）才回落；期间服务端已报过 running 事件则以它为准。
                    const revertOptimistic =
                        optimistic && !accepted && this.state.running && this.state.speaking.length === 0;
                    this.emit({
                        ...this.state,
                        error: message,
                        ...(revertOptimistic ? { running: wasRunning } : {}),
                    });
                    if (!accepted) reject(new Error(message));
                })
                .then(accept);
        });

    /** 运行中也允许发：后端决定它在哪个边界生效（next-step 默认） */
    send = (text: string, attachments?: readonly AttachmentRef[]): Promise<void> => {
        const trimmed = text.trim();
        // 空正文 + 有附件是合法的（贴一张图什么都不打）—— 两样都空才是空消息
        if (trimmed === '' && (attachments === undefined || attachments.length === 0)) return Promise.resolve();
        return this.post({
            kind: 'send',
            text: trimmed,
            ...(attachments === undefined || attachments.length === 0 ? {} : { attachments }),
        });
    };

    /**
     * 上传一份附件（粘贴 / 拖拽 / 选图）。
     *
     * 为什么在「发送之前」就上传：一次可能带几张图，任何一张失败都该在发送前报出来
     * （用户还看得见它、还能重试），而不是发出去之后在气泡里出现一个裂图。
     */
    putAttachment = async (input: {
        name?: string;
        mime?: string;
        bytes: Uint8Array;
        source?: 'paste' | 'drop' | 'pick' | 'tool';
    }): Promise<AttachmentRef> => {
        const client = this.client;
        if (client.putAttachment === undefined) throw new Error('当前后端不支持附件');
        return client.putAttachment(input);
    };

    readAttachment = async (ref: AttachmentRef): Promise<{ base64: string; mime: string }> => {
        const client = this.client;
        if (client.readAttachment === undefined) throw new Error('当前后端不支持附件');
        return client.readAttachment(ref);
    };

    cancel = (): void => {
        void this.post({ kind: 'cancel' }, { optimisticRunning: false }).catch(() => undefined);
    };

    /** 只停某个成员（开会时用）；不传 = 停整个房间 */
    stop = (botId?: string): void => {
        void this.post({ kind: 'cancel', ...(botId === undefined ? {} : { botId }) }, { optimisticRunning: false }).catch(
            () => undefined,
        );
    };
}
