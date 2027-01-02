// timeline.ts —— Item[] → 时间线（唯一分组逻辑，两个 surface 共用）。
//
// 为什么要这一层：Item 是**事件级**的（一条文本、一次工具调用各一条），而 UI 需要的是
// "一条回复"。分组规则只有一条：
//
//   **一条回复 = 同一 (turnId, author) 的全部条目，合成一个整体。**
//
// 位置在**创建时**确定 —— 这个 bot 在这一轮的第一个条目出现的位置 —— 之后只往这个整体
// 里追加，永不移出、永不重排。所以同一个 bot 在同一轮里最多一条 assistant 条目：别的
// bot 的话或通知落在它这段回复的时间跨度中间，会显示在它**后面**，不会把它切成两段。
//
// 这是有意的取舍：**位置稳定优先于时间精确**。反过来做（允许切段）的话，每条被打断的
// 回复都要靠"上一条是不是同一个 bot"去重建相邻性；而这条判据一旦在重排 / 分页 /
// 窗口截断里失手，对话就成为交错的碎片 —— 那个状态没有正确答案，只能靠 #n 编号和
// "继续段"标志去粘，粘不回去就骗人。
//
// 展示顺序必须用 `order`（条目**出现**的时刻），不能用 `seq`（条目**落库**的时刻）：
// 两者只在"条目生成即落库"时才一致，`ask` 这类长时间挂起的条目 order 早、seq 晚，
// 按 seq 排会让提问卡片跑到它引发的那串回答**下面**（插话、通知跟着错位）。
//
// 由此得出 part / entry 的判据（`error` 和 `notice` 就靠这一条分）：**谁拥有它。**
// 有 `author` 的事实属于那个 bot 的回复 —— 它是 part，按时间插进回复里面
// （例如这个 bot 自己的 `run.failed`）；没有 `author` 的事实属于这一轮（`endItems()`
// 落下来的结局）—— 它是独立条目。`notice` 从不带 author，所以**永远成条**；
// 不是漏了，是它没有主人。
//
// surface 只做「时间线 → 自己的组件」，不再各写一遍分组，语义差异从结构上消失。

import {
    eventScopeOf,
    eventTargetOf,
    orderLadderOf as ladderOf,
    orderKeyOf as positionKeyOf,
    orderedByAppearance,
    type ChatSkillRef,
    type ChatMentionRef,
    type ChatRef,
    type EventScope,
} from '@diy-agent/protocol';

import type {
    AnsweredAsk,
    AskRequest,
    AttachmentRef,
    Author,
    Bot,
    CompactNotice,
    Delivery,
    DeliveryState,
    ErrorFacts,
    EventSource,
    Item,
    JobNotice,
    TurnEndReason,
    TurnPricing,
    TurnRetries,
    TurnUsage,
    ToolOutputRef,
} from './types';

/**
 * 一轮的时间与结算事实（消息头 + 底部行只读它）。
 *
 * 为什么把四件东西放在一起：它们描述的是**同一段时间**，分开放就会出现「头像旁写 22:28、
 * 底部行写耗时 3m12s、结束于 22:31」却不自洽的情况 —— startedAt / endedAt 永远成对来自服务端
 * （`turn.start` 与 `turn.end`）。运行中只有 startedAt，结束那一刻 `endedAt` 才来。
 */
export interface TurnSettlement {
    startedAt?: number;
    endedAt?: number;
    /**
     * 这一轮**实际生效**的模型键（例 `gh@commandcode/meta/muse-spark-1.3-contributor`）。
     *
     * 消息头就靠它说「这条回复是哪个模型跑的」（用户 2026-12-05：换模型没生效过，
     * 必须随时能看见、且能事后对账）。与 `pricing` 分开：报错 / 被中断的轮次没有
     * pricing，但模型名照样有。老数据（未记）为 undefined —— 不画占位。
     */
    modelKey?: string;
    /** 本轮实测用量（上游报的；没有 = 没拿到，不要用 0 充数） */
    usage?: TurnUsage;
    /**
     * 本轮花费（USD；服务端算好就落盘）。
     *
     * 缺省 = 模型无价目 / 没报用量 —— 显示「—」，不显示 $0。
     */
    cost?: number;
    /**
     * 按什么价算的（模型 / 价目 / 峰谷倍率）。
     *
     * `pricing` 在场而 `pricing.rates` 缺席 = 模型在目录里但**没配价目**（界面上是「未定价」）。
     */
    pricing?: TurnPricing;
    /** 本轮工具调用数（缺省 = 一次也没调） */
    toolCalls?: number;
    /**
     * 本轮重试记录（2026-12-06；缺省 = 一次也没重试）。
     *
     * 两个消费点：结算行的事实片段写「重试 2 次」，失败卡把每次的原因列出来
     * （连着 5 次 500 与 5 次超时是两种病，都只说「失败」就没法查了）。
     */
    retries?: TurnRetries;
    /** 这一轮为什么结束（运行中为 undefined，页脚 / 结算行靠它换档） */
    reason?: TurnEndReason;
    /**
     * `step_next` 交接：这一轮结束时安排了下一轮（结算行改口「已交接下一轮」）。
     * 只在 `buildTimeline` 里按 step-next notice 派生，不落库。
     */
    handedOff?: boolean;
}

