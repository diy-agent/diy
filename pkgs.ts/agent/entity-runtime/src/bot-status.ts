// bot-status.ts —— 「这个 bot 上一轮怎么结束的」的**磁盘侧判据**。
//
// 要两条输入才能判，因为结局事实**故意不带 author**：
//   · 轮级事实（`endItems()` 落的 notice / error）属于「这一轮」而不是「某个 bot」——
//     UI 靠这个区分「bot 说的话」和「这一轮的结局」（见 chat-core/timeline.ts 的注释）。
//     所以它**不会**出现在 `lastItemPerBot`（按 `author.id` 分组）里。
//   · 那个 bot 自己最后一条条目：定住「它最后一轮的 turnId」。
//
// 于是判据是：先按 turnId 关联起来，再看那一轮的**最后一条结局事实** ——
//   · error                     → 失败（带原文）
//   · 那五种 notice              → 截断 / 步数 / 过滤 / 工具悬空 / 中断
//   · 没有结局事实（completed）  → 正常说完
//
// 两个坑（2026-11-26 实数据里都真实发生过，见 `createTurnLookup` 的三道筛）：
//   · 同一轮里占 seq 最大的轮级通知**不是结局**（`job-done`）→ 不能让它在「一条/owner」
//     的投影里把真正的结局遮住；
//   · 机器被杀的那一轮 bot 可能**一个条目都没产出** → 它的 turnId 只能从事实本身拿，
//     拿 bot 最后一条 item 去等号比对永远对不上。
//
// **这条判据不需要新表、新字段**，也不需要把 `turn.end` 从 ephemeral 改成落盘。
// 老数据同样适用（`endItems` 一直带着 turnId 落盘）。
//
// **已知局限（故意不猜）**：进程崩溃 / 被杀的轮次没有收尾条目，最后一条停在中途产出上，
// 这里会判成「正常」—— 磁盘上没有「那一刻进程死了」这个事实。
// 补这个事实的是 `turn_open` 表（轮开始写、收尾删；重启时还留着就补一条 `interrupted`
// notice 再销掉，见 chat.ts 的构造函数）。
// 在跑 / 等回答由内存侧覆盖（`Actor.runningBots` / `pendingAsks`），不在这个文件里判。

import type { BotOutcome, Item } from '@diy-agent/agent';

/**
 * 收尾 notice 的 kind → 结局。
 *
 * 与 `end-reason.ts` 的 `endItemsOf()` 一一对应：那边加一种 notice，这里就要加一行，
 * 否则新结局会被静默读成「正常完成」—— 那正是这套判据要消灭的 bug。
 */
const NOTICE_OUTCOMES: Readonly<Record<string, BotOutcome>> = {
    'max-tokens': 'truncated',
    'max-steps': 'max-steps',
    'content-filter': 'filtered',
    'tool-mismatch': 'tool-mismatch',
    // 看门狗判的超时（2026-11-30 补）：漏了它 = 失联的轮次在状态里读成"正常"
    stalled: 'stalled',
    // 注意：'interrupted' 的两种形态靠 `data.reason` 再分（见 `outcomeOfFact`）——
    // 人按的停 = 事实不是故障；进程中断 = 失败
    interrupted: 'interrupted',
};

/**
 * 「异常/待干预」结局：活没干完、要人响应才消解。
 *
 * 与 protocol `bot-phase.ts` 的 `needs-intervention` 类同一口径（那里是判据真源）——
 * 这里不 import protocol（跨包群边界，见 unit-boundary），所以词表就地列一份。
 */
const INTERVENTION_OUTCOMES: ReadonlySet<BotOutcome> = new Set<BotOutcome>(['max-steps']);

/** 一条**轮级事实**（notice / error）→ 结局；不是结局（chat / tool / 作业通知这类）返回 undefined */
export function outcomeOfFact(item: Item): { outcome: BotOutcome; message?: string } | undefined {
    if (item.type === 'error') return { outcome: 'failed', message: item.data.message };
    if (item.type === 'notice') {
        // 「中断」的两种形态必须分开：人按的停不算故障，进程中断算失败
        if (item.data.kind === 'interrupted' && item.data.reason === 'crashed') {
            return { outcome: 'failed', message: item.data.text };
        }
        const outcome = NOTICE_OUTCOMES[item.data.kind];
        if (outcome !== undefined) return { outcome };
    }
    return undefined;
}

