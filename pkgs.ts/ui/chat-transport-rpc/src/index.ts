// DiyClient —— ChatClient 的 **RPC 实现**（命令走 `diy.*`，事件走同一条 WS 的 chat 流）。
//
// 历史：这个包以前叫 chat-transport-http，命令是 REST；P2 之后浏览器侧不再有 REST
// （只留 `/api/info` 给探活）。包名暂时保留，避免一次跨包重命名掩盖真正的改动。
//
// 一条连接两用：
//   · 命令：`diy.chat.list` / `diy.chat.send` …（unary，受理即返）
//   · 事件：`chat({ chat })` 的 server-stream（见 ./hub）
// 断线重连、等待首次连接、取消都在 StreamHub 里；这里只做「方法名 + 类型」。

import { MaintenanceTaskRowSchema } from '@diy-agent/protocol';
import type { z } from 'zod';

import type {
    AskAnswer,
    ChatClient,
    Command,
    CompactConfig,
    CompactConfigPatch,
    CompactEstimate,
    CompactOutcome,
    Delivery,
    Item,
    Chat,
    SessionInfo,
    Snapshot,
    StreamEvent,
} from '@diy-agent/chat-core';

import type {
    ActivityFrame,
    ApprovalMode,
    AttachmentRef,
    FlowView,
    Bot,
    BotRow,
    FlowCatalog,
    FlowDef,
    FlowEventRecord,
    FlowSettings,
    WorkSpecDef,
    JobRunRow,
    ModelCatalogSnapshot,
    ModelConfigSnapshot,
    ModelCostView,
    NextRequestPreview,
    WorkItemPriority,
} from '@diy-agent/protocol';

export type { Bot, BotRow, JobRunRow };
export type { BotOutcome } from '@diy-agent/protocol';

/** Work 级评审态（当前值的投影缓存；Work #281：并回 Work 行，1:1） */
export type WorkReviewState = 'not_requested' | 'pending' | 'approved' | 'rejected' | 'merged' | 'abandoned';

/** 一条 Work 事件（`work_events` 的一行；`works.events` 返回，按 seq 正序） */
export type WorkEventRow = {
    readonly seq: number;
    /** 幂等键（回执 / 指令 / worker 事件有；flow 事件为 null） */
    readonly eventId: string | null;
    readonly workId: string;
    readonly kind: string;
    /** 谁做的（bot id / 'human' / 'system'） */
    readonly actor: string | null;
    /** 第几次执行（= 该次 worker 的 fencing token；flow 事件为 0） */
    readonly attempt: number;
    readonly workitemId: string | null;
    readonly replyTo: string | null;
    readonly artifactVersion: number | null;
    readonly at: number;
    readonly data: Record<string, unknown> | null;
};

/** 一条动态步骤（`work_steps` 的一行；`works.steps.list` 返回，按创建序） */
export type WorkStepRow = {
    readonly workId: string;
    /** Work 内唯一可读 slug（如 review / debate-r2） */
    readonly id: string;
    readonly title: string;
    readonly type: 'do' | 'wait';
    readonly status: 'open' | 'waiting' | 'done' | 'cancelled';
    readonly after: string[];
    readonly dueAt: number | null;
    readonly rev: number;
    readonly data: Record<string, unknown>;
    readonly createdAt: number;
    readonly updatedAt: number;
};

/**
 * Work（`work_works` 的一行；`works.list` 返回）：与 Chat 同形（type='task'）+ Work 级字段。
 * 批 11 / u43：Work 不再有自己的聊天房，UI 的 Work 行 / Work 页都读这份投影。
 * 2026-12-30 Work #281：执行者（worker）与评审态并回 Work 行（1:1）。
 */
export type WorkRow = Chat & {
    readonly ownerBotId?: string | null;
    readonly modelKey?: string | null;
    readonly reasoningEffort?: string | null;
    readonly instructions?: string | null;
    readonly updatedAt?: number;
    readonly createdAt?: number;
    /** Work 最后活动时刻（毫秒；u81：WorkItem / journal / 产物 / flow / 租约 中最晚那个） */
    readonly lastActivityAt?: number;
    /**
     * Work 级优先级 = 它全部 WorkItems 的最大优先级投影（P0 最高；2026-12-30 Work #278）。
     * 不落列，实时算；没有 WorkItem 设了优先级时不出这个键。
     */
    readonly priority?: WorkItemPriority;
    readonly taskDir?: string;
    // ── 执行者（2026-12-30 执行者建模 v3：executor = worker_bot_id ?? owner_bot_id；
    //    2026-12-31 合并 worker_session_id：session 由 bot 反查（看 works.worker.list 的执行者行 sessionId）；
    //    状态派生，不再有 worker_status / heartbeat / expires 等生命周期字段）──
    readonly workerBotId?: string | null;
    /** 第几次执行 / 换人（每 Work 单调 +1，不回收；内部 fencing token） */
    readonly fencingToken?: number;
    /** 派生读模型：当前执行者 bot id（worker_bot_id ?? owner_bot_id） */
    readonly executorBotId?: string | null;
    /** 派生读模型：'worker' | 'owner'（owner 自做 = 没派 worker） */
    readonly executorKind?: 'worker' | 'owner';
    // ── 评审态（当前值的投影缓存）──
    readonly reviewState?: WorkReviewState;
    readonly reviewRequestId?: string | null;
    readonly reviewRevision?: number;
    /** Work 意图（Work #347 u1）：active = 在办（默认，watch 巡检）| parked = 已搁置（watch 不扫） */
    readonly intent?: 'active' | 'parked';
};

/** 状态箱的一条 notice（`notices.list` 返回；Work #347 u2：channel + conditionKey + 双轴 resolved/ack） */
export interface NoticeRow {
    readonly id: string;
    readonly channel: string;
    readonly kind: string;
    readonly conditionKey: string | null;
    readonly subjectKind: 'chat' | 'work' | null;
    readonly subjectId: string;
    readonly workId: string | null;
    readonly workNumber: number | null;
    readonly projectId: string | null;
    readonly sessionId: string | null;
    readonly title: string;
    readonly body: string;
    readonly level: 'silent' | 'inbox' | 'os';
    readonly evidence: Record<string, unknown>;
    readonly firstSeenAt: number;
    readonly lastSeenAt: number;
    readonly count: number;
    readonly notifiedAt: number | null;
    readonly resolvedAt: number | null;
    readonly ackAt: number | null;
    readonly ackKind: 'confirmed' | 'ignored' | null;
    readonly ackReason: string | null;
    readonly updatedAt: number;
}

export type NoticeAckKind = 'confirmed' | 'ignored';
export type NoticeView = 'pending' | 'acked' | 'resolved' | 'all';

export interface NoticeCounts {
    readonly pending: number;
    /** 待处理里 level 不为 silent 的（角标数；静默只记录不进角标） */
    readonly pendingVisible: number;
    readonly acked: number;
    readonly resolved: number;
    readonly byChannel: Record<string, { pending: number; acked: number; resolved: number }>;
}

export type NoticeIgnoreReason = 'false-positive' | 'known' | 'deferred' | 'not-mine';

/** 项目文档挂载的一根（`docs.*` 的项；与服务端 `DocMountInfo` 同形） */
export interface DocMountInfo {
    readonly path: string;
    /** `vars.docs` 里的顶层 key（家目录相对路径） */
    readonly key: string;
    readonly dir: string;
    readonly isDefault: boolean;
    readonly exists: boolean;
    readonly files: number;
}

