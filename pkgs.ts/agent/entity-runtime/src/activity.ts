// activity.ts —— 「这个 bot 此刻还活着吗」的**唯一判据**（2026-12-07，##46）。
//
// ── 为什么要有它 ──
//
// 原先的判断是 `flow_step_runs.updated_at` 超过 5 分钟就算卡住。那个字段只在 `launch()`
// 写一次、之后永不刷新 —— 于是「开跑 5 分钟」就等于「卡住 5 分钟」：
// 实测 fl-01a2457a 的 bot 从 17:13 干到 23:01（300+ 条消息、107 次工具调用），
// 却在 17:19:09 被判「5 分钟没动静」，判死之后还白跑 28 分钟。
//
// 改过一版又踩了第二个坑：拿「房间最后一条落库条目」当心跳。它比 `updated_at` 好，
// 但**只跑工具的 bot 不出条目** —— 顺序调工具时条目落在 `trace` 作用域、完成才落库，
// 中途一条都没有。于是「在干活」和「没动静」在磁盘上长得一样（这次 fl-01a25142 就是这么死的）。
//
// 所以判据改成读 **bot 的真实活动**，并且分成三档优先级：
//   ① 房间还在忙（session 正在跑一轮）→ **绝不判死**。这是最强证据：有人在干活。
//   ② 内存里的活动轨（`ActivityTracker`）：轮次开始 / 模型请求 / 工具调用 / 条目，都算。
//      ——覆盖「两次轮次之间那一瞬不忙」「只跑工具不出条目」这两种缝。
//   ③ 落库条目的时刻：进程重启后内存轨是空的，只能靠它兜底。
//
// 判据只写在这里（不 import room / db / flow）：UI、看门狗、单测共用同一份 —— 三处各写一遍
// 就注定了会漂，这次的两个 bug 全是「判据有两份」的直接后果。

/** 活动来源。给人看的说法见 `ACTIVITY_SOURCE_TEXT`（界面显示「上次活动 · 工具调用」）。 */
export type ActivitySource =
    /** 模型请求（轮次开始 / 首包 / 重试等待 / 轮次结束） */
    | 'request'
    /** 工具调用（起手就算：长跑工具中途不产出条目，起手那一刻是它唯一的痕迹） */
    | 'tool'
    /** 房间条目（人说的话、结论、通知…） */
    | 'item'
    /** 轮次开始（单独一档：界面要说「刚开始跑」而不是「刚发了个请求」） */
    | 'turn';

/** 来源 → 人话（界面 / 判死原因共用，别再各写一份） */
export const ACTIVITY_SOURCE_TEXT: Record<ActivitySource, string> = {
    request: '模型请求',
    tool: '工具调用',
    item: '条目',
    turn: '轮次',
};

/** 条目类型 → 人话（判死原因里「最后一次活动是 2 分钟前的条目（发言）」） */
const ITEM_TYPE_TEXT: Record<string, string> = {
    chat: '发言',
    notice: '通知',
    error: '错误',
    reasoning: '推理',
    greeting: '问候',
};

/** 一次活动的记录 */
export interface BotActivity {
    /** 毫秒时间戳 */
    readonly at: number;
    readonly source: ActivitySource;
    /** 一小句补充（工具名 / 条目类型 / 第几轮），可缺 */
    readonly detail?: string;
}

/**
 * 活动轨：只记「最近一次」，单调前进。
 *
 * 为什么不是数组：判死只问「最近一次是什么时候」，历史留着只会让人误以为它在做分析。
 * 真要查历史，会话日志（`session-journal.ts`）与条目表里都有，不该在这儿抄第二份。
 */
export class ActivityTracker {
    private last: BotActivity | undefined;

    /**
     * 记一次活动。`at` 比已记的**更早**就不写 —— 活动轨是单向的，
     * 迟到的旧事实（异步回填、时钟跳变）不该把「刚动过」改回「很久没动」。
     *
     * 同一毫秒允许覆盖：那时后来的那条往往更具体（`item` → `tool:bash`），
     * 而丢掉它会让界面停在「条目」而不是「工具调用」。
     */
    touch(source: ActivitySource, input: { at?: number; detail?: string } = {}): void {
        const at = input.at ?? Date.now();
        if (!Number.isFinite(at) || at <= 0) return;
        if (this.last !== undefined && at < this.last.at) return;
        this.last = {
            at,
            source,
            ...(input.detail === undefined || input.detail === '' ? {} : { detail: input.detail }),
        };
    }

    /** 最近一次活动（没有 = 这条会话还没动过） */
    mark(): BotActivity | undefined {
        return this.last;
    }

