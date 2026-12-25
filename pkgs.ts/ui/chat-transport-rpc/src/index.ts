// Diy2Client —— ChatClient 的 **RPC 实现**（命令走 `diy2.*`，事件走同一条 WS 的 chat 流）。
//
// 历史：这个包以前叫 chat-transport-http，命令是 REST；P2 之后浏览器侧不再有 REST
// （只留 `/api/info` 给探活）。包名暂时保留，避免一次跨包重命名掩盖真正的改动。
//
// 一条连接两用：
//   · 命令：`diy2.chat.list` / `diy2.chat.send` …（unary，受理即返）
//   · 事件：`chat({ chat })` 的 server-stream（见 ./hub）
// 断线重连、等待首次连接、取消都在 StreamHub 里；这里只做「方法名 + 类型」。

import { MaintenanceTaskRowSchema } from '@diy-agent/protocol';
import type { z } from 'zod';

import type {
    AskAnswer,
    ChatClient,
    Command,
    CompactEstimate,
    CompactOutcome,
    Delivery,
    Item,
    Chat,
    LoopModeView,
    SessionInfo,
    Snapshot,
    StreamEvent,
} from '@diy-agent/chat-core';

import type {
    ActivityFrame,
    ApprovalMode,
    AttachmentRef,
    BatchFlowView,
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
} from '@diy-agent/protocol';

export type { Bot, BotRow, JobRunRow };
export type { BotOutcome } from '@diy-agent/protocol';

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

/** 2026-12-25 过渡参数（见 protocol ActorParam）：前端（界面）的写操作都是人点的 */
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
 * 需求账本树上的一个节点（与 `@diy-agent/entity-runtime` 的 `RequirementBoardRow` 同形）。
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
export interface RequirementItem {
    id: string;
    /**
     * 给人看的**任务内编号**（`#3`）：创建时分配、永不复用。
     * `id` 是机器键（工具/父引用/URL），`number` 是人话里念的那个号 —— 两者别混。
     */
    number: number;
    /**
     * 需求全文 —— 这条工作**唯一的名字**（2026-12-09 用户裁：不要 title）。
     * 需要短形态（chip / 指代）时现截（`shortRequirement()`），不存第二份。
     */
    requirement: string;
    /**
     * 这条需求来自哪句人话（消息 id，如 `u-mwwtvgiy-1`）；空串 = 不知道（老数据）。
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
     * 需求三态（2026-12-16 批次为中心）：`open` 还没做完 / `done` **bot 标注完成**（界面上的勾）/
     * `closed` **人验收收口**（只来自整批验收）。
     */
    status: 'open' | 'done' | 'closed';
    /** @deprecated 2026-12-13 用户裁「owner 暂时删掉，目前不用」：不再返回也不再用，旧前端读到的是空串 */
    owner?: string;
    /** 书写顺序（账本只有一级，整个任务一把序） */
    seq: number;
}

/**
 * 一条需求的来源原话（`source` 解开之后）。
 *
 * `role` 用来区分「人提的」与「agent 自己落的」：两者都该看得见，但分量不一样 ——
 * 只把 human 当「需求」，其余的最多算「待确认的自作主张」。
 */
export interface SourceQuoteView {
    /** 发言人名字（消息 `author.name`）；空串 = 那条消息没署名 */
    author: string;
    role: 'human' | 'bot' | 'system' | '';
    /** 原话（已截断，一行） */
    text: string;
}

/**
 * 一条需求的**全貌**（点开时取）：需求本身 + 步骤 + 挂在它上面的决策与其它日志。
 *
 * 为什么不放进 `list`：首屏只要需求层；12 个任务 125 条如果每条都带决策与步骤，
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
export interface RequirementArtifact {
    id: string;
    /** 挂在哪个房（任务） */
    entityId: string;
    /** 挂在哪条需求/目标下；空串 = 房间级（整个任务共用的东西） */
    requirementId: string;
    kind: 'service' | 'doc' | 'evidence' | 'image' | 'report' | 'link';
    url: string;
    /** 从地址截出来的文件名（兜底显示） */
    label: string;
    /** 一句话短描述（空串 = 没写，界面回退 `label`） */
    title: string;
    /** 归属的那条目标/需求叫什么（`requirementId` 空时为空串） */
    requirementTitle: string;
    /** 归属的状态：`open` / `closed`（空 = 任务级） */
    requirementStatus: string;
    /** `gone` = 服务停了 / 文件被删了（由检查或人手动标） */
    status: 'live' | 'gone';
    createdAt: number;
    checkedAt: number | null;
}