import { StreamHub } from './hub';

/** RPC 操作者身份走 header（2027-01-01 Work #274 u5）：前端（界面）的调用都是人点的；via 表明是界面（Work #336 u1） */
const HUMAN_ACTOR = { kind: 'human', id: '我' } as const;

export interface RpcChatClientOptions {
    /**
     * 事件流 + 命令的 WS 端点；缺省按当前页推导（`ws(s)://<host>/rpc`）。
     * 非浏览器环境（测试）必须显式给。
     */
    rpcUrl?: string;
    /** 兼容旧参数：已不再使用（REST 已删） */
    base?: string;
    /** 兼容旧参数：已不再使用 */
    fetchImpl?: typeof fetch;
}

/**
 * 用量花费的一个桶（与 entity-runtime `UsageBucket` 同形）。
 *
 * 字段含义（词表在 KB `kb/vocab.md`）：`cost` = 金额（USD）；`turns` 含无价轮；
 * `unpricedTurns` = 其中没算金额的；四个 token 桶是 usage（数量，不是钱）。
 */
export interface UsageBucketPayload {
    key: string;
    cost: number;
    turns: number;
    unpricedTurns: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    /** 按 pricing 快照拆出来的四桶金额（无 pricing 的轮记 0） */
    inputCost: number;
    outputCost: number;
    cacheReadCost: number;
    cacheWriteCost: number;
    /** 所属房间（**只有 bot 维度有**） */
    chatId?: string;
    /** 模型桶的稳定账号身份（B1：`agent_turns.account_id`；老行为空） */
    accountId?: string;
    /** 模型桶的 provider（pricing 快照，缺了从 model_key 解析） */
    provider?: string;
    /** 模型桶的模型 id */
    model?: string;
}

/** 一条压缩结算（与 entity-runtime `ContextCompactionRow` 同形；`compactions.list` 返回） */
export interface ContextCompactionPayload {
    readonly id: number;
    readonly contextId: string;
    readonly chatId: string;
    readonly botId: string;
    readonly turn: number;
    readonly turnId: string;
    readonly at: number;
    readonly strategy: string;
    readonly origin: 'auto' | 'manual' | null;
    readonly reason: string | null;
    readonly source: string | null;
    readonly dropped: number;
    readonly before: { entries: number; chars: number };
    readonly after: { entries: number; chars: number };
    readonly durationMs: number;
    readonly summarized: boolean;
    readonly summaryChars: number | null;
    readonly summaryError: string | null;
    readonly summaryUsage: {
        readonly inputTokens: number;
        readonly outputTokens: number;
        readonly cacheReadTokens: number | null;
        readonly cacheWriteTokens: number | null;
    } | null;
    readonly budget: { keepTurns: number } | null;
    readonly position: { retainedFromSeq: number | null; turnFrom: number | null; turnTo: number | null };
}

/** `usage.summary` 的返回（看板只看这些字段） */
export interface UsageSummaryPayload {
    groupBy: 'day' | 'model' | 'chat' | 'bot';
    from?: number;
    to?: number;
    total: UsageBucketPayload;
    buckets: UsageBucketPayload[];
}

/** `usage.goLimit` 的一个窗口（rolling = 5 小时 / weekly / monthly） */
export interface GoLimitMeterPayload {
    status: 'ok' | 'rate-limited';
    percent: number;
    resetsAt: string;
}

export interface GoLimitMetersPayload {
    rolling: GoLimitMeterPayload;
    weekly: GoLimitMeterPayload;
    monthly: GoLimitMeterPayload;
}

export interface GoUsageAccountPayload {
    account: string;
    /** 上次成功取到的三窗 meter（失败但之前成功过时仍在） */
    meters?: GoLimitMetersPayload;
    checkedAt: number;
    error?: string;
}

/** `usage.goLimit` 的回包：opencode-go 套餐限额（按账号） */
export interface GoUsageSnapshotPayload {
    provider: 'opencode-go';
    at: number;
    nextAt: number;
    accounts: GoUsageAccountPayload[];
}

/** 会话 → 话题名（与 server 的 `chat:<id>` 一一对应） */
const topicOf = (entityId: string): string => `chat:${entityId}`;

/**
 * `roles.create` / `roles.update` 的可选字段（与 protocol 的 `rolesApi` 入参对齐）。
 *
 * `modelKey: null` 与 `''` 同义 = 清空 → 继续继承（房间 → 全局默认）。
 */
export interface RoleInput {
    /** create 必填；update 缺省 = 不改名 */
    name?: string;
    color?: string;
    instructions?: string;
    modelKey?: string | null;
    reasoningEffort?: string | null;
}

/**
 * WorkItem账本树上的一个节点（与 `@diy-agent/entity-runtime` 的 `WorkItemBoardRow` 同形）。
 *
 * 2026-11-25 裁：账本只记「要做什么」，所以这里没有 deps / layer —— 谁先做、一次做几条
 * 是执行时的判断，不进账本（模型每轮自己从 `ready` 里挑）。
 */
/**
 * 一条 todo（2026-12-10 用户裁：验收列表改成 todo 形式）。
 *
 * **只有一个勾**：`done` = bot 说这件做完了。人不再逐条点 —— 「验收」收缩成人在卡片上
 * 点一次（完成 / 取消）。为什么不再有两个勾：全库 916 条验收里人勾过 0 条，那一列是死的。
 */
export interface WorkItemItem {
    id: string;
    /**
     * 给人看的**任务内编号**（`#3`）：创建时分配、永不复用。
     * `id` 是机器键（工具/父引用/URL），`number` 是人话里念的那个号 —— 两者别混。
     */
    number: number;
    /**
     * WorkItem全文 —— 这条工作**唯一的名字**（2026-12-09 用户裁：不要 title）。
     * 需要短形态（chip / 指代）时现截（`shortWorkItem()`），不存第二份。
     */
    workitem: string;
    /**
     * 这条WorkItem来自哪句人话（消息 id，如 `u-mwwtvgiy-1`）；空串 = 不知道（老数据）。
     * 界面用它回答「这是我要的吗」—— 点一下能回到那条消息。
     */
    source: string;
    /**
     * `source` 解开后的「谁 + 原话」：树节点上直接显示，不用点进别处才知道是谁提的。
     *
     * **没有这个键 = 不知道**（老数据 / 消息已被剪 / 非人类触发）—— 界面别编一个假来源，
     * 只把 ↩ 跳转留着。原话是服务端截断过的（`…` 结尾还有下文）。
     */
    sourceQuote?: SourceQuoteView;
    /**
     * WorkItem三态（2026-12-16 批次为中心）：`open` 还没做完 / `done` **bot 标注完成**（界面上的勾）/
     * `closed` **人验收收口**（只来自整批验收）。
     */
    status: 'open' | 'done' | 'closed';
    /** @deprecated 2026-12-13 用户裁「owner 暂时删掉，目前不用」：不再返回也不再用，旧前端读到的是空串 */
    owner?: string;
    /** 优先级（P0 最高…）；**没有这个键 = 未设**（2026-12-30 Work #278） */
    priority?: WorkItemPriority;
    /** 书写顺序（账本只有一级，整个任务一把序） */
    seq: number;
}

