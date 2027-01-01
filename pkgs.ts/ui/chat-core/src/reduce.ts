// reduce.ts —— 纯函数：StreamEvent → 状态。UI 与 surface 都不自己拼消息。

import { normalizeAskRequest } from '@diy-agent/protocol';

import type { BotProgress } from './progress';
import type { ProgressStage } from './types';
import type { TurnSettlement } from './timeline';
import type { AnsweredAsk, AskRequest, Delivery, Item, StreamEvent } from './types';

export interface ConversationState {
    items: Item[];
    /**
     * 服务端只给了**最近一截**（上面还有更早的没加载）：界面据此显示「加载更早的 N 条」。
     *
     * 背景（2026-11-26 实测）：6000+ 条的房间里全量 `chat.history` 回包 5.7 MB，
     * JSON.parse + 渲染就是 2~5 秒的长任务；现在默认只发最近 400 条。
     */
    truncated?: boolean;
    /** 这个房间一共有多少条 item（配合 `truncated` 说“上面还有多少”） */
    totalItems?: number;
    deliveries: Delivery[];
    /** 正在等用户回答的提问 */
    asks: AskRequest[];
    /** 已经有结局的提问（最近若干条）：卡片留在时间线上显示已选状态 */
    answered: AnsweredAsk[];
    seq: number;
    error?: string;
    /** 有成员正在跑（surface 用它显示停止按钮） */
    running: boolean;
    /** 正在说话的成员 id（房间广播，按成员顺序） */
    speaking: string[];
    /**
     * 各轮的时间与结局（`turnId\u0000botId` → 事实）。消息头写开始时刻、底部行写
     * 「已用 / 结算」，两者读的都是它。
     *
     * 运行中的轮只有 `startedAt`（来自 `turn.start` 或快照的 `runningTurns`），
     * 收尾时随 `turn.end` 补齐 `endedAt` / `usage` / `reason`。
     *
     * 会不会无限长大：每轮一条，与「这次连接里跑过多少轮」同阶；刷新即清。
     */
    turns: Record<string, TurnSettlement>;
    /**
     * 每个成员此刻的进展（`progress` 事件给的事实：在等谁 / 多久没动 / 有无心跳）。
     *
     * ephemeral：快照里没有。刷新后最多 5 秒就会被下一条 tick 刷回来；
     * 那一小段空白里 UI 退回旧的「执行中 Ns」（条目的 at 还在），不会更差。
     */
    progress: Record<string, BotProgress>;
    /**
     * 每个成员此刻的重试（`retry` 事件给的事实：第几次 / 为什么 / 还要等多久）。
     *
     * 与 `progress` 同样是 ephemeral（快照里没有）：它是「我马上再来」的宣告，不是历史。
     * 收尾（`turn.end`）时清掉 —— 那一行「重试中」必须跟着这一轮一起消失，
     * 否则「还在重试」会挂在一条已经失败的轮子下面，比不显示更误导。
     */
    retrying: Record<string, TurnRetryState>;
}

/** 客户端版的重试事实（比协议事件多一个 `at` = 收到时刻，用来自走倒计时） */
export interface TurnRetryState {
    attempt: number;
    max: number;
    code: string;
    reason: string;
    delayMs: number;
    /** 服务端发出的时刻（epoch ms）；客户端拿 `Date.now()` 减它算「还剩几秒」 */
    at: number;
}

export function emptyState(): ConversationState {
    return {
        items: [],
        deliveries: [],
        asks: [],
        answered: [],
        seq: 0,
        running: false,
        speaking: [],
        turns: {},
        progress: {},
        retrying: {},
    };
}

const STATUS_RANK: Record<Item['status'], number> = { pending: 0, streaming: 1, done: 2, failed: 2 };