export type TimelinePart =
    | { kind: 'text'; text: string }
    /**
     * 模型的思考（`reasoning` item）：折叠显示「想了想…」，展开看内容。
     * `chars` 是全文长度（思考可能被截到 8k 存，`truncated` 标出来）。
     */
    | {
          kind: 'reasoning';
          text: string;
          chars: number;
          truncated?: boolean;
          /** 取全文用的定位（被截断时 UI 展开会去 `/api/reasoning`） */
          botId?: string;
          turn?: number;
      }
    | {
          kind: 'tool';
          id: string;
          name: string;
          args?: unknown;
          result?: unknown;
          /**
           * 正文落在库外的引用（超 64KB 时）。有它就没有 `result` ——
           * UI 用 `preview` 的头尾显示，全文按 `ref` 去服务端取。
           */
          output?: ToolOutputRef;
          state: 'running' | 'ok' | 'error';
          /** 执行耗时（毫秒）—— bash / pwsh 落库时从结果头里抠好的（卡上那行「305ms」） */
          durationMs?: number;
          /** 退出码 —— 单行卡上只在非 0 时露一个徽标 */
          exitCode?: number;
          /**
           * 失败原因（`tool.completed` 的 error，投影时已压成一行、截断过）。
           *
           * 为什么必须带着走（2026-11-27）：失败的工具常常**没有 result**
           * （模型入参是坏 JSON 时连结果是空的），只靠 `state: 'error'` 界面上只能显示一个
           * 「失败 workitem_upsert」—— 到底为什么失败，人得去翻 session_state。
           */
          error?: { message: string };
          /**
           * 工具产出的附件 ref（`read_image` 看过的图）—— UI 在工具卡片里画出来，
           * 让人看得见 bot 看过的图（2026-11-28）。只存 ref，不存字节。
           */
          attachments?: readonly AttachmentRef[];
      }
    /**
     * 这个 bot 自己这一轮的运行失败了（`run.failed`）。它是**回复的一部分**，不是一条独立消息：
     * 失败之后同一个 bot 在同一轮里还可能再跑一次（排队中的投递带着同一个 turnId），
     * 只有把它当作 part 按时间顺序插进去，才能渲染成「说一段 → 失败 → 再说一段」。
     * 轮级的结局（`endItems` 那些没有 author 的）仍然单独成条，见 `kind: 'error'`。
     */
    | { kind: 'error'; message: string; facts?: ErrorFacts }
    /**
     * 需要用户回答的提问：渲染在触发它的那个工具行下面。
     * 答过（或失效）之后**不删**，只是变成只读：选项还在，用户选过的项标出来，
     * 这样“问了哪些选项”和“最后选了哪个”能对上。
     */
    | {
          kind: 'ask';
          request: AskRequest;
          answer?: AnsweredAsk['answer'];
          cancelled?: boolean;
          /** 过期（不是用户处置，是提问者已经继续工作了）：卡片要说出这件事 */
          expired?: boolean;
          reason?: string;
      }
    /**
     * 压缩结论卡：**回复里的一个块**（像 ask 卡），不是时间线上单独一行（2026-12-01 用户口径）。
     *
     * 为什么嵌在回复里：压缩是这一轮里 bot 自己调工具完成的 —— 结论就发生在这一步；
     * 单独成行会让它看起来像一条"系统广播"，与「这一轮干了什么」脱节。
     * 找不到对应轮次（老数据 / 超出窗口）时退回独立 notice 条目（带 `compact` 字段）。
     */
    | { kind: 'compact'; compact: CompactNotice & { kind: 'result' } };

export interface TimelineDelivery {
    botId: string;
    name: string;
    color: string;
    state: DeliveryState;
    /** `'failed'` = 没送进去（状态收敛成 3 个后的失败标记） */
    note?: string;
}

export interface TimelineEntry {
    /** 稳定 key（React key / 测试锚点）：用户与提示是 item id，bot 消息是 turnId:authorId */
    key: string;
    /**
     * typing = 这个 bot 已经开跑但还没产出内容（"正在输入…"占位）。
     * 没有它，用户发完消息只会看到投递 chip，没有任何"bot 收到了"的反馈。
     */
    kind: 'user' | 'assistant' | 'notice' | 'error' | 'typing';
    turnId: string;
    author?: Author;
    parts: TimelinePart[];
    /** 有任一 item 仍在流式 */
    streaming: boolean;
    /**
     * 这个 bot 本轮还在跑，但当前没有任何流式内容（工具刚结束、下一段还没开始）。
     * 表现成这条消息末尾的"执行中 Ns"，而不是列表末尾单独一行 —— 否则工具行的
     * 转圈和它会在上下两个位置来回闪。
     */
    waiting?: boolean;
    /**
     * 段号：人插话把同一轮的 bot 输出切成多段时，第 2 段起是「续段」（segment > 0）。
     * 界面据此不重复头像 / 名字 / 时间，用一条续接引线标出「同一条回复，被插话打断后接着写」——
     * 否则看起来像 bot 说了两遍。缺省 / 0 = 首段。
     */
    segment?: number;
    /** 仅 user 条目：这条消息投给了谁、到没到 */
    deliveries: TimelineDelivery[];
    /**
     * 仅 user 条目：落库时的**接收名单**（`item.target`）—— 谁被叫醒、为什么是这批。
     *
     * 与 `deliveries` 的区别：deliveries 只有真投递过的 bot 才有（投递还可能 failed），
     * 而 receipt 是「产生那一刻的意图」，quiet / 无人接收的也在里面（names 空 + reason）。
     * 用户 2026-12-03：「chat 既然能发言，就要对发言有反馈」—— 界面靠它说清
     * 「发给谁了 / 没发给谁」，而不是让人对着一句无人应答的话猜。
     */
    receipt?: { names: readonly string[]; reason?: string };
    /**
     * 可见性（2026-11-30）：这条**谁读得到** + 定向名单。
     *
     * 读协议字段（`scope` / `target.recipients`），老数据走 `eventScopeOf` 的兼容派生 ——
     * 界面不再按 type 猜「模型看不看得见这条」。界面上就是那颗图标，点开看名单。
     */
    visibility: { scope: EventScope; recipients: readonly string[] };
    /**
     * 从**别的房间**转过来的消息（`post_message`）：来源房间 + 名字。
     * 有它就在时间线上挂一个「来自 X」的标签，点一下跳过去。
     */
    origin?: { chatId: string; roomId?: string; name?: string; itemId?: string };
    /**
     * 谁发的（事件信封 `Item.source`，2026-12-10）：`human` / `bot` / `system` / `job` / `plugin`，
     * `plugin` 带 id / label / version。
     *
     * 系统行（`--- 系统: xxx ---`）的摘要取它 —— 用户原话：「这个是不是能改为出处，比如 plugin、
     * module 等」。正文摘要只能在老数据（没有 source）时兜底。
     */
    source?: EventSource;
    /** 这一条由哪些 item 组成（跨房间定位靠它把来源 itemId 映射到某条时间线） */
    itemIds?: string[];
    /**
     * 仅 user 条目：这条消息带的附件（图 / 文件 / 目录引用）。
     * 形状归 protocol（`Item.chat.data.attachments`），这里只是把它带出来给界面画。
     */
    attachments?: readonly AttachmentRef[];
    /**
     * 仅 user 条目：用户显式调用的技能引用（`/skill:<名>`，u16）—— UI 画 chip。
     * 正文走挂载进 vars，不在这条消息里。
     */
    skills?: readonly ChatSkillRef[];
    /**
     * 仅 user 条目：正文里提及记号的结构化引用（u35 → u41 泛化）—— UI 据此画 chip（悬停卡片 + 跳转）。
     */
    mentions?: readonly ChatMentionRef[];
    /** 统一引用（u93）：消息上的 `item.data.refs`（task/project/global/workitem/batch/skill/gh/path） */
    refs?: readonly ChatRef[];
    /**
     * 「这一轮被人按了停止」的附属信息：**挂在发言下方**，不单独成条。
     *
     * 为什么不做成独立 notice 条目（2026-11-30 用户）：它表示的是「这条回复被中止了」，
     * 位置感应该像微信的「发送失败」——贴在发言下面一行小字，而不是跟历史里的错误/通知混在一起。
     * 而且是**提示不是错误**：颜色不能用 destructive。
     */
    stopNote?: { text: string; at: number };
    /**
     * 仅 `job-done` 通知：后台作业的结构化事实（界面画作业卡片，而不是一条分隔线）。
     * 老数据没有这一项（当年只存了 `text`）⇒ 退回纯文本，见 surface 里的分支。
     */
    job?: JobNotice;
    /**
     * 仅压缩两态通知（`compact-request` / `compact-result`）：结构化事实，
     * 界面画「压缩完成（找回记忆）+ 自查指令」消息卡与压缩结论卡（而不是一条分隔线）。
     */
    compact?: CompactNotice;
    at: number;
    /**
     * 这一轮的时间与结局（`turn.start` / `turn.end` 给的事实）。**只挂在同一轮的最后一段**上 ——
     * 否则一段话被插话切成三段，"停在哪"会重复显示三遍。
     * 文案不在这一层（见 `end-footer.ts`）：这里只放事实。
     */
    turn?: TurnSettlement;
}