/**
 * 一条WorkItem的来源原话（`source` 解开之后）。
 *
 * `role` 用来区分「人提的」与「agent 自己落的」：两者都该看得见，但分量不一样 ——
 * 只把 human 当「WorkItem」，其余的最多算「待确认的自作主张」。
 */
export interface SourceQuoteView {
    /** 发言人名字（消息 `author.name`）；空串 = 那条消息没署名 */
    author: string;
    role: 'human' | 'bot' | 'system' | '';
    /** 原话（已截断，一行） */
    text: string;
}

/**
 * 一条WorkItem的**全貌**（点开时取）：WorkItem本身 + 步骤 + 挂在它上面的决策与其它日志。
 *
 * 为什么不放进 `list`：首屏只要WorkItem层；12 个任务 125 条如果每条都带决策与步骤，
 * 界面每 5 秒轮询就是在搬几百条用不到的详情。
 */
/**
 * 一条**产物**：做完之后还留着、能被点开的东西（2026-11-28）。
 *
 * 为什么它是独立清单而不是消息的一部分：消息是流水（压缩会吞、翻页会走），产物要能
 * 「按名字找、看它还活着没」——
 * `service` = lab / staging 的地址（会停），`doc` = 阶段文档（分支一删就失效），
 * `evidence` = PR / commit，`image` / `report` = 截图与报告，`link` = 随口引用的网页。
 */
export interface WorkItemArtifact {
    id: string;
    /** 挂在哪个房（任务） */
    entityId: string;
    /** 挂在哪条WorkItem/目标下；空串 = 房间级（整个任务共用的东西） */
    workItemId: string;
    kind: 'service' | 'doc' | 'evidence' | 'image' | 'report' | 'link';
    url: string;
    /** 从地址截出来的文件名（兜底显示） */
    label: string;
    /** 一句话短描述（空串 = 没写，界面回退 `label`） */
    title: string;
    /** 归属的那条目标/WorkItem叫什么（`workItemId` 空时为空串） */
    workItemTitle: string;
    /** 归属的状态：`open` / `closed`（空 = 任务级） */
    workItemStatus: string;
    /** `gone` = 服务停了 / 文件被删了（由检查或人手动标） */
    status: 'live' | 'gone';
    createdAt: number;
    checkedAt: number | null;
}

export interface WorkItemDetailView {
    need: WorkItemItem;
    /**
     * @deprecated 一级账本（2026-12-09）之后没有子项了：服务端固定给空数组，
     * 保留这个键只为不让老前端崩。新代码别读它。
     */
    children: Array<{ id: string; workitem: string; status: 'open' | 'closed'; accept: string }>;
    /** 决策（journal 里 kind=decision 且挂在这条WorkItem上的）：谁定的、为什么 */
    decisions: JournalLineView[];
    /** 其它日志（progress / pitfall / review / learn）—— 当成「过程记录」 */
    notes: JournalLineView[];
}

/** journal 的一条（`workitem` 是它所属的WorkItem） */
export interface JournalLineView {
    seq: number;
    at: number;
    kind: string;
    text: string;
    workitem?: string;
}

/**
 * WorkItem账本的视图快照：平铺清单（按 seq）+ ready / closed。
 * 2026-12-28 批退役：不再有 `batch` 字段。
 */
export interface WorkItemBoardView {
    /** 全部条目，按书写顺序（seq） */
    rows: WorkItemItem[];
    /** **Work 级优先级 = 本 Work 的 WorkItems 的最大优先级投影**（P0 最高）；都没设时无此键 */
    priority?: WorkItemPriority;
    /** 现在能挑的：open */
    ready: string[];
    /** @deprecated 恒为空（留键兜底） */
    toFix: string[];
    /** @deprecated 恒为空（留键兜底） */
    toCheck: string[];
    /** 已经关闭的（界面上叫「历史」） */
    closed: string[];
}

/**
 * `workItems` 节原文（模型读到的就是它）。
 *
 * `mode` 说明服务端走的是哪条路：`full` 给全树，`summary` 是超过硬线后退成的摘要 ——
 * 界面要能把「为什么我看得到全树、模型只看到 ready」说清楚，否则容易以为上下文丢了。
 */
export interface WorkItemTextView {
    /** 原文（空字符串 = 这个任务还没有拆分，整节缺席） */
    text: string;
    /** 字符数（界面上标「≈ 多少 tok」用，与 ContextPanel 同一口径 *0.78） */
    chars: number;
    mode: 'full' | 'summary' | 'empty';
    /** 树行数（`full` 时才有意义；摘要形态是 0） */
    treeLines: number;
}

/** 库里那几张表的原始行 + 任务文档（`workItems.storage`）—— 不加工，界面「存储 / 任务」段直接摊开给人看 */
export interface WorkItemStorageView {
    /** `work_items` 的行（每条WorkItem一行，原样字段） */
    workItems: Array<Record<string, unknown>>;
    /** `work_works` 的行（数据；没有 = null） */
    work?: Record<string, unknown> | null;
}

/** 一条草稿（服务端 chats/drafts 的返回项） */
export interface DraftEntry {
    field: string;
    value: unknown;
    updatedAt: number;
}

/** 侧栏投影：列表接口比 Chat 多这几个字段（pendingAskTitles = 未结提问的题干，给侧栏 ? 的 tooltip） */
export type ChatRow = Chat & {
    /*
     * 域字段平铺（2026-12-11，u248）：名字 / 状态 / 归属 / 目录的**真源在域上**，
     * `data` 里那份是房间替它抄的快照。UI 逐步改读这些，最后一处换完再删 `data`。
     */
    title?: string;
    status?: string;
    projectId?: string;
    dir?: string;
    number?: number;
    hasDraft?: boolean;
    pendingAsks?: number;
    pendingAskTitles?: string[];
    lastActivityAt?: number;
    /**
     * 在跑成员数（侧栏每一行的呼吸态）。0 不写 —— 与 `pendingAsks` 同一约定。
     *
     * 只当**初值**用：真正的更新走全局活动流（`ActivityFrame`），这条字段让首屏 / 断线
     * 重连时不必等下一次 turn 起停才知道谁在跑。
     */
    running?: number;
    /**
     * 排着队的投递数（本房间所有成员之和：`queued` / `delivering`）。
     *
     * 与 `running` 同一约定（0 不写）：侧栏用它画一颗灰色「排队中」—— 包括重启后
     * 待续跑的那几条，以前这一段在界面完全看不见。
     */
    queued?: number;
    /**
     * 未读条数（`seq > 已读水位` 且不是我发的），见 `entity_read`（原 `room_read`，2026-12-10 改名）。
     *
     * 与 `pendingAsks` 同一约定（0 不写）：侧栏画一颗蓝点。
     * **它不参与「要你动手」的计数** —— 未读是“有结果了，去看看吧”，不是“卡住了”。
     */
    unread?: number;
    /**
     * 上一轮出错的成员数（在跑的不算）。
     *
     * 侧栏任务图标的颜色靠它：表格里写「出错」、侧栏图标却没事，两处会不一致
     * （用户 2026-11-26 报的）。与 `bots.rows` 的 `needs-attention` 同源（`turnLookupOf`）。
     */
    broken?: number;
    /**
     * 「最新一条投递失败」的成员数（侧栏「未送达」标记）。0 不写。
     *
     */
};

/** 系统维护任务一行（配置页「维护任务」；形状直接取 protocol 的 schema 推断） */
export type MaintenanceTaskRow = z.infer<typeof MaintenanceTaskRowSchema>;