export interface RequirementDetailView {
    need: RequirementItem;
    /**
     * @deprecated 一级账本（2026-12-09）之后没有子项了：服务端固定给空数组，
     * 保留这个键只为不让老前端崩。新代码别读它。
     */
    children: Array<{ id: string; requirement: string; status: 'open' | 'closed'; accept: string }>;
    /** 决策（journal 里 kind=decision 且挂在这条需求上的）：谁定的、为什么 */
    decisions: JournalLineView[];
    /** 其它日志（progress / pitfall / review / learn）—— 当成「过程记录」 */
    notes: JournalLineView[];
}


/** journal 的一条（`requirement` 是它所属的需求） */
export interface JournalLineView {
    seq: number;
    at: number;
    kind: string;
    text: string;
    requirement?: string;
}

/**
 * 当前工作包（`task_batches` 一行）—— **批级内容的唯一落点**（2026-12-12 用户定）。
 *
 * 与 requirement 的分工：requirement 只回答「要什么」；「这批怎么做 / 一起勾的 todo / 一次验完的场景 /
 * 跨条不变量 / worktree 与 PR」只写在这里一份（用法见 `.diy/knowledge/rule/requirements.md`）。
 */
/** 批次的「统一的勾」（2026-12-12 起勾只属于批次；requirement 上不再有 todo） */
export interface RequirementTodoView {
    id: string;
    text: string;
    done: boolean;
    note: string;
}

export interface RequirementBatchView {
    /** 任务内递增的批号（`1` / `2`…，界面显示「批 1」） */
    id: string;
    /** 这批的一句话 */
    title: string;
    /** 派生的 flow 视图（task.flowId + 批上的 current → 步骤 done/current/pending；无 flow = null） */
    flowView?: BatchFlowView | null;
    /** 这一批是哪几条 requirement：**有序 = 做的顺序** */
    requirements: string[];
    /** 这几条怎么做（整批一份） */
    plan: string;
    /** 整批统一的勾 */
    todos: RequirementTodoView[];
    /** 这批活落在哪些 git 现场（可多个：跨仓库 / 多 worktree） */
    git: Array<{ worktree: string; branch: string; pr: string }>;
    /**
     * 人的修改要求（2026-12-13 用户裁：**修改要求只挂在批次上、永远对整批**）。
     * `todo` = 等 bot 改；`check` = bot 说改完了、等人复查；`done` = 人收掉（留在记录里）。
     */
    notes?: Array<{ id: string; text: string; state: 'todo' | 'check' | 'done'; reply: string; at: number }>;
    /**
     * 派生状态（2026-12-20）：`not_started` 未开始 / `in_progress` 进行中（还有 open 需求）/
     * `awaiting_accept` 待验收（需求全 done）/ `closed` 已收。多条批可同时进行中 / 待验收。
     */
    status: 'not_started' | 'in_progress' | 'awaiting_accept' | 'closed';
    createdAt: number;
    /** 最后一次活动（写批 / 批内需求变更）—— 「最近在做」的排序依据 */
    updatedAt: number;
    closedAt: number | null;
}

/**
 * 需求账本的视图快照：平铺清单 + 当前批次 + 现在这一轮做的那条 + ready / closed。
 *
 * 2026-12-09 一级账本之后没有「树」了：`rows` 就是清单（按书写顺序），
 * 也不再需要 `roots` / `groups` / `danglingParents` 这些为父子关系存在的派生量。
 */