/** 两条流（post 的 + 常驻的）都往这里送，乱序时别让旧事件把新状态回滚 */
function isStale(current: Item, next: Item): boolean {
    const currentRank = STATUS_RANK[current.status];
    const nextRank = STATUS_RANK[next.status];
    // 在途 → 终态/在途（档位**升高**）：这份更新一定比当前新，**不比内容长度**。
    // 大工具输出在 done 时会被外置（不带 result、只有 output.preview），比在途流式
    // 累加的 result 短 —— 按长度判「旧」会把 done 丢掉 → 工具条目永远停在 streaming →
    // 整条回复 entry.streaming=true → 轮次早已结束、消息尾部光标仍常闪（2027-01-01 用户报）。
    if (nextRank > currentRank) return false;
    if (nextRank < currentRank) return true;
    // 同一档才按内容长度判旧（防两条流乱序、旧快照回滚新内容）
    if (current.type === 'chat' && next.type === 'chat' && next.data.text.length < current.data.text.length)
        return true;
    if (
        current.type === 'reasoning' &&
        next.type === 'reasoning' &&
        next.data.text.length < current.data.text.length
    )
        return true;
    if (current.type === 'tool' && next.type === 'tool') {
        const currentLen = typeof current.data.result === 'string' ? current.data.result.length : 0;
        const nextLen = typeof next.data.result === 'string' ? next.data.result.length : 0;
        if (nextLen < currentLen) return true;
    }
    return false;
}

/** 投递状态单调：pending → working → delivered / failed / cancelled（终态不回退到在途态） */
const DELIVERY_RANK: Record<Delivery['state'], number> = {
    pending: 0,
    working: 1,
    delivered: 2,
    failed: 2,
    cancelled: 2,
};

function sortItems(items: Item[]): Item[] {
    return [...items].sort((a, b) => (a.turn ?? 0) - (b.turn ?? 0) || (a.order ?? a.seq) - (b.order ?? b.seq));
}