export interface BotLastTurn {
    chatId: string;
    botId: string;
    turnId: string;
    /** 轮次序号（老数据可能没有） */
    turn?: number;
    /**
     * 这条 item 的落盘序号（`entity_items.seq`）。
     *
     * 只用来判「这条轮级事实是不是发生在这条 item **之后**」（见 `createTurnLookup`）：
     * `turn` 缺失的老数据只能靠它。它**不是**给人看的时间，别拿它当 `at` 用。
     */
    seq?: number;
    /** 最后一条 item 的时刻 —— 这一轮最后的动静 */
    at: number;
    outcome: BotOutcome;
    /** `outcome: 'failed'` 时的原文（error 条目的 message） */
    message?: string;
}

/** 一条 item → 它所属 bot 的「最后一轮」；没有 author 的条目（轮级事实、system）返回 undefined */
export function botLastTurnOf(chatId: string, item: Item): BotLastTurn | undefined {
    const botId = item.author?.id;
    if (botId === undefined) return undefined;
    const base = {
        chatId,
        botId,
        turnId: item.turnId,
        at: item.at,
        ...(item.turn === undefined ? {} : { turn: item.turn }),
        ...(item.seq === undefined ? {} : { seq: item.seq }),
    };
    // 带 author 的 error 本身就是结局（`run.failed` 那条）；其余条目要先看轮级事实
    const verdict = outcomeOfFact(item);
    if (verdict !== undefined) {
        return {
            ...base,
            outcome: verdict.outcome,
            ...(verdict.message === undefined ? {} : { message: verdict.message }),
        };
    }
    return { ...base, outcome: 'done' };
}

/**
 * 把「那一轮的轮级事实」套到这个 bot 的结局上（`completed` 没有事实 = 维持「正常」）。
 *
 * 为什么要分两步：事实条目不带 author（它是「这一轮的结局」而不是「某个 bot 说的话」），
 * 所以拿不到 bot 归属 —— 只能由调用方先按 turnId 找到它，再回头盖到对应的那一轮。
 */
export function withTurnFact(turn: BotLastTurn, fact: Item | undefined): BotLastTurn {
    if (fact === undefined) return turn;
    const verdict = outcomeOfFact(fact);
    if (verdict === undefined) return turn;
    return {
        ...turn,
        outcome: verdict.outcome,
        ...(verdict.message === undefined ? {} : { message: verdict.message }),
    };
}

/** `createTurnLookup` 要的**点查**（结构类型：bot-status 不依赖 db） */
export interface TurnFactSource {
    /** 某个 (房间, bot) 的最后一条带 author 的条目 —— 走 `items_author_seq` 的 seek，只读一行（u11 起可异步） */
    lastItemOfBot(chatId: string, botId: string): Item | undefined | Promise<Item | undefined>;
    /** 某个房间里某个归属（botId / turnId）的最后一条轮级事实 —— 走 `items_fact_owner_seq` 的 seek */
    lastFactOfOwner(chatId: string, owner: string): Item | undefined | Promise<Item | undefined>;
    /**
     * 人在这个房间里最后一条 chat 的时刻（epoch ms；没有 = 0）。
     *
     * 只给「待干预结局（max-steps）跨轮保留」的判据用：人在事实之后说过话
     * （「继续」/ 重试 / 任何回答）⇒ 已响应，这条待干预事实消解。
     * 不给 = 不判响应（旧调用方 / 测试桩）。
     */
    lastHumanChatAt?(chatId: string): number | undefined | Promise<number | undefined>;
}

/**
 * 造一个「(房间, bot) → 它最后一轮的结局」查询器。
 *
 * `chat.list`（侧栏红图标）与 `bots.rows`（三级表格）**共用一份** —— 各算一份迟早走散，
 * 用户 2026-11-26 看到的就是“表格说「出错」，侧栏图标却什么事都没有”。
 *
 * 两个来源必须合成：bot 自己最后一条 item 定住「它最后一轮的 turnId」，**结局**在轮级事实里。
 *
 * **点查，不是全表投影**（2026-11-28 改）：早先这里先把两条全表投影（`lastItemPerBot` /
 * `lastFactPerTurn`）算成 Map 再查。那两条 SQL 的分组键是两个 json 表达式，SQLite 只能
 * `SCAN ... USING INDEX` 从头扫到尾 —— 真库 4.3 万条 / 148MB 时**一次 272ms**，而
 * `chat.list` 每次刷新都要它（TTL 5s 还比轮询间隔长不了多少，等于一直在重算）。
 * 改成逐 (房间, bot) 的 seek 后同样的 109 个查询合计 **2.8ms**（实测，96 倍）：
 * 索引 `(entity_id, json_extract(item,'$.author.id'), seq)` 是现成的，
 * `ORDER BY seq DESC LIMIT 1` 只读命中那一行。
 */