    /** 换人 / 重建会话时清空 */
    reset(): void {
        this.last = undefined;
    }
}

/**
 * 活动轨的**实例级注册表**：`(房间, bot) → 最近一次活动`。
 *
 * 为什么不在 `BotRuntime` 里存一份：actor 会被重建（`refreshRoom`、成员变更、
 * 长跑房间清账），一重建内存轨就归零 ⇒ 正在跑的那一轮立刻变得「没有任何活动」，
 * 恰好是判死要防的那种误判。放到模块级之后，谁重建 actor 都不影响事实本身。
 *
 * 边界（故意的）：**进程重启就空了**。那时由 `judgeStall` 的第三档（落库条目时刻）兜底。
 */
const registry = new Map<string, ActivityTracker>();

function keyOf(chatId: string, botId: string): string {
    return `${chatId}\u0000${botId}`;
}

/** 记一次活动（房间 / session 侧的唯一写法） */
export function touchActivity(
    chatId: string,
    botId: string,
    source: ActivitySource,
    input: { at?: number; detail?: string } = {},
): void {
    const key = keyOf(chatId, botId);
    let tracker = registry.get(key);
    if (tracker === undefined) {
        tracker = new ActivityTracker();
        registry.set(key, tracker);
    }
    tracker.touch(source, input);
}

/** 某个成员最近一次活动（没动过 / 重启后 = undefined） */
export function activityOf(chatId: string, botId: string): BotActivity | undefined {
    return registry.get(keyOf(chatId, botId))?.mark();
}

/** 房间被删 / 成员退掉时清掉（否则注册表只增不减） */
export function forgetActivity(chatId: string, botId?: string): void {
    if (botId !== undefined) {
        registry.delete(keyOf(chatId, botId));
        return;
    }
    const prefix = `${chatId}\u0000`;
    for (const key of [...registry.keys()]) {
        if (key.startsWith(prefix)) registry.delete(key);
    }
}

/**
 * 一个 session 出口事件 → 它对心跳的贡献（`undefined` = 这个事件不算活动）。
 *
 * 判据住在这里而不是 room 的 `switch` 里：那边是一个 200 行的 `switch`，
 * 在里面加一行“算不算心跳”只能靠人记得（而这次两个 bug 恰好都是“漏了一类活动”）。
 * 抽成纯函数之后，「只跑工具算不算」「busy 算不算」直接就能单测。
 *
 * 不算活动的那几类：
 *   · `busy` —— 它只是“在跑名单变了”的副本通知，不包含时间信息（开跑那一刻已经算过 `turn`）；
 *   · `delivery` —— 投递状态（pending / working / delivered），是消息分发而不是“干了活”；
 *   · `compact` —— 压缩自己的耗时由 `progress` 管，这里算进去会把“压了多久”当“干了多少活”。
 *
 * 算的那几类：条目（人的话 / 结论 / 工具结果）→ `item`；轮次开始 → `turn`；
 * 进度事实（含“此刻在等什么”：模型流 / 工具）→ `request` 或 `tool`。
 */
export function activitySourceOf(event: {
    type: string;
    /*
     * `data` 用 `unknown` 而不是 `{ name?: string }`：`Item` 是个判别式联合，
     * 各分支的 `data` 形状完全不同（`chat` 是 `{text, attachments}`、`tool` 是 `{name, args}`）。
     * 写成一个具体形状会让整个 `SessionEvent` 传不进来（TS2345），而这函数的职责
     * 只是「从这个事件里抠出工具名」，没资格要求条目长什么样。
     */
    item?: { type?: string; data?: unknown };
    awaiting?: string;
}): { source: ActivitySource; detail?: string } | undefined {
    switch (event.type) {
        case 'item': {
            const type = event.item?.type ?? 'unknown';
            // 工具条目带工具名（判死原因里写「最后一次活动是 2 分钟前的工具调用（bash）」）
            const name = type === 'tool' ? toolNameOf(event.item?.data) : undefined;
            if (name !== undefined) return { source: 'item', detail: `工具 ${name}` };
            return { source: 'item', detail: ITEM_TYPE_TEXT[type] ?? type };
        }
        case 'turn.start':
            return { source: 'turn' };
        case 'turn.end':
            return { source: 'turn', detail: '结束' };
        case 'progress': {
            /*
             * `progress` 是**唯一**能看见「正在调工具」的通道：
             * 工具条目还在 `trace` 作用域里、没完成不落库，模型流 meanwhile 一字不出。
             * 所以「只跑工具不出条目」那个 bug 靠它撑住 —— 这是本单最关键的一行。
             */
            const awaiting = event.awaiting ?? '';
            if (awaiting.startsWith('tool:')) return { source: 'tool', detail: awaiting.slice('tool:'.length) };
            if (awaiting === 'compact') return undefined;
            return { source: 'request', detail: awaiting === '' ? undefined : awaiting };
        }
        case 'retry':
            return { source: 'request', detail: '重试' };
        case 'error':
            return { source: 'item', detail: '错误' };
        default:
            return undefined;
    }
}