export interface RequirementBoardView {
    /** 全部条目，按书写顺序（seq） */
    rows: RequirementItem[];
    /**
     * 只给了一条批时它就在这里（兼容老调用）；多条批时不给这个键。
     * 2026-12-20 起不再有「当前批」—— 看 `batches.list`。
     */
    batch?: RequirementBatchView | null;
    /** 现在能挑的：open 且**不在任何批里**（新模型下需求都进批，通常为空） */
    ready: string[];
    /** 待改（人提了修改要求、bot 还没说自己改完） */
    /** @deprecated 2026-12-13：按单条算的「待改」已退役，恒为空 */
    toFix: string[];
    /** 待复查（bot 说改完了、人还没复查） */
    /** @deprecated 2026-12-13：按单条算的「待复查」已退役，恒为空 */
    toCheck: string[];
    /** 已经关闭的（界面上叫「历史」） */
    closed: string[];
}

/**
 * `requirements` 节原文（模型读到的就是它）。
 *
 * `mode` 说明服务端走的是哪条路：`full` 给全树，`summary` 是超过硬线后退成的摘要 ——
 * 界面要能把「为什么我看得到全树、模型只看到 ready」说清楚，否则容易以为上下文丢了。
 */
export interface RequirementTextView {
    /** 原文（空字符串 = 这个任务还没有拆分，整节缺席） */
    text: string;
    /** 字符数（界面上标「≈ 多少 tok」用，与 ContextPanel 同一口径 *0.78） */
    chars: number;
    mode: 'full' | 'summary' | 'empty';
    /** 树行数（`full` 时才有意义；摘要形态是 0） */
    treeLines: number;
}

/** 库里那几张表的原始行 + 任务文档（`requirements.storage`）—— 不加工，界面「存储 / 任务」段直接摊开给人看 */
export interface RequirementStorageView {
    /** `work_requirements` 的行（每条需求一行，原样字段） */
    requirements: Array<Record<string, unknown>>;
    /** `work_batches` 的行（含已关闭的批） */
    batches: Array<Record<string, unknown>>;
    /** `work_tasks` 的行（任务数据；没有 = null） */
    task?: Record<string, unknown> | null;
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

/** `skills.list` 的一行（三源之一里的一条技能） */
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

    /** 命令面：`diy2.<method>` */
    private call<T>(method: string, input: unknown): Promise<T> {
        return this.hub.invoke<T>(`diy2.${method}`, input);
    }

    // ── 命令面（UI 直接用：store / drafts / TaskPanel）──────────────