/** `skills.list` 的一行（某个来源层里的一条技能） */
export interface SkillListRow {
    readonly name: string;
    readonly desc: string;
    /** `project` / `bundled` / `custom` / `global` */
    readonly source: string;
    readonly path: string;
}

/** `skills.read` 的回包：技能正文（UI 悬停卡片看源码用；读不了时只有 path） */
export interface SkillReadRow {
    readonly name: string;
    readonly desc: string;
    /** `project` / `bundled` / `custom` / `global`（技能层级） */
    readonly source: string;
    readonly path: string;
    /** SKILL.md 正文（去 frontmatter） */
    readonly content?: string;
    /** SKILL.md 原文（含 frontmatter；编辑器模式用） */
    readonly raw?: string;
}

/** 连接断开 / 重连窗口里的 RPC 失败 → 人话（别把 `Client disposed` / `rpc 连接断开` 原样甩给用户） */
function friendlyCallError(error: unknown): unknown {
    const message = error instanceof Error ? error.message : String(error ?? '');
    const code = (error as { code?: unknown } | null)?.code;
    const disconnected =
        code === 'DISPOSED' ||
        /Client disposed/i.test(message) ||
        /rpc 连接(断开|超时|已关闭)/.test(message);
    if (!disconnected) return error;
    return new Error('连接已断开（正在自动重连，连上后会自动补齐）');
}

export class RpcChatClient implements ChatClient {
    private readonly hub: StreamHub;

    constructor(options: RpcChatClientOptions = {}) {
        this.hub = new StreamHub({
            // exactOptionalPropertyTypes：不传就不带这个键
            // oxlint-disable-next-line no-useless-spread
            ...(options.rpcUrl === undefined ? {} : { rpcUrl: options.rpcUrl }),
        });
    }

    /** 收掉那条连接（测试 / 应用卸载时用） */
    close(): void {
        this.hub.close();
    }

    /** 命令面：`diy.<method>`（每个请求都带 wire context：操作者 = 人，via = ui） */
    private call<T>(method: string, input: unknown): Promise<T> {
        return this.hub
            .invoke<T>(`diy.${method}`, input, { header: { actor: HUMAN_ACTOR, via: 'ui' } })
            .catch((error: unknown) => {
                throw friendlyCallError(error);
            });
    }

    // ── 命令面（UI 直接用：store / drafts / TaskPanel）──────────────

    readonly chat = {
        list: (): Promise<ChatRow[]> => this.call('chat.list', {}),
        /** 单取一个房间（与 list 同形状）；worker Session 也能取（不在 list 里 / 不进侧栏）；找不到 = null */
        get: (id: string): Promise<ChatRow | null> => this.call('chat.get', { id }),
        /*
         * 建 / 改 / 删 **已移到 `works.*` / `projects.*`**（2026-12-11，u248）：
         * 那是域写入，不是「房间」的动作。这里只留会话级的三件事（列 / 发言 / 未读水位）。
         */
        /**
         * 上报未读水位（房间打开且页面可见时由 UI 调）。
         * 服务端只前进不后退，所以重复 / 迟到的上报都安全。
         */
        markRead: (id: string, seq?: number): Promise<unknown> =>
            this.call('chat.markRead', seq === undefined ? { id } : { id, seq }),
        /** 每个席位一行状态（在跑 / 等你回答 / 上一轮出错 / 空闲）；L2 与 L3 读同一份 */
        botRows: (): Promise<{ rows: BotRow[] }> => this.call('chat.botRows', {}),
        /** 全部 bot 的身份（名字 / 颜色 / 人格 / 模型；名字由服务端从依附对象现算） */
        bots: (): Promise<Bot[]> => this.call('chat.bots', {}),
        /** 给某个 bot 设模型（这一行就是它的全部配置，没有模板可继承） */
        setModel: (input: {
            botId: string;
            /** 不传 = 不动（只改 effort / 重置为缺省时用） */
            modelKey?: string | null;
            reasoningEffort?: string | null;
        }): Promise<unknown> => this.call('chat.setModel', input),
        /** 批量「继续」：给选中的 bot 各发一条；已在跑的跳过 */
        retry: (
            targets: ReadonlyArray<{ botId: string }>,
        ): Promise<{
            started: Array<{ botId: string }>;
            skipped: Array<{ botId: string; reason: string }>;
        }> => this.call('chat.retry', { targets: [...targets] }),
        /** 预估下一次请求（system / tools / messages + 变量增量）与相对上一次实际请求的 diff */
        nextRequest: (id: string, draft?: string): Promise<NextRequestPreview> =>
            this.call('chat.nextRequest', { id, ...(draft === undefined || draft === '' ? {} : { draft }) }),
        /** 会话消息原文（按轮）：模型真正读到的每条 message（含 vars 增量 / notify / chat / tool / reasoning） */
        sessionMessages: (input: {
            id: string;
            botId?: string;
            turns?: number;
            turnFrom?: number;
            turnTo?: number;
            includeRetired?: boolean;
        }): Promise<unknown> => this.call('chat.sessionMessages', input),
        /** 房间历史（items / total / hasMore） */
        history: (
            id: string,
            limit?: number,
        ): Promise<{
            items: Array<Record<string, unknown>>;
            total?: number;
            hasMore?: boolean;
        }> => this.call('chat.history', { id, ...(limit === undefined ? {} : { limit }) }),
    };