function partOf(item: Item): TimelinePart | undefined {
    if (item.type === 'chat') return { kind: 'text', text: item.data.text };
    if (item.type === 'reasoning') {
        return {
            kind: 'reasoning',
            text: item.data.text,
            chars: item.data.chars,
            ...(item.data.truncated === true ? { truncated: true } : {}),
            // 被截断时只有前 400 字：记下定位，展开时按需取全文（会话首屏不带思考正文）
            ...(item.author?.id === undefined ? {} : { botId: item.author.id }),
            ...(typeof item.turn === 'number' ? { turn: item.turn } : {}),
        };
    }
    if (item.type === 'tool') {
        return {
            kind: 'tool',
            id: item.id,
            name: item.data.name,
            args: item.data.args,
            result: item.data.result,
            state: item.data.state,
            ...(item.data.durationMs === undefined ? {} : { durationMs: item.data.durationMs }),
            ...(item.data.exitCode === undefined ? {} : { exitCode: item.data.exitCode }),
            ...(item.data.output === undefined ? {} : { output: item.data.output }),
            ...(item.data.error === undefined ? {} : { error: item.data.error }),
            ...(item.data.attachments === undefined ? {} : { attachments: item.data.attachments }),
        };
    }
    return undefined;
}

/** 条目的可见性：协议字段优先，老数据走兼容派生（就是今天那些 if 的显式版） */
function visibilityOf(item: Item): { scope: EventScope; recipients: readonly string[] } {
    return { scope: eventScopeOf(item), recipients: eventTargetOf(item).recipients };
}

/**
 * 旧数据的 `origin.roomId` 读作 `chatId`（Room → Chat 改名之前的落库键）。
 * 迁移 110 会把键改成 `chatId`；在那之前新旧两条路都得读得回来。
 */
function originOfChat(origin: {
    chatId?: string;
    roomId?: string;
    name?: string;
    itemId?: string;
}): { chatId: string; roomId?: string; name?: string; itemId?: string } {
    return { ...origin, chatId: origin.chatId ?? origin.roomId ?? '' };
}

function chipsOf(deliveries: readonly Delivery[], bots: Record<string, Bot>, messageId: string): TimelineDelivery[] {
    return deliveries
        .filter((delivery) => delivery.messageId === messageId)
        .map((delivery) => {
            const bot = bots[delivery.botId];
            return {
                botId: delivery.botId,
                name: bot?.name ?? delivery.botId,
                color: bot?.color ?? '#9ca3af',
                state: delivery.state,
            };
        });
}


/**
 * bot 在界面上的显示名：**在本房间内统一叫 `bot`**，跨房间才用实体名（任务名 / 项目名）。
 *
 * 用户 2026-12-10：「『发给：composer-check』这个名字错了，就是 bot，和 bot 显示名字一致」。
 * 身份表（`botIdentitiesOf`）给的 name 是**从外面看**的名字（侧栏、跨房间引用用），
 * 房间内部用它就会读成「发给项目名」—— 与 2026-12-09 定下的口径正好相反。
 */
export function botDisplayName(
    bots: Record<string, Bot>,
    botId: string,
    _chatId: string | undefined,
    fallback?: string,
): string {
    // 2026-12-28 u71：所有 bot 在对话里都显示自己的名字（不再把本房 bot 统一显示成「bot」）
    const bot = bots[botId];
    return bot?.name ?? fallback ?? botId;
}

/**
 * 系统行摘要：「出处」优先，正文摘要兜底（用户 2026-12-10：「这个是不是能改为出处，
 * 比如 plugin、module 等，现在有这个数据吗？」——有，`Item.source` 一直是事件信封的一部分，
 * 只是前端没透传到时间线）。
 *
 * 为什么 bot 类不照抄 `label`：那个 label 是**容器名**（任务名 / 项目名），
 * 而房间内的口径是「bot」（2026-12-09 用户裁定）。照抄会变成 `系统: composer-check`。
 */
export function sourceLabelOf(source: EventSource | undefined): string | undefined {
    if (source === undefined) return undefined;
    switch (source.kind) {
        case 'plugin':
            return source.label ?? source.id;
        case 'system':
            return source.label ?? source.id;
        case 'job':
            return `作业 ${source.jobId.slice(0, 8)}`;
        case 'bot':
            // 房间内 bot 恒叫 `bot` ⇒ 当「出处」没有信息量（`系统: bot` 等于没说），
            // 让它退回正文摘要；跨房间引用时再另给实体名（2026-12-09 裁定的口径）。
            return undefined;
        case 'human':
            return source.label ?? '人';
        default:
            return undefined;
    }
}