export function applyEvent(state: ConversationState, event: StreamEvent): ConversationState {
    switch (event.kind) {
        case 'item': {
            const item = event.item;
            const index = state.items.findIndex((existing) => existing.id === item.id);
            if (index >= 0 && isStale(state.items[index]!, item)) {
                return { ...state, seq: Math.max(state.seq, item.seq) };
            }
            const items =
                index < 0
                    ? [...state.items, item]
                    : state.items.map((existing) => (existing.id === item.id ? item : existing));
            const next = sortItems(items);
            return {
                ...state,
                items: next,
                seq: Math.max(state.seq, item.seq),
                // running 只认服务端的 running 事件：从 item 推会出错 ——
                // A 收尾的最后一条 item 一到就算 false，而 B 还在说 → 停止按钮会闪。
                // （快照初值在 fromSnapshot 里单独推一次，之后以事件为准。）
            };
        }
        case 'delivery': {
            const delivery = event.delivery;
            const index = state.deliveries.findIndex(
                (existing) => existing.messageId === delivery.messageId && existing.botId === delivery.botId,
            );
            if (index >= 0) {
                const current = state.deliveries[index]!;
                // 快照 / 事件重放时迟到的旧投递状态不能把终态回滚成在途
                if (DELIVERY_RANK[delivery.state] < DELIVERY_RANK[current.state]) return state;
            }
            const deliveries =
                index < 0
                    ? [...state.deliveries, delivery]
                    : state.deliveries.map((existing) =>
                          existing.messageId === delivery.messageId && existing.botId === delivery.botId
                              ? delivery
                              : existing,
                      );
            return { ...state, deliveries };
        }
        case 'running':
            return { ...state, speaking: event.botIds, running: event.botIds.length > 0 };
        case 'progress':
            return {
                ...state,
                progress: {
                    ...state.progress,
                    [event.botId]: {
                        awaiting: event.awaiting,
                        ...(event.step === undefined ? {} : { step: event.step }),
                        ...(event.toolStartedAt === undefined ? {} : { toolStartedAt: event.toolStartedAt }),
                        idleMs: event.idleMs,
                        // 客户端收到时刻：自走从这里起算（不用服务端时钟）
                        at: Date.now(),
                        alive: event.alive,
                        stage: event.stage,
                    },
                },
            };
        case 'retry':
            // 「第 2/5 次重试 · 上游限流 · 4s 后」——按 **bot** 存（不按轮）：
            // 一个成员同一时刻只有一轮在跑，而 UI 只知道「这个成员在重试」。
            // 覆盖式写入：下一次重试的 attempt 更大，天然是「最新那条」。
            return {
                ...state,
                retrying: {
                    ...state.retrying,
                    [event.botId]: {
                        attempt: event.attempt,
                        max: event.max,
                        code: event.code,
                        reason: event.reason,
                        delayMs: event.delayMs,
                        // **客户端收到时刻**，不是服务端的 `event.at`：倒计时用本地时钟算，
                        // 与服务端差几百毫秒会让「还要等 4s」跳一下（与 progress 同一条纪律）
                        at: Date.now(),
                    },
                },
            };
        case 'turn.start':
            // 开轮：先只记开始时刻。消息头与「已用 Ns」立刻有值，不必等第一条内容。
            // key 必须带 botId：同一轮里多个 bot 各跑各的，只按 turnId 存会互相覆盖。
            return {
                ...state,
                turns: {
                    ...state.turns,
                    [`${event.turnId}\u0000${event.botId}`]: {
                        ...state.turns[`${event.turnId}\u0000${event.botId}`],
                        startedAt: event.startedAt,
                    },
                },
            };
        case 'turn.usage': {
            // 进行中的轮：服务端每步推一次用量（同一份事实也落了 journal，刷新后由结算行补齐）。
            // 已经收尾的轮不再接受 —— 晚到的 usage 事件不能把终值改小（那是回退，比不显示更糟）。
            const key = `${event.turnId}\u0000${event.botId}`;
            const current = state.turns[key];
            if (current?.endedAt !== undefined) return state;
            return {
                ...state,
                turns: {
                    ...state.turns,
                    [key]: {
                        ...current,
                        usage: event.running.usage,
                        ...(event.running.cost === undefined ? {} : { cost: event.running.cost }),
                        // 模型名跟着最新那一步走：换过模型的轮次，实时那一行也要对得上。
                        // 空串（房间没选模型且数据根也没有缺省）不覆盖已有值，免得把轮末将写的模型名冲掉。
                        ...(event.modelKey === '' ? {} : { modelKey: event.modelKey }),
                    },
                },
            };
        }
        case 'turn.end': {
            // 收尾后这一轮的进展事实就作废（不清的话，下一轮开始前 indicator 会闪一下旧文案）
            const progress = { ...state.progress };
            delete progress[event.botId];
            // 「重试中」也一起收：「还在重试」挂在一条已经失败的轮子下面是最误导的形态
            const retrying = { ...state.retrying };
            delete retrying[event.botId];
            const key = `${event.turnId}\u0000${event.botId}`;
            return {
                ...state,
                progress,
                retrying,
                turns: {
                    ...state.turns,
                    [key]: {
                        ...state.turns[key],
                        // 服务端给的开始时刻优先；老服务端没给就沿用 turn.start 那个
                        ...(event.startedAt === undefined ? {} : { startedAt: event.startedAt }),
                        ...(event.endedAt === undefined ? {} : { endedAt: event.endedAt }),
                        ...(event.usage === undefined ? {} : { usage: event.usage }),
                        ...(event.modelKey === undefined ? {} : { modelKey: event.modelKey }),
                        ...(event.cost === undefined ? {} : { cost: event.cost }),
                        ...(event.pricing === undefined ? {} : { pricing: event.pricing }),
                        ...(event.toolCalls === undefined ? {} : { toolCalls: event.toolCalls }),
                        ...(event.retries === undefined ? {} : { retries: event.retries }),
                        reason: event.reason,
                    },
                },
            };
        }
        case 'ask': {
            const exists = state.asks.some((entry) => entry.askId === event.request.askId);
            const asks = exists ? state.asks : [...state.asks, event.request];
            return { ...state, asks };
        }
        case 'ask.answered': {
            // 卡片不消失：搬进 answered，界面把它渲染成「已选」的只读状态。
            // request 只能从已知的 pending 里找（事件只带 askId）；找不到就只删 ——
            // 刷新时由快照里的 answeredAsks 补齐，不会永久丢。
            // 已经不在 pending 里（快照已收走 / 幂等重放）：不改状态对象，别白白惊动订阅者。
            const request = state.asks.find((entry) => entry.askId === event.askId);
            if (request === undefined) return state;
            const answers: AnsweredAsk[] = [
                ...state.answered,
                {
                    request,
                    ...(event.answer === undefined ? {} : { answer: event.answer }),
                    ...(event.cancelled === true ? { cancelled: true } : {}),
                    ...(event.expired === true ? { expired: true } : {}),
                    ...(event.reason === undefined ? {} : { reason: event.reason }),
                    at: Date.now(),
                },
            ];
            return { ...state, asks: state.asks.filter((entry) => entry.askId !== event.askId), answered: answers };
        }
        case 'error':
            return { ...state, error: event.message, running: false };
        case 'done':
            return { ...state, running: false, speaking: [], progress: {} };
        default:
            return state;
    }
}