    readonly chat = {
        list: (): Promise<ChatRow[]> => this.call('chat.list', {}),
        /*
         * 建 / 改 / 删 **已移到 `tasks.*` / `projects.*`**（2026-12-11，u248）：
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
    };

    /** 任务的增删改（2026-12-11，u248：从 `chats.*` 分出来） */
    readonly tasks = {
        create: (input: {
            projectId: string;
            title: string;
            dir?: string;
        }): Promise<Chat> => this.call('tasks.create', input),
        update: (input: {
            id: string;
            title?: string;
            status?: 'open' | 'closed';
            /** 批 24 v3：工作流（flow id）= 工作流态；null = 普通需求态（默认工作态） */
            flowId?: string | null;
            /** 批 24 v3：审批挡覆写（auto / human）；null = 跟随全局默认 */
            approvalMode?: ApprovalMode | null;
            data?: Record<string, unknown>;
        }): Promise<Chat> => this.call('tasks.update', input),
        remove: (id: string): Promise<{ deleted?: string[] }> => this.call('tasks.remove', { id }),
    };

    /** 项目的增删改（同上） */
    readonly projects = {
        create: (input: { name: string; dir?: string; workSpecId?: string }): Promise<Chat> =>
            this.call('projects.create', input),
        update: (input: { id: string; name?: string; workSpecId?: string; data?: Record<string, unknown> }): Promise<Chat> =>
            this.call('projects.update', input),
        remove: (id: string): Promise<{ deleted?: string[] }> => this.call('projects.remove', { id }),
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
        get: (): Promise<{ triggerTokens: number | null; keepTurns: number }> => this.call('compact.get', {}),
        save: (input: {
            triggerTokens?: number | null;
            keepTurns?: number | null;
        }): Promise<{ triggerTokens: number | null; keepTurns: number }> => this.call('compact.save', input),
    };

    /** Loop 工作模式配置（设置 → Loop 模式 页 / 模式选择器） */
    readonly loopModes = {
        list: (): Promise<{ modes: LoopModeView[] }> => this.call('loopModes.list', {}),
        save: (input: { id?: string; name: string; text: string }): Promise<{
            mode: LoopModeView;
            modes: LoopModeView[];
        }> => this.call('loopModes.save', input),
        remove: (id: string): Promise<{ modes: LoopModeView[] }> => this.call('loopModes.remove', { id }),
    };

    /** 项目文档挂载（项目页「文档挂载」）：真源 = `<项目目录>/.diy/mounts.yaml` */
    readonly docs = {
        list: (projectId: string): Promise<{ mounts: DocMountInfo[] }> => this.call('docs.list', { projectId }),
        add: (
            projectId: string,
            path: string,
        ): Promise<{ added: boolean; mounts: DocMountInfo[] }> => this.call('docs.add', { projectId, path }),
        remove: (
            projectId: string,
            path: string,
        ): Promise<{ removed: boolean; mounts: DocMountInfo[] }> => this.call('docs.remove', { projectId, path }),
    };

    readonly models = {
        list: (): Promise<ModelCatalogSnapshot> => this.call('models.list', {}),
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
    };

    /**
     * 故障注入（模型请求 + 上下文/缓存；2026-12-21 起 prod 也可用）。
     *
     * 注入器由 `createDiy2App` 缺省装配，界面也不再按 `import.meta.env.DEV` 门控。
     */
    readonly dev = {
        state: (): Promise<unknown> => this.call('dev.state', {}),
        apply: (input: { faults: string[] }): Promise<unknown> => this.call('dev.apply', input),
        off: (): Promise<unknown> => this.call('dev.off', {}),
        presets: (): Promise<unknown> => this.call('dev.presets', {}),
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
        list: (input: {
            chatId?: string;
            botId?: string;
            contextId?: string;
            limit?: number;
        } = {}): Promise<{ compactions: ContextCompactionPayload[] }> => this.call('compactions.list', input),
        /** 只读诊断（不自动改配置） */
        diagnose: (input: { chatId?: string; botId?: string; limit?: number } = {}): Promise<unknown> =>
            this.call('compactions.diagnose', input),
        /** 压缩后召回指标（只读） */
        recall: (input: {
            chatId?: string;
            botId?: string;
            limit?: number;
            withinTurns?: number;
        } = {}): Promise<unknown> => this.call('compactions.recall', input),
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
            runs: Array<{ id: string; title: string; chatId: string | null; currentStage: string | null; updatedAt: number }>;
        }> => this.call('recovery.list', {}),
        /** 恢复选中的那几条（房间 = 续跑未投递消息；runs = 把工作流接着推） */
        run: (input: {
            chats?: string[];
            runs?: string[];
        }): Promise<{ chats: string[]; runs: string[] }> => this.call('recovery.run', input),
    };