export function createTurnLookup(
    source: TurnFactSource,
): (chatId: string, botId: string) => Promise<BotLastTurn | undefined> {
    return async (chatId, botId) => {
        const item = await source.lastItemOfBot(chatId, botId);
        const own = item === undefined ? undefined : botLastTurnOf(chatId, item);
        // 轮级事实（不带 author 的 notice / error）只能单独认领。
        // `owner` = 事实自带的 botId，老数据退回 turnId —— 一轮里 @all 的各 bot 共享 turnId，
        // 只按它查会把 A 的截断盖到 B 头上；两条键的先后见 `factOf`。
        const fact = await factOf({
            botId,
            own,
            find: (owner) => source.lastFactOfOwner(chatId, owner),
            // 人在事实之后发过话（「继续」/ 回答）⇒ 待干预事实消解
            ...(source.lastHumanChatAt === undefined
                ? {}
                : { humanAt: () => source.lastHumanChatAt!(chatId) }),
        });
        // 两种情形「最后一轮」只能由事实自己描述（bot 那一轮没留下任何条目）：
        //   · 从来没说过话（`own` 都没有）；
        //   · 事实属于**另一轮**（机器死在中途，那轮 bot 一个条目都没产出）。
        // 这时 `own` 的 turn / turnId / at 是**上一轮**的，拿它配这一轮的结局会让人看到
        // 「上轮 = 更早那个时刻」，也不该把 turn 8 中断说成 turn 7 的结局。
        const fromFact = own === undefined || (fact?.turnId !== undefined && fact.turnId !== own.turnId);
        if (fact !== undefined && fromFact) return turnOfFact(chatId, botId, fact);
        return own === undefined ? undefined : withTurnFact(own, fact);
    };
}

/**
 * 「这个 bot 最后一轮的结局事实」—— 两条键都试，**顺序是「先精确、后兜底」**：
 *
 *   · `turnId` 键：事实没带 botId 时（老数据 / 作业通知）落在轮名上，只有同轮能认；
 *   · `botId` 键：新数据的结局都带 botId（`end-reason.ts` 的 `who`），最准。
 *
 * 三道筛，任一道不过就当没找到（**继续看下一条键**，不是直接放弃）：
 *
 * 1. **不是结局的轮级通知一律不占位**。`lastFactPerTurn` 每个 owner 只留一条（seq 最大那条），
 *    所以一条 `job-done` 会**把同一个键上真正的结局遮住** —— 2026-11-26 实数据里的 #29
 *    就是这样：同一轮里既有 `job-done`（落在 turnId 键）又有 `interrupted`（落在 botId 键），
 *    先命中的 `job-done` 不是结局，`withTurnFact` 原样返回 done，红图标就没了。
 *    用户当场的原话：「两个任务都是上一轮没跑完，导航条上一个红一个不红」。
 * 2. **同 turnId ⇒ 直接认**（最确定的一条）。（没 turnId 的老数据也认：那时落盘还没带这个字段。）
 * 3. **不同 turnId ⇒ 只认「写在这条 bot 最后一条之后」的那条**。两种情况会走到这里：
 *    · 机器在中途被杀，那一轮 bot 一个条目都没产出（`turn_open` 补的 `interrupted` 是它唯一的痕迹）；
 *    · `lastFactPerTurn` 按 owner 分组，旧轮的 `interrupted` 会以「更新的 seq」留在表里
 *      （它是**启动时**补写的，seq 大但轮次早）—— 那正是 #29 曾经被误报成“出错”的原因
 *      （seq 28915 的 turn-mww2bir6 盖住了后来的 turn 95），所以这里必须比**轮次**，不能比 seq。
 */