    /** 任务（Work）的增删改 + 列表（批 11 / u43：Work 无房，列表分离出来；2026-12-28 u80 去聚焦删 focus） */
    readonly works = {
        /** Work 列表（works.list）：Work 不在 chat.list 里了，侧栏 Work 行 / 工作视图用它（带 lastActivityAt） */
        list: (input: { projectId?: string } = {}): Promise<{ works: WorkRow[] }> => this.call('works.list', input),
        create: (input: {
            projectId: string;
            title: string;
            dir?: string;
            /** 工作类型 id（项目工作规范 types 里的一条）：给了就等价建后 setWorkType（挂该 type 的 flow） */
            type?: string;
            /** 必填：至少 1 条 WorkItem，每条带 priority（建 Work 时一起建，状态 open） */
            workItems: Array<{ workitem: string; priority: 'P0' | 'P1' | 'P2' | 'P3' }>;
        }): Promise<WorkRow> =>
            this.call('works.create', input),
        update: (input: {
            id: string;
            title?: string;
            status?: 'open' | 'closed';
            /** Work 级模型覆盖（null = 清掉、回继承 dir bot） */
            modelKey?: string | null;
            /** Work 级推理强度覆盖（null = 清掉） */
            reasoningEffort?: string | null;
            /** Work 级指令覆盖（null / 空串 = 清掉） */
            instructions?: string | null;
            /** Work 意图（Work #347 u1）：active = 在办（默认，watch 巡检）| parked = 已搁置（watch 不扫） */
            intent?: 'active' | 'parked';
            /** 批 24 v3：工作流（flow id）= 工作流态；null = 普通态（默认工作态） */
            flowId?: string | null;
            /** 批 24 v3：审批挡覆写（auto / human）；null = 跟随全局默认 */
            approvalMode?: ApprovalMode | null;
            data?: Record<string, unknown>;
        }): Promise<WorkRow> => this.call('works.update', input),
        remove: (id: string): Promise<{ deleted?: string[] }> => this.call('works.remove', { id }),
        /** Work 级验收 / 结案（done WorkItem 全 closed + Work 归档）；操作者由请求 header 带（人） */
        accept: (id: string, note?: string): Promise<{ ok: boolean; status: 'closed' }> =>
            this.call('works.accept', {
                id,
                ...(note === undefined || note.trim() === '' ? {} : { note: note.trim() }),
            }),
        /** Work 级打回（done WorkItem 回 open；原因写 journal） */
        reject: (id: string, reason?: string): Promise<{ ok: boolean; status: 'open' }> =>
            this.call('works.reject', {
                id,
                ...(reason === undefined ? {} : { reason }),
            }),
        /**
         * 某个 Work 的全部事件（`work_events`：worker 节点 / 评审回执 / 工作流阶段；按 seq 正序）。
         * 历史 / 回执的唯一读口；当前态（执行者 / 评审态 / flow 游标）在 Work 行上。
         */
        events: (id: string): Promise<{ events: WorkEventRow[] }> => this.call('works.events', { id }),
        /** 动态步骤（work_steps；Work #283 试验）：只读列表，左栏 Work 卡片展示用 */
        steps: {
            list: (workId: string): Promise<{ steps: WorkStepRow[] }> =>
                this.call('works.steps.list', { workId }),
        },
        /** 工作目录（taskDir = 白板 / 数据交换；Work #352 u8）：路径 + 顶层条目 + brief.md 全文（只读） */
        workDir: (id: string): Promise<{
            workDir: string;
            exists: boolean;
            brief?: string;
            entries: Array<{ name: string; kind: 'file' | 'dir'; size?: number; count?: number }>;
        }> => this.call('works.workDir', { id }),
        /** 工作目录里看单个文件（只读预览：≤256KB、二进制 / 非文本不预览） */
        workDirFile: (
            id: string,
            path: string,
        ): Promise<{ path: string; size: number; kind: 'text' | 'binary' | 'too-large'; content?: string }> =>
            this.call('works.workDirFile', { id, path }),
    };

    /** 状态箱（Work #347 u2）：统一 notice 列表（待处理/已确认/已解决）+ 人轴 ack/unack */
    readonly notices = {
        list: (
            input: {
                view?: NoticeView;
                channel?: string;
                level?: NoticeRow['level'];
                subjectId?: string;
                q?: string;
                limit?: number;
                offset?: number;
            } = {},
        ): Promise<{
            notices: NoticeRow[];
            counts: NoticeCounts;
            total: number;
            channels: string[];
            badge: number;
        }> =>
            this.call('notices.list', input),
        ack: (
            id: string,
            kind: NoticeAckKind,
            reason?: NoticeIgnoreReason,
        ): Promise<{ notice: NoticeRow }> =>
            this.call('notices.ack', {
                id,
                kind,
                ...(reason === undefined ? {} : { reason }),
            }),
        unack: (id: string): Promise<{ notice: NoticeRow }> => this.call('notices.unack', { id }),
    };

    /** 项目的增删改（同上） */
    readonly projects = {
        create: (input: { name: string; dir?: string; workSpecId?: string }): Promise<Chat> =>
            this.call('projects.create', input),
        update: (input: {
            id: string;
            name?: string;
            workSpecId?: string;
            /** project bot 审批挡（2026-12-30 Work #276）：auto / human / null（跟随全局）；不传 = 不改 */
            approvalMode?: ApprovalMode | null;
            data?: Record<string, unknown>;
        }): Promise<Chat> => this.call('projects.update', input),
        remove: (id: string): Promise<{ deleted?: string[] }> => this.call('projects.remove', { id }),
        /** 弹系统目录选择器（u70）：返回 { dir: string | null, reason? } */
        pickDirectory: (prompt?: string): Promise<{ dir: string | null; reason?: string }> =>
            this.call('projects.pickDirectory', { ...(prompt === undefined ? {} : { prompt }) }),
    };

    readonly drafts = {
        list: (owner: string): Promise<{ drafts: DraftEntry[] }> => this.call('drafts.list', { owner }),
        put: (owner: string, field: string, value: unknown): Promise<{ updatedAt: number }> =>
            this.call('drafts.put', { owner, field, value }),
        remove: (owner: string, field: string): Promise<unknown> => this.call('drafts.remove', { owner, field }),
    };

    readonly journal = {
        list: (id: string, limit?: number): Promise<{ entries: unknown[] }> =>
            this.call('journal.list', { id, ...(limit === undefined ? {} : { limit }) }),
    };

    /**
     * 模型面。`list` 给选模型器（只要「现在能选什么」）；`config` 起是配置页（写侧）。
     *
     * 写方法的回包一律是**重算后的整页快照** —— 界面拿到就直接替换，不再自己拼状态。
     * `saveAccount` 多一层 `{ config, saved }`：`saved.chars` 是 key 的长度，原值永远不回来。
     */
    /**
     * 压缩运行配置（2026-12-09 用户：自动压缩没法测）。
     *
     * `triggerTokens` = 自动压缩的触发线；`null` 恢复缺省（按窗口推算）。
     * 对老服务端（没有这一组）会抛 —— 调用方自己 try 住（界面只在设置页调它）。
     */
    /**
     * 系统维护任务（#136）：配置页「维护任务」这一页。
     *
     * `run` / `stop` 都是异步执行 —— 返回的是启动 / 停止后的快照，任务本身在后台跑
     * （进度 / 下次运行 / 最近记录靠刷新 `list` 看）。
     */
    readonly maintenance = {
        list: (): Promise<{ tasks: MaintenanceTaskRow[] }> => this.call('maintenance.list', {}),
        run: (id: string): Promise<{ task: MaintenanceTaskRow }> => this.call('maintenance.run', { id }),
        stop: (id: string): Promise<{ task: MaintenanceTaskRow }> => this.call('maintenance.stop', { id }),
        config: (input: {
            id: string;
            enabled?: boolean;
            intervalHours?: number;
            params?: Record<string, number>;
        }): Promise<{ task: MaintenanceTaskRow }> => this.call('maintenance.config', input),
    };

    readonly compactConfig = {
        get: (): Promise<CompactConfig> => this.call('compact.get', {}),
        save: (input: CompactConfigPatch): Promise<CompactConfig> => this.call('compact.save', input),
    };

    /** 项目文档挂载（项目页「文档挂载」）：真源 = `<项目目录>/.diy/mounts.yaml` */
    readonly docs = {
        list: (projectId: string): Promise<{ mounts: DocMountInfo[] }> => this.call('docs.list', { projectId }),
        add: (projectId: string, path: string): Promise<{ added: boolean; mounts: DocMountInfo[] }> =>
            this.call('docs.add', { projectId, path }),
        remove: (projectId: string, path: string): Promise<{ removed: boolean; mounts: DocMountInfo[] }> =>
            this.call('docs.remove', { projectId, path }),
    };