export function buildTimeline(
    items: readonly Item[],
    deliveries: readonly Delivery[] = [],
    bots: Record<string, Bot> = {},
    options: {
        speaking?: readonly string[];
        asks?: readonly AskRequest[];
        answered?: readonly AnsweredAsk[];
        /**
         * 各轮的时间与结局，键是 `turnId\u0000botId`（老形状只按 turnId 也兼容）。
         *
         * 运行中的轮只有 `startedAt`（快照的 `runningTurns` 与 `turn.start` 都给），
         * 结束后才补齐 `endedAt` / `usage` / `reason`。
         */
        turns?: Record<string, TurnSettlement>;
        /** 当前在看哪个房间（保留键给调用方；`botDisplayName` 2026-12-28 起一律用 bot 自己的名字） */
        chatId?: string;
    } = {},
): TimelineEntry[] {
    const entries: TimelineEntry[] = [];
    const ladder = ladderOf(items);
    // 人插话会把 bot 的多步切成段：`(turnId, authorId, 插话代)` → 那一「段」。段 0 是老形状
    // （一轮一条）；人插话之后，同轮的 bot parts 落到新段 —— 界面上就是插话夹在两段回复中间，
    // 而不是落在整块 bot 输出之后。bot 的 @ 走 notice/conclusion，不经这个循环，所以不切段
    // （那是同轮延续）。
    const segmentOf = new Map<string, number>();
    const botSeen = new Set<string>();
    // (turnId, authorId, 段) → 那一「段」回复。**这就是回复的地址**：一个 bot 在一轮的同一段里
    // 只有一条，后来的条目一律追加进去；人插话后另起一段。
    const replies = new Map<string, TimelineEntry>();
    /**
     * 展示锚点：条目**落在界面哪个位置**（与"什么时候创建"分开）。
     *
     * 为什么需要第二套位置（2026-11-27 用户实测报的「回复在我的图上方，很诡异」）：
     * 同一轮里人可能连发两条（先文字、再补一张图），而 bot 的回复位置固定在它**第一条**
     * 条目出现的时刻 ⇒ 渲染成「人的第一条 → bot 回复 → 人的第二条」，看起来像 bot 抢在
     * 第二张图之前回了话。锚点改成「本轮最后一条人的消息」之后，顺序就是
     * 「人的两条 → bot 的整段回复」，与直觉一致；回复本身仍然**不切段**（切段才会碎）。
     *
     * **键是 `entry.key` 不是对象身份**（2026-11-28 修）：`attachTurns` 在排序前会把拿到
     * 轮次结账事实的条目换成新对象（`{ ...entry, turn }`），对象身份一变，按对象取锚点就
     * 全是 `undefined` ⇒ 那些条目被当成"没有锚点"排到最后。症状正是用户报的「回复跳到最后 /
     * 顺序乱」：只有**落过 turn_facts 的轮**（#631 之后）才会中招，越新的会话越明显。
     */
    /*
     * 锚点**按条目对象存**，不按 `entry.key`（2026-12-09 修）。
     *
     * 为什么不能用 key：`notice` / `error` 的 key 就是 `item.id`，而 item.id **在房间内会
     * 重复** —— 生产实测 17 个房间里有 61 组重复（`err-1` 在 `proj:diy` 里就有 5 条）。
     * 按 key 存会让先写入的那条拿到后写入的锚点，整批被拉到错的位置。
     *
     * ⚠️ 但按**对象身份**存也不行 —— 这正是 2026-11-28 那个 bug 的成因：`attachTurns`
     * 在排序前把条目换成新对象（`{ ...entry, turn }`），旧的弱引用就取不到锚点了。
     * 那次是靠"排序搬到 attachTurns 之前"绕过去的，但 attachTurns 之后还有 deferred 卡片
     * 要按锚点插位，于是又不稳。现在改成**跟着条目一起搬**：重建对象时把锚点一并带上。
     */
    const anchors = new Map<TimelineEntry, number>();
    /** 换对象（`{ ...entry, turn }`）时把锚点一起搬过去 —— 否则排序 / 插位会丢位置 */
    const reanchor = (from: TimelineEntry, to: TimelineEntry): TimelineEntry => {
        const at = anchors.get(from);
        if (at !== undefined) {
            anchors.delete(from);
            anchors.set(to, at);
        }
        return to;
    };
    // 每轮「目前遍历到的最新一条人的消息」的 order。**运行时维护，不是预扫描最后一条**：
    // 切段之后，每一段的锚点应该是「这一段的起始人话」（seg k 由第 k 条插话触发），而不是
    // 本轮最后一条人话 —— 否则人插话把 bot 切成两段后，前一段也会被顶到插话之后，就白切了。
    const currentHumanOrder = new Map<string, number>();
    const arrival = orderedByAppearance(items);
    /*
     * `step_next` 交接（2026-12-17）：
     *   · notice 是在**上一轮**里造的，却被记成下一轮的 `turnId` —— 展示上要挪到上一轮所有条目之后
     *     （同一步里它常早于 journal / batch 工具卡创建，直接按 order 排会夹在工具卡中间）；
     *   · 上一轮的结算行据此改口「已交接下一轮」（`TurnSettlement.handedOff`，只在时间线里派生）。
     */
    const maxKeyByTurn = new Map<number, number>();
    const turnIdByNumber = new Map<number, string>();
    for (const item of items) {
        if (typeof item.turn !== 'number') continue;
        if (turnIdByNumber.get(item.turn) === undefined) turnIdByNumber.set(item.turn, item.turnId);
        if (item.type === 'notice' && item.data.kind === 'step-next') continue;
        const key = positionKeyOf(item, ladder);
        maxKeyByTurn.set(item.turn, Math.max(maxKeyByTurn.get(item.turn) ?? Number.NEGATIVE_INFINITY, key));
    }
    const handedOffTurnIds = new Set<string>();

    /**
     * `turnId → 「被停止」的附属信息`。遍历时先攒着，等这一轮的发言条目都建好再挂上去
     * （notice 在时间线上通常排在发言之后，边遍历边挂会找不到目标）。
     */
    const stopNotes = new Map<string, { text: string; at: number; anchor: number }>();
    /**
     * 压缩结论卡里「那一轮的回复还没建出来」的那些（无摘要模式：受理时就落了卡，bot 还没开跑）。
     * 主循环跑完、assistant 条目都建好后统一挂载（同 stopNotes 的做法）。
     */
    const deferredCompact = new Map<string, Item>();

    for (const item of arrival) {
        if (item.type === 'notice') {
            // 人按的停：挂到发言下方，不单独成条（老数据没有 reason ⇒ 可能是崩溃，保持独立条目更安全）
            if (item.data.kind === 'interrupted' && item.data.reason === 'stopped') {
                stopNotes.set(item.turnId, {
                    text: item.data.text,
                    at: item.at,
                    anchor: item.order ?? item.seq,
                });
                continue;
            }
            // 压缩结论卡 → 嵌进它所属那一轮的回复里（像 ask 卡那样是一个块），不是单独一行。
            // 匹配：同一轮 + 同一 bot（notice 自带的 botId）；多个段时取**最近**那段（结论就落在
            // 刚跑完工具的那段里）。找不到（老数据 / 该轮不在窗口）才退回下面的独立条目。
            if (item.data.compact?.kind === 'result') {
                const botId = item.data.botId;
                let target: TimelineEntry | undefined;
                for (const candidate of replies.values()) {
                    if (candidate.turnId !== item.turnId) continue;
                    if (botId !== undefined && candidate.author?.id !== botId) continue;
                    target = candidate;
                }
                if (target !== undefined) {
                    target.parts.push({ kind: 'compact', compact: item.data.compact });
                    continue;
                }
                // 无摘要模式：卡先落、轮次后建 —— 先攒着，等条目建好再挂（见 deferredCompact）
                deferredCompact.set(item.id, item);
                continue;
            }
            // 正文 = `text`（instruction 原文，本身就是 Markdown / 可带围栏，由技能规划排版）+ 可选备注。
            // 不再单独存一份「给人看」的字段（用户 2026-12-17 裁：多一个 display 反而麻烦，
            // 想让卡片显示什么直接在 instruction 里写）。
            const noticeText =
                item.data.note === undefined || item.data.note === ''
                    ? item.data.text
                    : `${item.data.text}\n\n备注：${item.data.note}`;
            const entry: TimelineEntry = {
                key: item.id,
                kind: 'notice',
                turnId: item.turnId,
                parts: [{ kind: 'text', text: noticeText }],
                streaming: false,
                deliveries: [],
                visibility: visibilityOf(item),
                // 原始条目 id：界面「源代码」要回头拿 `state.items` 里的 Item 原文（不是本派生视图）
                itemIds: [item.id],
                at: item.at,
                ...(item.source === undefined ? {} : { source: item.source }),
                ...(item.data.job === undefined ? {} : { job: item.data.job }),
                ...(item.data.compact === undefined ? {} : { compact: item.data.compact }),
            };
            const base = positionKeyOf(item, ladder);
            if (item.data.kind === 'step-next' && typeof item.turn === 'number') {
                const prevNumber = item.turn - 1;
                const prevTurnId = turnIdByNumber.get(prevNumber);
                if (prevTurnId !== undefined) handedOffTurnIds.add(prevTurnId);
                anchors.set(entry, Math.max(base, (maxKeyByTurn.get(prevNumber) ?? Number.NEGATIVE_INFINITY) + 0.001));
            } else {
                anchors.set(entry, base);
            }
            entries.push(entry);
            continue;
        }

        // 没作者的错误 = **轮级**结局（`endItems`：未知原因 / 上游失败 / 内容过滤……）。
        // 它本来就是这一轮最后一句，单独成条。
        // 有作者的错误不在这里处理 —— 它属于那个 bot 的回复，见下面的 part 分支。
        if (item.type === 'error' && item.author === undefined) {
            const entry: TimelineEntry = {
                key: item.id,
                kind: 'error',
                turnId: item.turnId,
                parts: [{ kind: 'text', text: item.data.message }],
                streaming: false,
                deliveries: [],
                visibility: visibilityOf(item),
                at: item.at,
                ...(item.source === undefined ? {} : { source: item.source }),
            };
            anchors.set(entry, positionKeyOf(item, ladder));
            entries.push(entry);
            continue;
        }

        /*
         * **没有 author 的 chat 条目**（= 062 回填的那批结论）不进时间线（2026-12-09）。
         *
         * 这批条目的定义就是「只留档」：`scope: 'trace'`、不给 author、只为了给
         * 「room_entries 降级成派生视图」提前备一份可重建副本（见 `publishConclusion`）。
         * 同一句话在流式各段里已经显示过了，再画一遍就是重复。
         *
         * 以前靠「没有 author ⇒ 进不了回复组」碰巧不显示，但实测它们**照样造出了
         * `turn-*:unknown` 条目**（生产 333 条），于是既重复又因为缺 order 被排错位置。
         *
         * ⚠️ 判据是**「chat + 没有 author」**，不是「scope === 'trace'」——
         * 工具条目也全是 `trace`（它们本来就不进房间、不进模型），但必须留在时间线上。
         */
        if (item.type === 'chat' && item.author === undefined) continue;

        const author = item.author;
        if (author?.role === 'human') {
            // 人插话 = 切段点：这一轮已经有过 bot 输出时，后续同轮的 bot parts 另起一段。
            // 轮起点的第一句人话不切（它之前没有 bot 可打断）。
            if (botSeen.has(item.turnId)) segmentOf.set(item.turnId, (segmentOf.get(item.turnId) ?? 0) + 1);
            /*
             * 锚点用**发生时刻 `at`**，不用 `order`（2026-12-09 修）。
             *
             * 锚点是「谁排在谁前面」的判据，在同一份时间线里只能有一种量纲。原来这里取
             * `item.order ?? item.seq` —— `order` 是房间内小整数、`seq` 是全局自增，两者
             * 与下面「没有 order 的条目按 `at` 兜底」的数值根本不是一回事，混在一起比大小
             * 就把回复间的相对位置搞乱了（实测：两个人同时回复时顺序会颠倒）。
             * `at` 与 `order` 在房间内同序，用它一处就统一了。
             */
            const at = positionKeyOf(item, ladder);
            currentHumanOrder.set(item.turnId, Math.max(currentHumanOrder.get(item.turnId) ?? 0, at));
            const entry: TimelineEntry = {
                key: item.id,
                kind: 'user',
                turnId: item.turnId,
                author,
                parts: [{ kind: 'text', text: item.type === 'chat' ? item.data.text : '' }],
                streaming: false,
                deliveries: chipsOf(deliveries, bots, item.id),
                receipt: {
                    // 2026-12-16：落库键从 `target.members` 改成 `recipients`，老数据由 eventTargetOf 归一
                    names: (item.target === undefined ? [] : eventTargetOf(item).recipients).map((id) =>
                        botDisplayName(bots, id, options.chatId),
                    ),
                    ...(item.target?.reason === undefined ? {} : { reason: item.target.reason }),
                },
                visibility: visibilityOf(item),
                ...(item.origin === undefined ? {} : { origin: originOfChat(item.origin) }),
                itemIds: [item.id],
                ...(item.type === 'chat' && item.data.attachments !== undefined
                    ? { attachments: item.data.attachments }
                    : {}),
                ...(item.type === 'chat' && item.data.skills !== undefined && item.data.skills.length > 0
                    ? { skills: item.data.skills }
                    : {}),
                ...(item.type === 'chat' && item.data.mentions !== undefined && item.data.mentions.length > 0
                    ? { mentions: item.data.mentions }
                    : {}),
                ...(item.type === 'chat' && item.data.refs !== undefined && item.data.refs.length > 0
                    ? { refs: item.data.refs }
                    : {}),
                at: item.at,
            };
            anchors.set(entry, at);
            entries.push(entry);
            continue;
        }

        const seg = segmentOf.get(item.turnId) ?? 0;
        const address = `${item.turnId}\u0000${author?.id ?? ''}\u0000${seg}`;
        let entry = replies.get(address);
        if (entry === undefined) {
            entry = {
                // 段 0 沿用老 key（老数据 / 单测形状不变），段 > 0 带段号
                key:
                    seg === 0
                        ? `${item.turnId}:${author?.id ?? 'unknown'}`
                        : `${item.turnId}:${author?.id ?? 'unknown'}:${seg}`,
                kind: 'assistant',
                turnId: item.turnId,
                author,
                parts: [],
                streaming: false,
                deliveries: [],
                visibility: visibilityOf(item),
                ...(item.origin === undefined ? {} : { origin: originOfChat(item.origin) }),
                itemIds: [],
                ...(seg === 0 ? {} : { segment: seg }),
                // 位置 = 首次出现的时刻。之后追加的条目**不改**它：这就是"位置定了就定了"。
                at: item.at,
            };
            replies.set(address, entry);
            // 锚点 = 这一「段」开始前最近的一条人的消息之后（+0.5 保证排在它后面、且与它不并列）。
            // 切段时：seg 0 落在轮起点人话之后；seg k 落在触发它的那条插话之后 —— 于是
            // 「人话 → 前半段 → 插话 → 后半段」自然成立，不需要额外的位置魔法。
            const own = positionKeyOf(item, ladder);
            const lastHuman = currentHumanOrder.get(item.turnId) ?? 0;
            anchors.set(entry, lastHuman > own ? lastHuman + 0.5 : own);
            entries.push(entry);
        }
        botSeen.add(item.turnId);
        // 跨 bot 消息（origin）也有结构化提及：源码信封 / chip 都要用（与 user 条目一致）
        if (item.type === 'chat' && item.data.mentions !== undefined && item.data.mentions.length > 0) {
            const merged = [...(entry.mentions ?? [])];
            for (const mention of item.data.mentions) {
                if (!merged.some((existing) => existing.kind === mention.kind && existing.id === mention.id)) {
                    merged.push(mention);
                }
            }
            entry.mentions = merged;
        }
        // 统一引用（u93）：跨 bot 消息的 refs 同样并入这条回复
        if (item.type === 'chat' && item.data.refs !== undefined && item.data.refs.length > 0) {
            const merged = [...(entry.refs ?? [])];
            for (const ref of item.data.refs) {
                if (!merged.some((existing) => existing.type === ref.type && existing.id === ref.id)) {
                    merged.push(ref);
                }
            }
            entry.refs = merged;
        }
        // 这条 item 属于这条回复：跨房间跳转要靠它把「来源条目 id」反查回这条时间线
        entry.itemIds?.push(item.id);
        if (item.type === 'error') {
            // 这个 bot 自己的运行失败（`run.failed`）：属于这条回复，按时间顺序插进去。
            // 不这么做的话它只能排在整条回复**之后** —— 而失败之后同一轮里还可能再跑一次，
            // “先失败、后重试成功”就会渲染成“成功的文字，然后调用失败”，因果关系倒挂。
            entry.parts.push({
                kind: 'error',
                message: item.data.message,
                ...(item.data.facts === undefined ? {} : { facts: item.data.facts }),
            });
            continue;
        }

        const part = partOf(item);
        if (part !== undefined) entry.parts.push(part);
        if (item.status === 'streaming') entry.streaming = true;
    }

    // 提问卡片：待回答的 + 已有结局的（后者只读，带已选状态）。首选挂在触发它的工具行后面。
    //
    // 挂不上工具行时按精度退，不要跳步：
    //  1. 按 `turnId` + `owner` 找那条回复 —— 那一轮还在窗口里就挂对地方；
    //  2. 还是不行（老数据没有 `turnId` / 那一轮整个也不在窗口里）：待回答的借最后一条
    //     assistant（工具行可能还没落库），已结局的造一张独立卡片。
    //
    // 窗口起点（2026-11-28）：服务端分页只给最近一窗（默认 400 条），但已结局的提问是
    // **整个房间的历史**（最近 200 条）。那些比窗口还早的卡片在 `entries` 里找不到自己的
    // 位置（`findIndex(at > x)` 落到 0），于是被塞到**时间线最顶上** —— 用户看到七八条
    // 很久以前的问题卡浮在开头。更糟的是它们把"第一个子节点"钉死在窗口之外，前插历史时
    // 滚动层以为"首条没动"，于是把视口拉到最后一条用户消息（实测：加载更早直接跳到末尾）。
    // 所以：比窗口最早的条目还早的独立卡片，这一窗里不画。
    const windowStartAt =
        arrival.length === 0
            ? Number.NEGATIVE_INFINITY
            : arrival.reduce((min, item) => Math.min(min, item.at), Number.POSITIVE_INFINITY);
    const attachAsk = (
        part: TimelinePart,
        request: AskRequest,
        fallback: 'last-assistant' | 'standalone',
        at?: number,
    ): void => {
        const toolCallId = request.toolCallId;
        const owner =
            toolCallId === undefined
                ? undefined
                : entries.find((entry) =>
                      entry.parts.some(
                          (candidate) => candidate.kind === 'tool' && candidate.id === `tool-${toolCallId}`,
                      ),
                  );
        if (owner !== undefined && toolCallId !== undefined) {
            const index = owner.parts.findIndex(
                (candidate) => candidate.kind === 'tool' && candidate.id === `tool-${toolCallId}`,
            );
            if (index >= 0) {
                owner.parts.splice(index + 1, 0, part);
                return;
            }
        }

        // 工具行不在窗口里时（滑出去了 / 还没落库），按提问方盖的 `turnId` + `owner` 找那条
        // 回复（地址即 `(turnId, author)`）：那一轮还在窗口里就能挂对地方，不必借
        // "最后一条 assistant"去猜。这一招以前做不到 —— `AskRequest` 不知道自己在哪一轮，
        // 于是只能分两种情况：待回答借最后一条，已结局造独立卡片。
        const holder =
            request.turnId === undefined || request.owner === undefined
                ? undefined
                : replies.get(
                      `${request.turnId}\u0000${request.owner}\u0000${segmentOf.get(request.turnId) ?? 0}`,
                  );
        if (holder !== undefined) {
            holder.parts.push(part);
            return;
        }

        if (fallback === 'last-assistant') {
            // 只挑**真 bot 回复**（author.role !== 'system'）：系统消息（「提问已过期」那种
            // `author.role = 'system'` 的 chat 条目）在界面走 SystemNotice 分支（只渲 text），
            // ask 卡挂上去会被吞掉 → 卡片不出现、状态条「去回答」也找不到卡片（2027-01-01 用户报）。
            const target = [...entries]
                .reverse()
                .find((entry) => entry.kind === 'assistant' && entry.author?.role !== 'system');
            if (target === undefined) return;
            target.parts.push(part);
            return;
        }

        // 比这一窗还早：没有位置可挂，宁可不画（见上面 `windowStartAt` 的注释）
        if ((at ?? request.at) < windowStartAt) return;

        const bot = request.owner === undefined ? undefined : bots[request.owner];
        // 这条提问属于哪一轮：由提问方在创建时盖上去（`AskRequest.turnId`）。
        // 没有它（老数据）只能是 `''` 哨兵 —— 那种卡片既不参加"执行中"的匹配，
        // 也不会认领这一轮的页脚，因为它在数据上不属于任何一轮。
        const standalone: TimelineEntry = {
            key: `ask:${request.askId}`,
            kind: 'assistant',
            turnId: request.turnId ?? '',
            // 提问卡片是交互消息：全房可见，不叫醒谁
            visibility: { scope: 'public', recipients: [] },
            ...(bot === undefined
                ? {}
                : { author: { id: bot.id, name: bot.name, color: bot.color, role: 'bot' as const } }),
            parts: [part],
            streaming: false,
            deliveries: [],
            at: at ?? request.at,
        };
        const position = entries.findIndex((entry) => entry.at > standalone.at);
        const slot = position < 0 ? entries.length : position;
        // 独立卡片也参加锚点排序：取「插入位置前驱的锚点 + 0.5」，
        // 这样它既在原位（夹在前驱与后继之间），又不会被后面才算出锚点的回复挤到前面
        const previous = slot > 0 ? entries[slot - 1] : undefined;
        anchors.set(standalone, (previous === undefined ? 0 : anchors.get(previous) ?? 0) + 0.5);
        entries.splice(slot, 0, standalone);
    };

    for (const ask of options.asks ?? []) {
        attachAsk({ kind: 'ask', request: ask }, ask, 'last-assistant');
    }
    for (const entry of options.answered ?? []) {
        attachAsk(
            {
                kind: 'ask',
                request: entry.request,
                ...(entry.answer === undefined ? {} : { answer: entry.answer }),
                ...(entry.cancelled === true ? { cancelled: true } : {}),
                ...(entry.expired === true ? { expired: true } : {}),
                ...(entry.reason === undefined ? {} : { reason: entry.reason }),
            },
            entry.request,
            'standalone',
            entry.at,
        );
    }

    // 每个正在跑的 bot 都补一条**末尾条目**：它是「运行中状态行」的宿主。
    //
    // 2026-12-09 以前只在「还没产出任何内容」时建它（有内容就挂回那条回复的 `waiting`），
    // 于是状态行在轮内换宿主：占位条目 → 正式回复条目 → 又被新卡片顶开 —— 用户看到
    // 「状态栏跳上跳下」。现在这一条**从开跑到收轮都在**（位置无锚点 ⇒ 永远在列表末尾），
    // 状态行只有一个宿主，位置固定。`own.waiting` 仍照旧打上：`RunsView` / `JobCard`
    // 靠它判「这一轮还挂着」。
    const lastItem = items.at(-1);
    const turnId = lastItem?.turnId ?? '';
    // "开跑时刻" = 这一轮的**第一条** item（通常就是用户那条消息）。
    //  - 不能用 Date.now()：每次 rebuild 都变，秒数会来回跳；
    //  - 也不能用最后一条：工具跑完再进入思考时，秒数会被重置成 0。
    const turnStart = items.find((item) => item.turnId === turnId);
    const startedAt = turnStart?.at ?? lastItem?.at ?? Date.now();
    for (const botId of options.speaking ?? []) {
        // 本轮已经产出过内容：把"还在跑"挂回它自己那条回复上（RunsView / JobCard 的 live 判定）。
        // 按 (turnId, botId) 直取那条回复 —— 不需要排除独立卡片：它有自己的 turnId，
        // 而 turnId 为 '' 的（无轮次的老卡片）压根进不了这个 if（`turnId === ''` 已经挡掉）。
        const own =
            turnId === '' ? undefined : replies.get(`${turnId}\u0000${botId}\u0000${segmentOf.get(turnId) ?? 0}`);
        if (own !== undefined) own.waiting = true;
        const bot = bots[botId];
        entries.push({
            key: `typing:${botId}:${turnId}`,
            kind: 'typing',
            turnId,
            // 占位条目还没条目可读：等真条目到了会换成它的可见性
            visibility: { scope: 'public', recipients: [] },
            ...(bot === undefined
                ? {}
                : { author: { id: bot.id, name: bot.name, color: bot.color, role: 'bot' as const } }),
            parts: [],
            streaming: true,
            deliveries: [],
            // 位置用服务端给的开始时刻（有的话）：消息头写的就是这个时间，
            // 拿条目时刻会与收轮后的结算行差几十毫秒到几秒（排队 / 唤醒）
            at: options.turns?.[`${turnId}\u0000${botId}`]?.startedAt ?? startedAt,
        });
    }

    attachTurns(entries, options.turns, handedOffTurnIds, reanchor);
    // 「被停止」挂到该轮**最后一条**发言下方（同一轮可能被插话切成多段，挂最后一段才对）
    // 后置挂载：无摘要模式的结论卡先于 bot 轮落库 —— 到这里 assistant 条目都建好了。
    // 还挂不上（老数据 / 该轮不在窗口）才退回独立条目，插在时间上它该在的位置。
    for (const item of deferredCompact.values()) {
        if (item.type !== 'notice' || item.data.compact?.kind !== 'result') continue;
        const botId = item.data.botId;
        // 这条卡落库时这一轮**还没有任何 part**（轮首自动压缩 / 手动不摘要）⇒ 它在整轮之前：
        // 挂到最早那段（段 0）的 parts **最前面** —— 不能 push 到末尾，否则之后每一步
        // 都把它往下推（2026-12-16 用户：压缩完成会被一直推着下走）。
        let target: TimelineEntry | undefined;
        for (const candidate of replies.values()) {
            if (candidate.turnId !== item.turnId) continue;
            if (botId !== undefined && candidate.author?.id !== botId) continue;
            target = candidate;
            break;
        }
        if (target !== undefined) {
            target.parts.unshift({ kind: 'compact', compact: item.data.compact });
            continue;
        }
        const standalone: TimelineEntry = {
            key: item.id,
            kind: 'notice',
            turnId: item.turnId,
            parts: [{ kind: 'text', text: item.data.text }],
            streaming: false,
            deliveries: [],
            visibility: visibilityOf(item),
            at: item.at,
            compact: item.data.compact,
        };
        const position = entries.findIndex((entry) => entry.at > standalone.at);
        const slot = position < 0 ? entries.length : position;
        const previous = slot > 0 ? entries[slot - 1] : undefined;
        anchors.set(standalone, (previous === undefined ? 0 : anchors.get(previous) ?? 0) + 0.5);
        entries.splice(slot, 0, standalone);
    }

    for (const [turnId, note] of stopNotes) {
        const target = [...entries].reverse().find((entry) => entry.turnId === turnId && entry.kind === 'assistant');
        if (target !== undefined) {
            target.stopNote = { text: note.text, at: note.at };
            continue;
        }
        // 没有发言条目（一句话都没产出就被停）：退回独立条目，别把事实弄丢
        const entry: TimelineEntry = {
            key: `stop:${turnId}`,
            kind: 'notice',
            turnId,
            // 「人按了停止」是房间可见的事实（模型就算知道也不需要为它做什么）
            visibility: { scope: 'public', recipients: [] },
            parts: [{ kind: 'text', text: note.text }],
            streaming: false,
            deliveries: [],
            at: note.at,
        };
        anchors.set(entry, note.anchor);
        entries.push(entry);
    }

    // 按锚点稳定排序（同锚点保持插入顺序：JS 的 sort 自 ES2019 起是稳定的）
    const index = new Map(entries.map((entry, at) => [entry.key, at]));
    entries.sort((left, right) => {
        // 没给锚点的是「遍历之后才补的」条目（如「正在输入…」）：它们本来就该落在末尾
        const diff =
            (anchors.get(left) ?? Number.POSITIVE_INFINITY) - (anchors.get(right) ?? Number.POSITIVE_INFINITY);
        return diff !== 0 ? diff : (index.get(left.key) ?? 0) - (index.get(right.key) ?? 0);
    });
    return entries;
}