    /**
     * 任务的需求账本树。**只读**：writer 只有 agent 的 `requirement_*` 工具，
     * 界面是旁观窗口 —— 想改就在聊天里说。
     */
    readonly requirements = {
        list: (id: string): Promise<RequirementBoardView> => this.call('requirements.list', { id }),
        /** 一条需求的全貌：需求 + 决策 + 过程记录 */
        get: (id: string, requirementId: string): Promise<RequirementDetailView> =>
            this.call('requirements.get', { id, requirementId }),
        /** 库里存的那几行（真源，不加工）：界面上「数据」面板用它当场核对投影 */
        /** 模型实际读到的 `requirements` 节原文（YAML）：树视图与图视图共用这一段，不是两份 */
        text: (id: string): Promise<RequirementTextView> => this.call('requirements.text', { id }),
        /** 库里那几行（work_requirements / work_batches 原样）：与 `text` 对照着看，确认「存」与「拼」是两件事 */
        storage: (id: string): Promise<RequirementStorageView> => this.call('requirements.storage', { id }),
        /** 产物清单（lab 地址 / 阶段文档 / PR / 截图）：`requirementId` 给了就只要挂在它名下的 + 房间级的 */
        artifacts: (id: string, requirementId?: string): Promise<{ rows: RequirementArtifact[] }> =>
            this.call('requirements.artifacts', { id, ...(requirementId === undefined ? {} : { requirementId }) }),
        /**
         * 人改需求正文（2026-12-10 用户裁：「需求变为可以人工修改」）。
         *
         * 只动 `requirement` 一格 —— 改口径不该顺手把 todo 勾和状态也改了。
         */
        setRequirement: (
            id: string,
            requirementId: string,
            requirement: string,
        ): Promise<{ ok: boolean; requirement: string }> =>
            this.call('requirements.setRequirement', { id, requirementId, requirement }),
        /**
         * 人自己关闭 / 重开一条（**关闭权在人**）。`closed: false` = 重开。
         *
         * 与 agent 的 `requirement_upsert` 不同：人关一条没完成的条目就是**取消**，不查验收。
         */
        close: (id: string, requirementId: string, closed = true): Promise<{ ok: boolean; status: 'open' | 'closed' }> =>
            this.call('requirements.close', { id, requirementId, closed }),
        /** 人删掉一条需求（真删，并从所在批移走；误记 / 不做 / 重复时用） */
        remove: (id: string, requirementId: string): Promise<{ ok: boolean }> =>
            this.call('requirements.remove', { id, requirementId }),
        /**
         * **完成**：人验收并收口（2026-12-10 用户裁，把「等你验收 / 关闭」合并成「完成 / 取消」）。
         *
         * todo 上只有 bot 的勾，所以人这一步不需要先勾什么 —— 看一眼觉得行就点。
         */
        accept: (id: string, requirementId: string): Promise<{ ok: boolean; done: number; total: number; status: 'closed' }> =>
            // 2026-12-25 过渡参数：前端 RPC = 人点的动作 → actor { kind: 'human' }
            this.call('requirements.accept', { id, requirementId, actor: HUMAN_ACTOR }),
        /**
         * **收批**（2026-12-12 批次成实体后按**批号**收）：todo 已全勾 →
         * requirements 里还 open 的一次关掉，这批变 `closed`；没勾完直接报错。
         */
        acceptBatch: (
            id: string,
            batch?: string,
        ): Promise<{ ok: boolean; batch: RequirementBatchView; closed: string[] }> =>
            this.call('requirements.acceptBatch', {
                id,
                ...(batch === undefined ? {} : { batch }),
                actor: HUMAN_ACTOR,
            }),
        /**
         * 当前工作包（2026-12-12）：看 / 开（改）/ 踢出 / 放弃。
         *
         * 一个任务同时只有一批（服务端唯一索引兜底），所以没有排队 / 优先级 / 多批并行。
         */
        batches: {
            list: (id: string): Promise<{ batches: RequirementBatchView[]; active: RequirementBatchView | null }> =>
                this.call('requirements.batch.list', { id }),
            save: (
                id: string,
                input: {
                    batchId?: string;
                    title?: string;
                    requirements?: string[];
                    plan?: string;
                    todos?: Array<{ id?: string; text: string; done?: boolean; note?: string }>;
                    git?: Array<{ worktree?: string; branch?: string; pr?: string }>;
                },
            ): Promise<{ ok: boolean; batch: RequirementBatchView }> => this.call('requirements.batch.save', { id, ...input }),
            remove: (
                id: string,
                requirementId: string,
                batchId?: string,
            ): Promise<{ ok: boolean; batch: RequirementBatchView }> =>
                this.call('requirements.batch.remove', {
                    id,
                    requirementId,
                    ...(batchId === undefined ? {} : { batchId }),
                }),
            close: (id: string, batchId?: string): Promise<{ ok: boolean; batch: RequirementBatchView }> =>
                this.call('requirements.batch.close', { id, ...(batchId === undefined ? {} : { batchId }) }),
            /** 写一条修改要求（**对整批**，2026-12-13 用户裁）；没收掉会挡住收批 */
            annotate: (id: string, text: string, batchId?: string): Promise<{ ok: boolean; batch: RequirementBatchView }> =>
                this.call('requirements.batch.annotate', { id, text, ...(batchId === undefined ? {} : { batchId }) }),
            /** 收掉一条修改要求（按修改要求改完、复查通过） */
            resolveNote: (id: string, noteId: string, batchId?: string): Promise<{ ok: boolean; batch: RequirementBatchView }> =>
                this.call('requirements.batch.resolveNote', { id, noteId, ...(batchId === undefined ? {} : { batchId }) }),
        },
    };