    readonly models = {
        list: (): Promise<ModelCatalogSnapshot> => this.call('models.list', {}),
        /**
         * opencode-go 套餐限额（`GET /inference/go/v1/usage`，只读、零 token 成本）。
         * 后端按账号缓存 60s；`refresh: true` 跳过缓存立刻重查。
         */
        goUsage: (input: { refresh?: boolean } = {}): Promise<GoUsageSnapshotPayload> =>
            this.call('models.goUsage', input),
        config: (): Promise<ModelConfigSnapshot> => this.call('models.config', {}),
        refreshSnapshot: (): Promise<ModelConfigSnapshot> => this.call('models.refreshSnapshot', {}),
        saveProvider: (input: {
            providerId: string;
            kind?: 'std' | 'custom';
            spec?: { id?: string; npm?: string; api?: string };
            models?: Record<string, { name?: string; contextWindow?: number; cost?: ModelCostView }>;
            filter?: { include?: string[] | null; exclude?: string[] | null };
        }): Promise<ModelConfigSnapshot> => this.call('models.saveProvider', input),
        removeProvider: (providerId: string): Promise<ModelConfigSnapshot> =>
            this.call('models.removeProvider', { providerId }),
        saveAccount: (input: {
            providerId: string;
            name: string;
            value: string;
            kind?: 'std' | 'custom';
        }): Promise<{ config: ModelConfigSnapshot; saved: { providerId: string; name: string; chars: number } }> =>
            this.call('models.saveAccount', input),
        renameAccount: (input: { providerId: string; from: string; to: string }): Promise<ModelConfigSnapshot> =>
            this.call('models.renameAccount', input),
        removeAccount: (input: { providerId: string; name: string }): Promise<ModelConfigSnapshot> =>
            this.call('models.removeAccount', input),
        saveDefaultModel: (modelKey: string | null): Promise<ModelConfigSnapshot> =>
            this.call('models.saveDefaultModel', { modelKey }),
        saveVisionModel: (modelKey: string | null): Promise<ModelConfigSnapshot> =>
            this.call('models.saveVisionModel', { modelKey }),
        saveSource: (input: {
            id: string;
            url?: string;
            file?: string;
            enabled?: boolean;
        }): Promise<ModelConfigSnapshot> => this.call('models.saveSource', input),
        removeSource: (id: string): Promise<ModelConfigSnapshot> => this.call('models.removeSource', { id }),
        sourceProvider: (input: { sourceId: string; providerId: string }): Promise<{ provider: unknown }> =>
            this.call('models.sourceProvider', input),
    };

    /**
     * 故障注入（模型请求 + 上下文/缓存；2026-12-21 起 prod 也可用）。
     *
     * 注入器由 `createDiyApp` 缺省装配，界面也不再按 `import.meta.env.DEV` 门控。
     */
    readonly dev = {
        state: (): Promise<unknown> => this.call('dev.state', {}),
        apply: (input: { faults: string[] }): Promise<unknown> => this.call('dev.apply', input),
        off: (): Promise<unknown> => this.call('dev.off', {}),
        presets: (): Promise<unknown> => this.call('dev.presets', {}),
        simulateNotice: (input: {
            mode: 'stateful' | 'once';
            channel?: string;
            kind?: string;
            title: string;
            body?: string;
            level?: 'silent' | 'inbox' | 'os';
            evidence?: Record<string, unknown>;
            resolveAfterSeconds?: number;
        }): Promise<{ notice: NoticeRow }> => this.call('dev.simulateNotice', input),
    };

    /**
     * 前端遥测：浏览器侧发现的异常活动（DOM 干扰）上报到服务端，落 OTel 日志 + /metrics。
     * 不抛给调用方的事由业务侧兜（上报失败不影响页面）。
     */
    readonly telemetry = {
        domIncident: (input: {
            signature: string;
            attribution: 'external_interference' | 'unknown' | 'app_error';
            source: 'translate' | 'extension' | 'unknown';
            severity: 'blocking' | 'non-blocking';
            occurrences?: number;
            message?: string;
            stack?: string;
            componentStack?: string;
            evidence?: Record<string, unknown>;
        }): Promise<unknown> => this.call('telemetry.domIncident', input),
    };

    /**
     * 用量花费：看板与 `diy usage summary` **同一份数**（都读 `turn_settlements.cost`）。
     *
     * 无价轮不参与金额合计（`cost` 为空），单独计在 `unpricedTurns` —— 别把二者相加再除。
     */
    readonly usage = {
        summary: (input: {
            from?: number;
            to?: number;
            groupBy?: 'day' | 'model' | 'chat' | 'bot';
            /** 只看这一个房间：`groupBy:'bot'` 是全实例按 bot 合，要答「**这次 run** 花了多少」必须收窄 */
            chatId?: string;
        }): Promise<UsageSummaryPayload> => this.call('usage.summary', input),
    };

    /**
     * 压缩结算账（`agent_context_compactions`）：每次压缩 = 关一个上下文段，流一行结算。
     * 只读；面板「压缩记录」与审计用。
     */
    readonly compactions = {
        list: (
            input: {
                chatId?: string;
                botId?: string;
                contextId?: string;
                limit?: number;
            } = {},
        ): Promise<{ compactions: ContextCompactionPayload[] }> => this.call('compactions.list', input),
        /** 只读诊断（不自动改配置） */
        diagnose: (input: { chatId?: string; botId?: string; limit?: number } = {}): Promise<unknown> =>
            this.call('compactions.diagnose', input),
        /** 压缩后召回指标（只读） */
        recall: (
            input: {
                chatId?: string;
                botId?: string;
                limit?: number;
                withinTurns?: number;
            } = {},
        ): Promise<unknown> => this.call('compactions.recall', input),
    };

    /**
     * 后台作业（run 表）：与 agent 的 `job list` / `job kill` 同一份账本。
     *
     * 界面拿它画「现在在跑什么」——在此之前这张表只存在于 agent 的对话里，
     * 人看不见（只能等模型自己想起来调 `job status`）。
     */
    readonly jobs = {
        list: (): Promise<{ rows: JobRunRow[] }> => this.call('jobs.list', {}),
        kill: (id: string): Promise<{ ok: boolean }> => this.call('jobs.kill', { id }),
        /** 一条 run 的输出尾巴（`found:false` = 账本里没这条了） */
        tail: (
            id: string,
            lines?: number,
        ): Promise<{ found: boolean; tail?: { text: string; lines: number; droppedBytes: number } }> =>
            this.call('jobs.tail', { id, ...(lines === undefined ? {} : { lines }) }),
    };

    /**
     * 启动恢复清单（2026-12-08）：上次退出时还挂在半路的东西。
     *
     * `list` 只读（不构造房间 actor、不发指令），所以拿生产库副本起来时看一眼也安全；
     * `run` 才会真动手（发指令 / 推工作流）—— 那是人在清单上勾选之后的事。
     */
    readonly recovery = {
        list: (): Promise<{
            /** 清单对应的启动时刻（前端指纹的一部分：同一份清单只提示一次） */
            bootAt?: number;
            chats: Array<{ id: string; title: string; messages: number }>;
            runs: Array<{
                id: string;
                title: string;
                chatId: string | null;
                currentStage: string | null;
                updatedAt: number;
            }>;
        }> => this.call('recovery.list', {}),
        /** 恢复选中的那几条（房间 = 续跑未投递消息；runs = 把工作流接着推） */
        run: (input: { chats?: string[]; runs?: string[] }): Promise<{ chats: string[]; runs: string[] }> =>
            this.call('recovery.run', input),
    };