/**
 * 把「这一轮的时刻与结局」挂到该轮**最后一条** bot 条目上。
 *
 * 为什么是最后一条：一轮可能被插话切成多条（text → tool → text），结局属于整轮，
 * 只该在末尾说一次；挂到每条上会让页脚重复，挂到第一条会让它出现在半句话下面。
 */
function attachTurns(
    entries: TimelineEntry[],
    turns?: Record<string, TurnSettlement>,
    handedOffTurnIds?: ReadonlySet<string>,
    reanchor: (from: TimelineEntry, to: TimelineEntry) => TimelineEntry = (_from, to) => to,
): void {
    if (turns === undefined) return;
    const settled = (turnId: string, facts: TurnSettlement): TurnSettlement =>
        handedOffTurnIds?.has(turnId) === true ? { ...facts, handedOff: true } : facts;
    // 优先挂在 bot 的话上（页脚是"这条回复"的属性）；这一轮压根没有 bot 消息时
    // （空产出 / 直接失败）退到该轮最后一条 notice / error —— 否则那一轮的结局就没地方说了。
    const lastBot = new Map<string, number>();
    const lastOfTurn = new Map<string, number>();
    entries.forEach((entry, index) => {
        if (entry.kind === 'user') return;
        lastOfTurn.set(entry.turnId, index);
        if (entry.kind === 'assistant' || entry.kind === 'typing') {
            lastBot.set(`${entry.turnId}\u0000${entry.author?.id ?? ''}`, index);
        }
    });

    const explained = new Set<string>();
    // 按「轮 + 成员」精确取：同一轮里 A 被截断、B 正常说完，两人的页脚不能是同一个
    const factsOf = (turnId: string, botId?: string): TurnSettlement | undefined => {
        if (botId !== undefined) {
            const exact = turns[`${turnId}\u0000${botId}`];
            if (exact !== undefined) return exact;
        }
        // 老形状（只按 turnId 存）：兼容快照 / 外部构造的 turns
        const legacy = turns[turnId];
        if (legacy !== undefined) return legacy;
        // 这一轮有账、但没人来接：`turns` 的键是 `turnId\u0000botId`，而失败轮
        // 一个字都没说时最后那条 error / notice 没有 author，拿不到 botId ——
        // 只认老形状的话这一轮的身份就永远画不出来（2026-11-27 实测：模型配置报错
        // 的那一轮，磁盘上有 turn_facts 一行、界面上却什么都没有）。
        // 退到「该轮名下的那一条」：fail 的轮基本只有一个 bot 参与。
        const prefix = `${turnId}\u0000`;
        for (const [key, facts] of Object.entries(turns)) {
            if (key.startsWith(prefix)) return facts;
        }
        return undefined;
    };
    for (const [key, index] of lastBot) {
        const [turnId = '', botId] = key.split('\u0000');
        const facts = factsOf(turnId, botId);
        const entry = entries[index];
        if (facts === undefined || entry === undefined) continue;
        entries[index] = reanchor(entry, { ...entry, turn: settled(turnId, facts) });
        explained.add(turnId);
    }
    // 正主没有（这一轮没说话）：退到该轮最后一条条目上，别让结局无处可说
    for (const [turnId, index] of lastOfTurn) {
        if (explained.has(turnId)) continue;
        const facts = factsOf(turnId);
        const entry = entries[index];
        if (facts === undefined || entry === undefined) continue;
        entries[index] = reanchor(entry, { ...entry, turn: settled(turnId, facts) });
    }
}