    /**
     * 批次（2026-12-16 u22）：查询 / 操作独立成域（`batches.*`）。
     * 查询 / 修改一次可操作同一批次的多个 item（requirements / todos 整列）。
     */
    readonly batches = {
        list: (
            id: string,
            status?: 'not_started' | 'in_progress' | 'awaiting_accept' | 'closed',
        ): Promise<{ batches: RequirementBatchView[] }> =>
            this.call('batches.list', { id, ...(status === undefined ? {} : { status }) }),
        get: (id: string, batch: string): Promise<{ batch: RequirementBatchView }> => this.call('batches.get', { id, batch }),
        upsert: (
            id: string,
            input: {
                batch?: string;
                title?: string;
                requirements?: string[];
                plan?: string;
                todos?: Array<{ id?: string; text: string; done?: boolean; note?: string }>;
                git?: Array<{ worktree?: string; branch?: string; pr?: string }>;
            },
        ): Promise<{ ok: boolean; batch: RequirementBatchView }> => this.call('batches.upsert', { id, ...input }),
        // 2026-12-25 过渡参数：前端 RPC = 人点的动作 → actor { kind: 'human' }（见 protocol ActorParam）
        accept: (id: string, batch: string): Promise<{ ok: boolean; batch: RequirementBatchView; closed: string[] }> =>
            this.call('batches.accept', { id, batch, actor: HUMAN_ACTOR }),
        /** 推进当前阶段（批 24；末阶段 → 走完 current=null） */
        advance: (id: string, batch: string): Promise<{ ok: boolean; batch: RequirementBatchView }> =>
            this.call('batches.advance', { id, batch, actor: HUMAN_ACTOR }),
        /** 跳过当前阶段（这步不做） */
        skip: (id: string, batch: string): Promise<{ ok: boolean; batch: RequirementBatchView }> =>
            this.call('batches.skip', { id, batch, actor: HUMAN_ACTOR }),
        /** 待评估 → 选一个阶段 */
        assess: (id: string, batch: string, to: string): Promise<{ ok: boolean; batch: RequirementBatchView }> =>
            this.call('batches.assess', { id, batch, to, actor: HUMAN_ACTOR }),
        /** 批量评估：任务下全部待评估批一起选到同一阶段（to 缺省 = 第一步） */
        assessAll: (id: string, to?: string): Promise<{ ok: boolean; batches: RequirementBatchView[] }> =>
            this.call('batches.assessAll', {
                id,
                ...(to === undefined ? {} : { to }),
                actor: HUMAN_ACTOR,
            }),
        /** 打回到更早的阶段（只能往回；记一条 reject 执行事件） */
        reject: (
            id: string,
            batch: string,
            to: string,
            reason?: string,
        ): Promise<{ ok: boolean; batch: RequirementBatchView }> =>
            this.call('batches.reject', {
                id,
                batch,
                to,
                ...(reason === undefined ? {} : { reason }),
                actor: HUMAN_ACTOR,
            }),
        /** 执行事件（只追加历史；可按批筛） */
        events: (id: string, batch?: string): Promise<{ events: FlowEventRecord[] }> =>
            this.call('batches.events', { id, ...(batch === undefined ? {} : { batch }) }),
        close: (id: string, batch: string): Promise<{ ok: boolean; batch: RequirementBatchView }> =>
            this.call('batches.close', { id, batch }),
        /** 恢复取消的批（重新打开；成员还在） */
        restore: (id: string, batch: string): Promise<{ ok: boolean; batch: RequirementBatchView }> =>
            this.call('batches.restore', { id, batch }),
        annotate: (id: string, batch: string, text: string): Promise<{ ok: boolean; batch: RequirementBatchView }> =>
            this.call('batches.annotate', { id, batch, text }),
        resolveNote: (id: string, batch: string, noteId: string): Promise<{ ok: boolean; batch: RequirementBatchView }> =>
            this.call('batches.resolveNote', { id, batch, noteId }),
        /** 删掉一条修改要求（作废：写错了 / 不需要了）—— 删掉后不再挡验收 */
        removeNote: (id: string, batch: string, noteId: string): Promise<{ ok: boolean; batch: RequirementBatchView }> =>
            this.call('batches.removeNote', { id, batch, noteId }),
    };