    /**
     * Work 的执行者（worker；Work #281：执行者并回 Work 行，1:1）。
     * 每个 WorkerRecord 带 sessionId —— 打开它的 `chat.history(sessionId)` 就是 worker 会话。
     */
    readonly worksWorker = {
        list: (input: {
            workId?: string;
            workIds?: string[];
            workerBotId?: string;
            /** false = 只要执行者行，不算 activity 投影 */
            activity?: boolean;
        } = {}): Promise<{ workers: Array<Record<string, unknown>>; activity?: Record<string, unknown> }> =>
            this.call('works.worker.list', input) as Promise<{
                workers: Array<Record<string, unknown>>;
                activity?: Record<string, unknown>;
            }>,
    };

    /**
     * 任务的WorkItem账本树。**只读**：writer 只有 agent 的 `workitem_*` 工具，
     * 界面是旁观窗口 —— 想改就在聊天里说。
     */
    readonly workItems = {
        list: (id: string): Promise<WorkItemBoardView> => this.call('workItems.list', { id }),
        /** 一次取多个 Work 的账本（批量版 `list`；key = 任务房间 id） */
        boards: (ids: string[]): Promise<{ boards: Record<string, WorkItemBoardView> }> =>
            this.call('workItems.boards', { ids }) as Promise<{ boards: Record<string, WorkItemBoardView> }>,
        /** 一条WorkItem的全貌：WorkItem + 决策 + 过程记录 */
        get: (id: string, workItemId: string): Promise<WorkItemDetailView> =>
            this.call('workItems.get', { id, workItemId }),
        /** 库里存的那几行（真源，不加工）：界面上「数据」面板用它当场核对投影 */
        /** 模型实际读到的 `workItems` 节原文（YAML）：树视图与图视图共用这一段，不是两份 */
        text: (id: string): Promise<WorkItemTextView> => this.call('workItems.text', { id }),
        /** 库里那几行（work_items / work_works 原样）：与 `text` 对照着看，确认「存」与「拼」是两件事 */
        storage: (id: string): Promise<WorkItemStorageView> => this.call('workItems.storage', { id }),
        /** 产物清单（lab 地址 / 阶段文档 / PR / 截图）：`workItemId` 给了就只要挂在它名下的 + 房间级的 */
        artifacts: (id: string, workItemId?: string): Promise<{ rows: WorkItemArtifact[] }> =>
            this.call('workItems.artifacts', { id, ...(workItemId === undefined ? {} : { workItemId }) }),
        /**
         * 人改WorkItem正文（2026-12-10 用户裁：「WorkItem变为可以人工修改」）。
         *
         * 只动 `workitem` 一格 —— 改口径不该顺手把 todo 勾和状态也改了。
         */
        setWorkItem: (id: string, workItemId: string, workitem: string): Promise<{ ok: boolean; workitem: string }> =>
            this.call('workItems.setWorkItem', { id, workItemId, workitem }),
        /** 人设 / 清一条WorkItem的优先级（`null` = 清除 / 未设）；Work 级优先级 = WorkItems 最大优先级投影 */
        setPriority: (
            id: string,
            workItemId: string,
            priority: WorkItemPriority | null,
        ): Promise<{ ok: boolean; priority: WorkItemPriority | null }> =>
            this.call('workItems.setPriority', { id, workItemId, priority }),
        /**
         * 人自己关闭 / 重开一条（**关闭权在人**）。`closed: false` = 重开。
         *
         * 与 agent 的 `workitem_upsert` 不同：人关一条没完成的条目就是**取消**，不查验收。
         */
        close: (id: string, workItemId: string, closed = true): Promise<{ ok: boolean; status: 'open' | 'closed' }> =>
            this.call('workItems.close', { id, workItemId, closed }),
        /** 人删掉一条WorkItem（真删；误记 / 不做 / 重复时用） */
        remove: (id: string, workItemId: string): Promise<{ ok: boolean }> =>
            this.call('workItems.remove', { id, workItemId }),
        /** 跨 Work 移动一条 WorkItem（零碎需求归并到合适 Work；目标 Work 重新分配 id / 号） */
        move: (
            id: string,
            workItemId: string,
            toWorkId: string,
        ): Promise<{ ok: boolean; item: Record<string, unknown> }> =>
            this.call('workItems.move', { id, workItemId, toWorkId }),
    };

    /**
     * 工作流 + 工作规范（全局配置 `<home>/flow/`，批 24 v3）：每个写方法都回整张配置。
     */
    readonly flows = {
        list: (): Promise<FlowCatalog> => this.call('flows.list', {}),
        saveSpec: (input: {
            id?: string;
            name: string;
            flows: string[];
        }): Promise<FlowCatalog & { spec: WorkSpecDef }> => this.call('flows.saveSpec', input),
        removeSpec: (id: string): Promise<FlowCatalog> => this.call('flows.removeSpec', { id }),
        resetSpec: (id: string): Promise<FlowCatalog> => this.call('flows.resetSpec', { id }),
        saveFlow: (input: {
            id?: string;
            name: string;
            /** 总描述（不给 = 沿用已有；空串 = 清掉） */
            desc?: string;
            steps: Array<{ id: string; title: string; hint?: string }>;
        }): Promise<FlowCatalog & { flow: FlowDef }> => this.call('flows.saveFlow', input),
        archiveFlow: (id: string): Promise<FlowCatalog> => this.call('flows.archiveFlow', { id }),
        unarchiveFlow: (id: string): Promise<FlowCatalog> => this.call('flows.unarchiveFlow', { id }),
        resetFlow: (id: string): Promise<FlowCatalog> => this.call('flows.resetFlow', { id }),
        /** 配置页「源码」视图：`<home>/flow/` 实际落盘文件原文 */
        source: (): Promise<{ files: Array<{ path: string; content: string }> }> => this.call('flows.source', {}),
        settings: (): Promise<FlowSettings> => this.call('flows.settings', {}),
        saveSettings: (input: FlowSettings): Promise<FlowSettings> => this.call('flows.saveSettings', input),
        /** 推进 Work 当前 flow 阶段（末阶段 → 走完 null）；reason 可选写进 flow 事件 */
        advance: (id: string, reason?: string): Promise<{ ok: boolean; work: Record<string, unknown> }> =>
            this.call('flows.advance', { id, ...(reason === undefined || reason.trim() === '' ? {} : { reason }) }),
        /** 跳过 Work 当前 flow 阶段；reason 可选写进 flow 事件 */
        skip: (id: string, reason?: string): Promise<{ ok: boolean; work: Record<string, unknown> }> =>
            this.call('flows.skip', { id, ...(reason === undefined || reason.trim() === '' ? {} : { reason }) }),
        /** 待评估 → 选一个阶段 */
        assess: (id: string, to: string): Promise<{ ok: boolean; work: Record<string, unknown> }> =>
            this.call('flows.assess', { id, to }),
        /** 打回到更早的阶段（只能往回） */
        reject: (id: string, to: string, reason?: string): Promise<{ ok: boolean; work: Record<string, unknown> }> =>
            this.call('flows.reject', {
                id,
                to,
                ...(reason === undefined ? {} : { reason }),
            }),
        /** 执行事件（work_flow_events，只追加历史） */
        events: (id: string): Promise<{ events: FlowEventRecord[] }> => this.call('flows.events', { id }),
    };