async function factOf(input: {
    botId: string;
    own: BotLastTurn | undefined;
    find: (owner: string) => Item | undefined | Promise<Item | undefined>;
    humanAt?: () => number | undefined | Promise<number | undefined>;
}): Promise<Item | undefined> {
    const { botId, own, find } = input;
    const keys = own === undefined ? [botId] : [own.turnId, own.botId];
    /** 人在事实之后发过话（「继续」/ 重试 / 任何回答）⇒ 待干预事实被响应，消解 */
    let humanAt: number | undefined;
    const respondedAfter = async (fact: Item): Promise<boolean> => {
        if (input.humanAt === undefined) return false;
        humanAt ??= (await input.humanAt()) ?? 0;
        return humanAt > fact.at;
    };
    // 跨轮的待干预事实：新轮秒开 / job-done 不许把它盖掉（人没响应就一直是个「问题」，
    // 状态箱 / 红点 / 看门狗都要看得见）。看到本轮或更晚的结局就优先它们。
    let pending: Item | undefined;
    for (const owner of keys) {
        const fact = await find(owner);
        if (fact === undefined) continue;
        // ① 不是结局（job-done 这类）→ 不许占位，看下一条键
        const verdict = outcomeOfFact(fact);
        if (verdict === undefined) continue;
        // 待干预（max-steps）：人已响应 ⇒ 消解，不再认这条；人没响应 ⇒ 跨轮保留
        const intervention = INTERVENTION_OUTCOMES.has(verdict.outcome);
        if (intervention && (await respondedAfter(fact))) continue;
        if (own === undefined) return fact;
        // ② 同轮（或老数据没 turnId 字段）：认
        if (fact.turnId === undefined || fact.turnId === own.turnId) return fact;
        // ③ 不是同一轮：只有更晚的那一轮才可能是他这次没跑完的结局
        if (isLaterThan(fact, own)) return fact;
        // ④ 更早的轮：只有待干预事实留下来（人不响应就不许被后一轮盖掉）
        if (intervention && pending === undefined) pending = fact;
    }
    return pending;
}

/** 这条轮级事实是否发生在 `own` 那一轮**之后**（轮次优先，缺轮次退回落盘顺序） */
function isLaterThan(fact: Item, own: BotLastTurn): boolean {
    if (fact.turn !== undefined && own.turn !== undefined) return fact.turn > own.turn;
    return own.seq !== undefined && fact.seq !== undefined && fact.seq > own.seq;
}

/** 一个**从没说过话**的 bot，只能拿轮级事实当它的「最后一轮」 */
function turnOfFact(chatId: string, botId: string, fact: Item): BotLastTurn {
    const verdict = outcomeOfFact(fact);
    return {
        chatId,
        botId,
        turnId: fact.turnId ?? '',
        at: fact.at,
        ...(fact.turn === undefined ? {} : { turn: fact.turn }),
        ...(fact.seq === undefined ? {} : { seq: fact.seq }),
        outcome: verdict?.outcome ?? 'done',
        ...(verdict?.message === undefined ? {} : { message: verdict.message }),
    };
}

export interface CachedTurnLookupOptions {
    /**
     * 真正查库（cache miss）结束时的耗时回调（毫秒）。
     * 只报发起那一次查询的调用；搭同一份 pending promise 的等待者不报 ——
     * 否则 store 一排队，一群等待者会同时落下上百条同样的慢日志（实测 1130 条 / 33 分钟）。
     */
    onLookupMs?: (ms: number) => void;
    /**
     * TTL 错开（毫秒）：每个键的过期时限 = ttlMs + (hash(key) % staggerMs)，错开区间
     * [ttlMs, ttlMs + staggerMs)。缺省 0 = 所有键同一 TTL 一起过期（旧行为）。
     *
     * 为什么要错开（#309）：一次 `chat.list` / worker 活动投影会一口气缓存上百个 (房间, bot)。
     * 它们 TTL 相同、缓存时刻也几乎相同 → 会在同一毫秒整批到期，下一轮轮询又整批一起
     * 未命中：上百条点查同一瞬间涌进单线程 store-worker 队列，把本来几十微秒的 seek
     * 堵成秒级（生产 `[diy:slow] turnLookup` 一次上百条 0.9~1.6s）。按 key 把到期时刻
     * 错开后，同一波到期被摊成每次漏一小截，不再一次压满 store 队列。
     */
    staggerMs?: number;
}