    /**
     * 工作流 + 工作规范（全局配置 `<home>/flow/`，批 24 v3）：每个写方法都回整张配置。
     */
    readonly flows = {
        list: (): Promise<FlowCatalog> => this.call('flows.list', {}),
        saveSpec: (input: { id?: string; name: string; flows: string[] }): Promise<FlowCatalog & { spec: WorkSpecDef }> =>
            this.call('flows.saveSpec', input),
        removeSpec: (id: string): Promise<FlowCatalog> => this.call('flows.removeSpec', { id }),
        resetSpec: (id: string): Promise<FlowCatalog> => this.call('flows.resetSpec', { id }),
        saveFlow: (input: {
            id?: string;
            name: string;
            steps: Array<{ id: string; title: string; hint?: string }>;
        }): Promise<FlowCatalog & { flow: FlowDef }> => this.call('flows.saveFlow', input),
        archiveFlow: (id: string): Promise<FlowCatalog> => this.call('flows.archiveFlow', { id }),
        unarchiveFlow: (id: string): Promise<FlowCatalog> => this.call('flows.unarchiveFlow', { id }),
        resetFlow: (id: string): Promise<FlowCatalog> => this.call('flows.resetFlow', { id }),
        /** 配置页「源码」视图：`<home>/flow/` 实际落盘文件原文 */
        source: (): Promise<{ files: Array<{ path: string; content: string }> }> => this.call('flows.source', {}),
        settings: (): Promise<FlowSettings> => this.call('flows.settings', {}),
        saveSettings: (input: FlowSettings): Promise<FlowSettings> => this.call('flows.saveSettings', input),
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

    readonly links = {
        list: (id: string): Promise<{ out: unknown[]; in: unknown[] }> => this.call('links.list', { id }),
        add: (id: string, to: string, kind: string): Promise<unknown> => this.call('links.add', { id, to, kind }),
        remove: (id: string, to: string, kind: string): Promise<{ removed: boolean }> =>
            this.call('links.remove', { id, to, kind }),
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
            loop?: Snapshot['loop'];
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
            // 房间对话模式（普通 / Loop）：刷新后 chip 靠快照恢复
            ...(history.loop === undefined ? {} : { loop: history.loop }),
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

    /** 切换房间对话模式（普通 / Loop）；服务端改了会广播 `loop.mode` 事件 */
    async setLoopMode(entityId: string, mode: 'normal' | 'loop', policyId?: string): Promise<void> {
        await this.call('chat.setLoopMode', {
            id: entityId,
            mode,
            ...(policyId === undefined ? {} : { policyId }),
        });
    }

    async sessions(entityId: string): Promise<SessionInfo[]> {
        const data = await this.call<{ sessions: SessionInfo[] }>('chat.sessions', { id: entityId });
        return data.sessions;
    }

    async compact(
        entityId: string,
        botId: string,
        options: { keepTurns?: number; summarize?: boolean; reset?: boolean } = {},
    ): Promise<CompactOutcome> {
        return this.call<CompactOutcome>('chat.compact', { id: entityId, botId, ...options });
    }

    async compactEstimate(
        entityId: string,
        botId: string,
        options: { keepTurns?: number; summarize?: boolean } = {},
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
            // 人发的命令：来源显式传（`chat.send` 没有缺省值，不传就报错）
            source: { kind: 'human', id: 'human:我', label: '我', via: 'ui' },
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