    /**
     * 技能清单（2026-12-12）：给输入框的 `+` 菜单与 `/skill:<名>` 补全用。
     *
     * 只回名字 / 一句说明 / 来源（正文不进这条路径 —— 那是模型 `skill` 工具的事）。
     * `chatId` 必传：技能跟 cwd 走，服务端按房间算。
     */
    readonly skills = {
        list: (input: { chatId?: string }): Promise<{ rows: SkillListRow[] }> => this.call('skills.list', input),
        /** 按需读一条技能正文（输入框 skill chip 悬停卡片） */
        read: (input: { chatId?: string; name: string }): Promise<SkillReadRow> => this.call('skills.read', input),
    };

    // ── ChatClient ──────────────────────────────────────────────

    /**
     * 拉一个房间的快照。
     *
     * `limit` 缺省 = 服务端缺省（只发最近 400 条）；传 `0` = **全量**（用户点“加载更早的”）。
     * 见 `Snapshot.truncated` 的注释：6000 条的房间里全量回包 5.7 MB，parse + 渲染 2~5 秒。
     */
    async load(entityId: string, options?: { limit?: number }): Promise<Snapshot> {
        const history = await this.call<{
            items: Item[];
            deliveries: Delivery[];
            asks: Snapshot['asks'];
            answered: Snapshot['answeredAsks'];
            speaking?: Snapshot['speaking'];
            runningTurns?: Snapshot['runningTurns'];
            progress?: Snapshot['progress'];
            turnSettlements?: Snapshot['turnSettlements'];
            total?: number;
            hasMore?: boolean;
        }>('chat.history', { id: entityId, ...(options?.limit === undefined ? {} : { limit: options.limit }) });
        return {
            items: history.items,
            ...(history.total === undefined ? {} : { totalItems: history.total }),
            ...(history.hasMore === true ? { truncated: true } : {}),
            deliveries: history.deliveries,
            asks: history.asks ?? [],
            answeredAsks: history.answered ?? [],
            // 老服务端没有这个字段：留 undefined（客户端退回倒推，见 Snapshot.speaking）
            ...(history.speaking === undefined ? {} : { speaking: history.speaking }),
            // 同上：老服务端没有 runningTurns 时客户端退回用条目时刻
            ...(history.runningTurns === undefined ? {} : { runningTurns: history.runningTurns }),
            // 快照那一刻「在干什么」（2026-12-13）：不给的话首屏只能等下一次事实变化
            ...(history.progress === undefined ? {} : { progress: history.progress }),
            // 每一轮的结算事实（落盘）：没有它的老服务端 = 历史轮次没有结算行（与 11-27 之前同形）
            ...(history.turnSettlements === undefined ? {} : { turnSettlements: history.turnSettlements }),
        };
    }

    /** 常驻订阅：重连 / 退避 / `ready` 全在 StreamHub；这里只说「我要看哪个房间」 */
    watch(entityId: string, onEvent: (event: StreamEvent) => void): () => void {
        return this.hub.subscribe(topicOf(entityId), onEvent);
    }

    /** 实例级活动（谁在跑 / 几个作业在跑）：一条流汇报全实例，首帧就是当前快照 */
    subscribeActivity(onFrame: (frame: ActivityFrame) => void): () => void {
        return this.hub.subscribeActivity(onFrame);
    }

    /** WS 连接状态（首次连上 / 重连 / 断开）：恢复提示等旁路 UI 靠它重拉 */
    subscribeConnection(listener: (connected: boolean) => void): () => void {
        return this.hub.onConnectionChange(listener);
    }

    async sessions(entityId: string): Promise<SessionInfo[]> {
        const data = await this.call<{ sessions: SessionInfo[] }>('chat.sessions', { id: entityId });
        return data.sessions;
    }

    async compact(
        entityId: string,
        botId: string,
        options: { keepTurns?: number; strategy?: 'recall' | 'summary' | 'reset' } = {},
    ): Promise<CompactOutcome> {
        return this.call<CompactOutcome>('chat.compact', { id: entityId, botId, ...options });
    }

    async compactEstimate(
        entityId: string,
        botId: string,
        options: { keepTurns?: number; strategy?: 'recall' | 'summary' } = {},
    ): Promise<CompactEstimate> {
        return this.call<CompactEstimate>('chat.compactEstimate', { id: entityId, botId, ...options });
    }

    async answerAsk(entityId: string, askId: string, answer: AskAnswer): Promise<void> {
        await this.call('asks.answer', { id: entityId, askId, answer });
    }

    async cancelAsk(entityId: string, askId: string): Promise<void> {
        await this.call('asks.cancel', { id: entityId, askId });
    }

    async post(entityId: string, command: Command, onEvent: (event: StreamEvent) => void): Promise<void> {
        if (command.kind === 'cancel') {
            await this.call('chat.cancel', {
                id: entityId,
                ...(command.botId === undefined ? {} : { botId: command.botId }),
            });
            onEvent({ kind: 'done' });
            return;
        }
        if (command.kind !== 'send') return;

        // 先确保这个房间的流已经开着再发：否则「受理即返」之后的第一条事件可能没人接。
        // 失败也无所谓 —— 消息必须送到，事件由重连后的 ready + 补拉快照兜。
        await this.hub.ensure(topicOf(entityId));
        await this.call('chat.send', {
            chatId: entityId,
            text: command.text,
            ...(command.attachments === undefined ? {} : { attachments: command.attachments }),
            // 来源由 RPC 上下文（header actor + via）派生，入参不再传 source（Work #336 u1）
        });
    }

    /**
     * 上传一份字节（粘贴 / 拖拽 / 选图）→ 落 blobs → 拿回 ref。
     *
     * 为什么从界面直传而不是先落进消息：一次发送可能带几张图，任何一张失败都该在
     * 「发送之前」就报错（用户还看得见它），而不是发出去之后在气泡里出现一个裂图。
     */
    async putAttachment(input: {
        name?: string;
        mime?: string;
        bytes: Uint8Array;
        source?: 'paste' | 'drop' | 'pick' | 'tool';
    }): Promise<AttachmentRef> {
        return this.call<AttachmentRef>('attachment.put', {
            base64: toBase64(input.bytes),
            ...(input.name === undefined ? {} : { name: input.name }),
            ...(input.mime === undefined ? {} : { mime: input.mime }),
            ...(input.source === undefined ? {} : { source: input.source }),
        });
    }

    /** 取回附件内容（显示缩略图 / 原图） */
    readAttachment(ref: AttachmentRef): Promise<{ base64: string; mime: string }> {
        return this.call<{ base64: string; mime: string }>('attachment.get', { ref });
    }
}

/**
 * 字节 → base64（走 JSON 通道的唯一办法）。
 *
 * 分块 `String.fromCharCode(...)`：一次性展开几十万个参数会撞引擎的实参上限
 * （`RangeError: Maximum call stack size exceeded`），1~3 MB 的截图足够触发。
 */
function toBase64(bytes: Uint8Array): string {
    const CHUNK = 0x8000;
    let binary = '';
    for (let offset = 0; offset < bytes.byteLength; offset += CHUNK) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + CHUNK));
    }
    return btoa(binary);
}

export { StreamHub, topicOfChat, type StreamHubOptions } from './hub';
/** 目录视图形状在 protocol（服务端与界面共用一份），这里顺手透出，界面不用多装一个依赖 */
export type {
    ModelCatalogModel,
    ModelCatalogProvider,
    ModelCatalogSnapshot,
    ModelConfigAccount,
    ModelConfigModel,
    ModelConfigProvider,
    ModelConfigSnapshot,
    ModelCostView,
} from '@diy-agent/protocol';