/** 从工具条目的 `data` 里抠出工具名（形状不对就当没有，不抛） */
function toolNameOf(data: unknown): string | undefined {
    if (typeof data !== 'object' || data === null) return undefined;
    const name = (data as { name?: unknown }).name;
    return typeof name === 'string' && name !== '' ? name : undefined;
}

export interface StallInput {
    /** 现在（毫秒）；测试里给假时钟 */
    now: number;
    /** 房间现在有人在干活（任一 session 在跑）—— 有它就**绝不**判死 */
    busy: boolean;
    /** 这一步什么时候开跑的：计时下限（活动轨 / 条目都是「之后」的事） */
    startedAt: number;
    /** bot 的真实活动（内存轨；重启后是 undefined） */
    activity?: BotActivity | undefined;
    /** 房间最后一条落库条目的时刻（重启后仍有） */
    lastItemAt?: number | undefined;
    /** 多久没动静算卡住 */
    stallMs: number;
}

export interface StallVerdict {
    /** 判不判死 */
    readonly stale: boolean;
    /** 计时起点用了哪一刻（诊断 / 界面用：为什么现在才判 / 为什么还不判） */
    readonly since: number;
    /** 现在离计时起点多久（毫秒，恒 ≥ 0） */
    readonly waitedMs: number;
    /** 最后一次活动是哪次（没有任何活动 = undefined） */
    readonly last: BotActivity | undefined;
    /** 判死的人话原因（不判死时没有） */
    readonly reason?: string;
}

/**
 * 判这一次执行是不是**真的**停了。
 *
 * 三条规则，顺序不能换：
 *   1. 房间还在忙 → 不判死（哪怕活动轨很旧：长跑工具中途本来就没有新条目）；
 *   2. 计时起点 = max(开跑时刻, 内存活动, 落库条目) —— 取**最新**的那个证据
 *      （取最旧会重演「开跑 10 分钟就判死」）；
 *   3. 超过 `stallMs` 才判死。
 *
 * 注意 2 的必要性：只取 `startedAt` 等于「开多久判多久」；只取活动轨会在进程重启后
 * （内存轨为空）立刻判死所有在跑的 run —— 那正是这次要修的病。
 */
export function judgeStall(input: StallInput): StallVerdict {
    const since = Math.max(input.startedAt, input.activity?.at ?? 0, input.lastItemAt ?? 0);
    const waitedMs = Math.max(0, input.now - since);
    const last = input.activity;
    const base = { since, waitedMs, last };
    if (input.busy) return { ...base, stale: false };
    if (waitedMs <= input.stallMs) return { ...base, stale: false };
    return { ...base, stale: true, reason: stallReasonText({ last, waitedMs, stallMs: input.stallMs }) };
}

/** 「多久」的人话（判死原因里用；粒度到分钟就够，秒级会让人以为这是个精确的诊断） */
export function waitedText(ms: number): string {
    if (ms < 60_000) return `${String(Math.max(1, Math.round(ms / 1000)))} 秒`;
    const minutes = Math.round(ms / 60_000);
    if (minutes < 60) return `${String(minutes)} 分钟`;
    const hours = Math.round(minutes / 60);
    return `${String(hours)} 小时`;
}

/**
 * 判死原因：**必须写清最后一次活动是什么、多久前**（用户 2026-12-07：
 * 「一眼要能看出是没开始、还是跑着跑着没了」）。只写「没有执行主体了」等于让人回去猜。
 */
export function stallReasonText(input: {
    last: BotActivity | undefined;
    waitedMs: number;
    stallMs: number;
}): string {
    const waited = waitedText(input.waitedMs);
    const window = waitedText(input.stallMs);
    if (input.last === undefined) {
        return (
            `这一步没有任何执行主体，也没有留下任何活动记录（已等 ${waited}，判定窗口 ${window}）` +
            '· 通常是进程重启，或指令根本没送到 bot'
        );
    }
    const source = ACTIVITY_SOURCE_TEXT[input.last.source];
    const detail = input.last.detail === undefined ? '' : `（${input.last.detail}）`;
    return (
        `这一步没有执行主体了：最后一次活动是 ${waited}前的${source}${detail}，` +
        `之后 ${window} 窗口内没有任何动静 · 通常是进程重启，或这一轮结束了但没交结论`
    );
}