function normalizeRequests(asks: readonly AskRequest[] | undefined): AskRequest[] {
    return (asks ?? []).flatMap((entry) => normalizeAskRequest(entry) ?? []);
}

/** 历史快照 → 初始状态（按 seq 去重，刷新/重放同一入口） */
export function fromSnapshot(snapshot: {
    items: Item[];
    deliveries: Delivery[];
    asks?: AskRequest[];
    answeredAsks?: AnsweredAsk[];
    speaking?: string[];
    runningTurns?: Array<{ botId: string; turnId: string; startedAt: number }>;
    /**
     * 快照那一刻的进展事实（在跑的那几轮「此刻在干什么」）。
     *
     * 以前这里是空的，理由写着「刷完等第一条 tick（≤5s）再回来」—— 但 tick 只在**事实变了**
     * 时才发（2026-12-13 实测）：一个跑了 13 分钟的轮次在你打开页面后可能一分钟都不变，
     * 界面就一直以为「没有进展」，退化成「疑似卡住」。现在随快照一起给。
     */
    progress?: Array<{
        botId: string;
        turnId: string;
        awaiting: string;
        step?: number;
        toolStartedAt?: number;
        idleMs: number;
        alive: boolean;
        stage: ProgressStage;
    }>;
    /**
     * 跑过的每一轮的结算事实（服务端落盘那份）。
     *
     * 不填这个的后果是：刷新后历史轮次没有 `endedAt` → `turnSettleOf` 返 undefined →
     * `TurnFooter` 整行不渲染（时长 / tokens / 步数全没）。
     */
    turnSettlements?: Array<{
        botId: string;
        turnId: string;
        turn: number;
        startedAt?: number;
        endedAt: number;
        usage?: TurnSettlement['usage'];
        /** 实际用的模型（2026-12-05）：消息头显示它，老数据没有 */
        modelKey?: string;
        cost?: number;
        pricing?: TurnSettlement['pricing'];
        toolCalls?: number;
        reason?: TurnSettlement['reason'];
        /** 这一轮重试了几次（2026-12-06）：结算行说「重试 N 次」、失败卡列原因 */
        retries?: TurnSettlement['retries'];
    }>;
    /** 这个房间一共多少条（分页提示用；缺省 = 老服务端 / 已全量） */
    totalItems?: number;
    /** 服务端只给了最近一截（`items` 不是从第一条开始） */
    truncated?: boolean;
}): ConversationState {
    // 同 id 只留最新一条（append-only 更新：重跑的 item 会以新 seq 再写一遍）
    const latest = new Map<string, Item>();
    for (const item of snapshot.items) {
        const existing = latest.get(item.id);
        if (existing === undefined || item.seq >= existing.seq) latest.set(item.id, item);
    }
    const items = sortItems([...latest.values()]);
    // 谁在跑：**优先服务端事实**（`Snapshot.speaking`，与运行中广播同源）。
    //
    // 为什么不再只靠倒推：一轮卡在等上游首个字时没有任何流式条目 —— 刷新后倒推出
    // 空列表，于是没有「正在说话…」、也没有停止按钮，用户看不出它在跑、更停不掉
    // （2026-11-23 实测）。倒推只留给老服务端（快照不带 speaking）当兜底。
    const speaking =
        snapshot.speaking ??
        [...new Set(items.filter((item) => item.status === 'streaming').map((item) => item.author?.id ?? ''))].filter(
            (id) => id !== '',
        );
    return {
        items,
        // 分页元信息：界面靠它说“上面还有更早的”，用户点一下才全量拉（`reload(0)`）
        ...(snapshot.totalItems === undefined ? {} : { totalItems: snapshot.totalItems }),
        ...(snapshot.truncated === true ? { truncated: true } : {}),
        deliveries: snapshot.deliveries,
        // 快照里的卡片可能是旧形状（一批问题之前是"一个问题"）：不归一则刷新后渲不出来，
        // 而它们正是用户回头核对"当时我选了哪个"的唯一线索
        asks: normalizeRequests(snapshot.asks),
        answered: (snapshot.answeredAsks ?? []).flatMap((entry) => {
            const request = normalizeAskRequest(entry.request);
            return request === undefined ? [] : [{ ...entry, request }];
        }),
        seq: Math.max(0, ...snapshot.items.map((item) => item.seq)),
        running: speaking.length > 0,
        speaking,
        // 刷新后 `turn.start` / `turn.end` 都丢了，所以 turns 有**两个**来源：
        //   ① `turnSettlements` —— 服务端落盘的每一轮的账（耗时 / tokens / 步数 / 怎么结束的）：
        //      结算行靠它。**这就是 11-27 用户报「轮次下的时间 / 汇总 / token 都没了」的根因**：
        //      之前这里只填 ②，正常完成的轮次一条 notice 都不落（`endFooterOf(completed)`
        //      返 undefined），于是历史轮次整行空。
        //   ② `runningTurns` —— 在跑的那几轮只有开始时刻（它们还没有账）。
        // 先后：② 覆盖 ①（在跑的轮若有旧账，以「现在这轮」为准）。
        turns: {
            ...Object.fromEntries(
                (snapshot.turnSettlements ?? []).map((fact) => [
                    `${fact.turnId}\u0000${fact.botId}`,
                    {
                        ...(fact.startedAt === undefined ? {} : { startedAt: fact.startedAt }),
                        endedAt: fact.endedAt,
                        ...(fact.usage === undefined ? {} : { usage: fact.usage }),
                        ...(fact.modelKey === undefined ? {} : { modelKey: fact.modelKey }),
                        ...(fact.cost === undefined ? {} : { cost: fact.cost }),
                        ...(fact.pricing === undefined ? {} : { pricing: fact.pricing }),
                        ...(fact.toolCalls === undefined ? {} : { toolCalls: fact.toolCalls }),
                        ...(fact.retries === undefined ? {} : { retries: fact.retries }),
                        ...(fact.reason === undefined ? {} : { reason: fact.reason }),
                    } satisfies TurnSettlement,
                ]),
            ),
            ...Object.fromEntries(
                (snapshot.runningTurns ?? []).map((turn) => [
                    `${turn.turnId}\u0000${turn.botId}`,
                    { startedAt: turn.startedAt } satisfies TurnSettlement,
                ]),
            ),
        },
        // 进展事实随快照一起给（上面 `progress` 的注释）：新开页面 / 重连也有「此刻在干什么」
        progress: Object.fromEntries(
            (snapshot.progress ?? []).map((row) => [
                row.botId,
                {
                    awaiting: row.awaiting,
                    ...(row.step === undefined ? {} : { step: row.step }),
                    ...(row.toolStartedAt === undefined ? {} : { toolStartedAt: row.toolStartedAt }),
                    idleMs: row.idleMs,
                    // 收到时刻：本地自走从这里起算（服务端时钟不可比）
                    at: Date.now(),
                    alive: row.alive,
                    stage: row.stage,
                } satisfies BotProgress,
            ]),
        ),
        // 重试更是一次性宣告：刷新后要么它还活着（下一次 retry 事件会到）、要么已经结束
        retrying: {},
    };
}