/** 键 → 稳定的错开偏移（[0, span)）：同一个键每次算一样，好复现 / 好测 */
function staggerOffset(key: string, span: number): number {
    if (span <= 0) return 0;
    let hash = 2166136261;
    for (let i = 0; i < key.length; i += 1) {
        hash ^= key.charCodeAt(i);
        hash = Math.imul(hash, 16777619) >>> 0;
    }
    return hash % span;
}

/**
 * 带 **TTL 缓存**的 turn lookup（2026-11-26 页面卡顿整治；2026-11-28 改成点查缓存）。
 *
 * 为什么要缓存：`bots.rows` 与 `chat.list` 每隔 1.5~6 秒拉一次，三个 agent 在跑时几乎不停。
 * 旧实现缓存的是**整张投影**，一次失效就要重算全表 272ms；现在底层已改成点查（一条 seek），
 * 缓存的是**单个 (房间, bot) 的结果** —— 命中几乎不要钱，未命中也就几十微秒。
 *
 * 为什么不干脆删掉缓存：`chat.list` 一次要问 100 多个 (房间, bot)，命中能省掉大半的语句开销；
 * 而数据粒度本来就是「上一轮的结局」，**5s 的滞后没人看得出来**（在跑 / 等回答是内存态，另有来源）。
 * 为什么不用「seq 变了就失效」：agent 在跑时每秒都在写 item，那样会 100% 命中不了。
 *
 * 默认 5s：比 `POLL_IDLE_MS`(6s) 短一点、比 `POLL_ACTIVE_MS`(2.5s) 长一倍。
 * 到期时刻可按 key 错开（`staggerMs`，见 `CachedTurnLookupOptions`）。
 */
export function createCachedTurnLookup(
    source: TurnFactSource,
    ttlMs: number,
    now: () => number,
    options: CachedTurnLookupOptions = {},
): (chatId: string, botId: string) => Promise<BotLastTurn | undefined> {
    const lookup = createTurnLookup(source);
    const cache = new Map<
        string,
        { at: number; ttl: number; value: Promise<BotLastTurn | undefined>; settled: boolean }
    >();
    /** 条目上限：房间×成员 的量级是百级，上千只可能是房间被删 / id 轮换 —— 到顶就整表丢 */
    const MAX_ENTRIES = 1024;
    return (chatId, botId) => {
        const key = `${chatId}\u0000${botId}`;
        const at = now();
        const hit = cache.get(key);
        // 还在飞（未落定）的一律复用、不看 TTL：
        // 一次慢查（>TTL，比如 store-worker 被排队拖到几秒）如果按 TTL 判过期，
        // 并发调用者会各起一份新查询 —— 越慢重复越多（雪崩），也把日志刷成一片。
        if (hit !== undefined && (!hit.settled || at - hit.at < hit.ttl)) return hit.value;
        const started = performance.now();
        const value = lookup(chatId, botId);
        const ttl = ttlMs + staggerOffset(key, options.staggerMs ?? 0);
        const entry = { at, ttl, value, settled: false };
        void value.then(
            () => {
                entry.settled = true;
                options.onLookupMs?.(performance.now() - started);
            },
            () => {
                entry.settled = true;
                options.onLookupMs?.(performance.now() - started);
            },
        );
        if (cache.size >= MAX_ENTRIES) cache.clear();
        cache.set(key, entry);
        return value;
    };
}

/**
 * 这个结局要不要人动手。
 *
 * `done` 之外全要：截断 / 撞步数 / 工具悬空都说「继续」能接上，过滤要换说法，
 * 失败要人看错误原文。在跑（正常进行中）与等回答（ask）不属于「结局」，另算。
 */
export function needsHuman(outcome: BotOutcome): boolean {
    return outcome !== 'done';
}

/** 一句话说清这个结局（二级弹层 / 三级表格同一套文案，别让两处各写一遍） */
export function outcomeText(outcome: BotOutcome, message?: string): string {
    switch (outcome) {
        case 'done':
            return '正常结束';
        case 'truncated':
            return '被输出上限截断';
        case 'max-steps':
            return '撞到步数上限（没干完，需人干预）';
        case 'filtered':
            return '被内容策略拦截';
        case 'tool-mismatch':
            return '工具结果没回来';
        case 'stalled':
            return '失联（看门狗判超时中止）';
        case 'interrupted':
            return '中断（上一轮没跑完）';
        case 'failed':
            return message === undefined || message === '' ? '运行失败' : `失败：${message}`;
    }
}
