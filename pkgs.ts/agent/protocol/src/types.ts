// types.ts —— 实体对话的协议层：只有类型，没有实现。
//
// 依赖规则（硬）：禁止 import React / node / 任何 UI kit / 任何 runtime 包。
// 后端（entity-runtime / server）与前端（chat-core / surface）共用这里的定义，
// 保证「后端产出的事件」与「前端消费的事件」是同一个类型，不靠约定同步。
//
// 唯一允许的跨包引用：`@diy-agent/attachment` 的**纯类型**（AttachmentRef）。
// 附件形状只有一份定义 —— 协议层再抄一遍就必然漂移（`relPath` 抄成 `relpath` 那种）。

import type { AttachmentRef } from '@diy-agent/attachment/types';
import type { ChatRef } from './refs';

/** 附件 ref 的**形状**由 @diy-agent/attachment 独占定义；这里只做再导出，方便 UI 侧只装一个包 */
export type { AttachmentRef };

// ── 容器 / 参与者 ──────────────────────────────────────────────

// 2026-12-14（#73）：`ChatMember` 已删。一房一 bot 之后成员表的三个字段全是自指的
// （`botId` 就是本会话那个 bot、`profileId` / `persona` 生产侧零写入），留着只会让读端
// 以为「一个会话可以有多个 bot」。要那个 bot 就读 `Chat.botId`。

/**
 * 会话容器（原 Entity）。type 开放：project / task / stock / 任意自定义；
 * 类型特有的字段进 data，容器本身只保留跨类型通用的部分。
 */
/**
 * 房间的生命周期状态（2026-12-03）。
 *
 * 暂停 / 停止是**房间自己**的能力：它是容器的属性，不属于任何一种房间类型。
 * 唯一当前的消费者是启动续跑（`recover()`）—— paused / stopped 的房间不重投
 * 未投递消息。
 */
export type ChatStatus = 'active' | 'paused' | 'stopped';

export interface Chat {
    id: string;
    /** 开放字符串，不做枚举 */
    type: string;
    /**
     * 类型特有数据，**容器的名字也在这里**（2026-11-22 裁）：
     *   project → { name, dir }
     *   task    → { title, number, status, dir, projectId? }
     *   stock   → { symbol }
     *
     * 为什么 Chat 不再有 `name`：房间是**虚拟概念**，本身没有身份 —— 它的显示名
     * 来自具体容器（任务标题 / 项目名 / 助手 bot 名）。挂一个通用 `name` 等于把
     * 同一个名字存两份（容器一份、房间一份），还得随时对齐。谁的名字谁持有。
     *
     * **`data` 不出服务端**（2026-12-11，u248）：下发到 UI 的是 `ChatView` —— 这一层摊平成
     * 行上的域字段（`chat.status` / `chat.title` …）。所以 `data` 只给 store / actor 自己用；
     * 想再往外加一条 RPC 时，返回 `ChatView` 而不是 `Chat`。
     */
    data: Record<string, unknown>;
    /**
     * 这段会话**属于哪个 bot**（2026-12-14 #73：取代原来的 `members: ChatMember[]`）。
     *
     * 这一列是「谁来应答 / 谁的会话」的唯一来源。
     */
    botId: string;
}

/**
 * 只需要「容器骨架」的地方用它：**没有 `data`**。
 *
 * 2026-12-14（#73）：`members` 换成单值 `botId`（一个容器一个 bot）。
 */
export type ChatLike = Pick<Chat, 'id' | 'type' | 'botId'>;

/**
 * UI 看到的房间：**骨架 + 摊平的域字段**，没有 `data`（2026-12-11，u248「消除 chat」）。
 *
 * `Chat.data` 是服务端替域对象抄的一份快照（名字 / 状态 / 编号 / 归属 / 目录的真源分别在
 * task / project / `flow_runs` 上）。摊平之后 `chat.status` 说的就是「这个任务 / 这次运行的
 * 状态」，读的人不必再问「房间里的 data 是谁写的」。
 *
 * 下面这些是**已知**的键（各自真源见注释）；未知键允许存在（`type` 是开放字符串），用不到别读。
 */
export interface ChatView extends ChatLike {
    /** 名字：任务叫 `title`，项目叫 `name`（真源各自的叫法不同，不强行统一） */
    title?: string;
    name?: string;
    status?: string;
    projectId?: string;
    dir?: string;
    number?: number;
    /** 任务正文 / 说明 */
    body?: string;
    desc?: string;
    /** 完成时刻（毫秒） */
    closedAt?: number;
    /** 任务的工作目录（与 `dir` 的项目目录不是一回事） */
    taskDir?: string;
    /** 项目目录的 GitHub 仓库（`owner/repo`，服务端从 `.git/config` 补，见 `apps/diy/server/git-repo.ts`） */
    repo?: string;
    /**
     * 审批挡覆写（2026-12-30 Work #276）：Work 行 = Work 级覆写；project 行 = project bot 级覆写。
     * 省略 = 没覆写（Work 跟随 project bot / 全局；project bot 跟随全局）。
     */
    approvalMode?: 'auto' | 'human';
}

/**
 * bot 在房间里的化身：运行时与前端补全实际消费的形状。
 *
 * 2026-12-09 起它是**`bots` 那一行的等价物**（`bot_profiles` 出生模板已删）——
 * 颜色 / 人格 / 模型都在行上，名字现算不存（见 `botOf`）。
 */
export interface Bot {
    id: string;
    name: string;
    color: string;
    persona: string;
    /** 归属容器（只在种子/清理逻辑里有用；派生的成员没有它） */
    homeChatId?: string;
    /** bot 自己的目录（可选） */
    homeDir?: string;
    modelKey: string;
    /** 推理强度（如 low / medium / high；缺省/空 = 不传，交给模型/服务商） */
    reasoningEffort?: string;
}

/**
 * 上一轮怎么结束的（磁盘侧判据见 entity-runtime/bot-status.ts）。
 *
 * `interrupted` 是唯一一个**不是** `endItems()` 产出的结局：进程崩在收尾前什么都来不及落，
 * 靠 `turn_open` 表在下次启动时补一条 `notice(kind: 'interrupted')` 才认得出。
 *
 * 侧栏图标变红（`chat.list` 的 `broken`）靠它，所以它不属于 bot-overview 专属，保留。
 */
export type BotOutcome =
    | 'done'
    | 'truncated'
    | 'max-steps'
    | 'filtered'
    | 'tool-mismatch'
    | 'failed'
    /**
     * 看门狗判的超时中止（首包 / 流中 / 工具时段）。
     *
     * 2026-11-30 补：以前没有这个值，于是「失联了」的轮次在 bot / 房间状态里**读成正常** ——
     * 用户的原话是「不管是啥原因出错了，就应该是出错的状态」。它属于 failure 类（要人管）。
     */
    | 'stalled'
    | 'interrupted';

export type Author = {
    id: string;
    name: string;
    color: string;
    role: 'human' | 'bot' | 'system';
};

// ── 展示条目（UI 只消费这些）────────────────────────────────────

/**
 * 谁发出来的（事件信封）。
 *
 * **没有 `session` 也没有 `ui`**：前者是某个 bot 的运行机制（发出来的还是那个 bot），
 * 后者是壳（点按钮的主体是人，用 `via` 表达）。剩下的 5 种都是真·产生者，互不重叠。
 */
export type EventSource =
    | { kind: 'human'; id: string; label?: string; via?: 'ui' | 'api' | 'cli' }
    | { kind: 'bot'; botId: string; label?: string }
    | { kind: 'system'; id: string; label?: string }
    | { kind: 'job'; jobId: string; botId?: string }
    | { kind: 'plugin'; id: string; label?: string; version?: string };

/**
 * 谁读得到（2026-11-30 定形）：**一条阶梯 + 一条旁支**。
 *
 *   trace  没人 —— 只留档（会话日志 / 调试）
 *   self   只有它自己 —— 它下一轮读得到，别人不知道
 *   chat   房间所有人 —— 别人也读得到
 *   ui     只有人 —— 任何模型都读不到
 *
 * 判据只有一条：**谁需要据此改变行为**（不是「错了多严重」）。
 */
export type EventScope = 'trace' | 'self' | 'public' | 'ui';

/**
 * 跨房间消息的来源（2026-12-01）。**必须带 botId**：没有它，接收方没法回给发起者
 * （只知道“来自某个房间”是不够的）。
 */
export interface EventOrigin {
    /** 来源会话 */
    chatId: string;
    /** 旧数据的键（2026-12-14 之前落库的 `origin.roomId`；读端用 `chatId ?? roomId`，迁移 110 改键） */
    roomId?: string;
    /** 来源 bot（实例 id）—— 回复要指着它 */
    botId: string;
    /** 来源房间的显示名（只是给人看的） */
    name?: string;
    /** 来源房间里那条条目的 id（跳过去定位 / 回复时指回） */
    itemId?: string;
}

/**
 * 叫醒谁（收件人）—— **与 `scope` 正交**：`scope` 管「谁读得到」，这一项只管「定向投递给谁」。
 *
 * `recipients` 永远是**最终送达名单**（落库事实）：事后重算等于改历史。
 * 2026-12-16：原字段名 `members`（一房多 bot 的成员语义）→ `recipients`；
 * 旧数据里还是 `members` 键 —— 读端统一走 `eventTargetOf()`，它认旧键。
 */
export interface EventTarget {
    /** 名单怎么来的：文本 `@` 解析出来 / 发送方直接给 */
    how: 'mention' | 'explicit';
    recipients: string[];
    /** `how:'mention'` 时的正文原文 */
    text?: string;
    /** 一句为什么是这批（owner / 订阅 / 只给界面） */
    reason?: string;
}

export type ItemStatus = 'pending' | 'streaming' | 'done' | 'failed';

interface ItemBase {
    id: string;
    /** 存储层单调序号（同一 chat） */
    seq: number;
    /** 展示顺序（服务端首次出现时分配；跨 bot 也稳定） */
    order?: number;
    /** 会话内的轮次序号（发送时分配；老数据可能没有） */
    turn?: number;
    turnId: string;
    at: number;
    status: ItemStatus;
    author?: Author;
    /**
     * 事件信封三字段（2026-11-30）：**谁发的 / 谁读得到 / 叫醒谁**。
     *
     * 为什么要显式给：以前「谁能读得到」写在消费方的 if 里（`toMessage` 遇到 notice 返回 null、
     * 会话日志跳过 error），每加一种事件就要去改三处判断，改漏一处就是「数据在、看不见」或者
     * 「模型读了不该读的」。把判断前移到发送方，读的人只认字段。
     *
     * 目前**可选**：老条目没有它们，读取侧走 `eventScopeOf()` / `eventTargetOf()` 的兼容派生
     * （那份派生表就是今天隐式规则的显式版本）。生产侧补齐后，缺字段就该报错。
     */
    source?: EventSource;
    scope?: EventScope;
    target?: EventTarget;
    /**
     * 跨房间消息的来源（2026-12-01）：这条是从**哪个房间的哪条**转过来的。
     *
     * 为什么不用正文前缀（`[来自 X] …`）：前缀是给人看的文本，模型会把它当成正文的一部分
     * 复述出去；界面也没法从文本里可靠地把「来源」拆出来做跳转。存成字段，两边都省事。
     */
    origin?: EventOrigin;
    /**
     * 机器事件的信封（2026-12-09）：**给了它就落进 `notify:` 段，不进 `chat:`**。
     *
     * 为什么把它放到 item 上：读端要从 `entity_items` 重建 `room_entries`（storage-convergence
     * 第 1 步），而原先这个字段只在条目上 —— 缺了它，「账本新增了一条WorkItem」会被当成
     * 「用户叫我加一条WorkItem」进 chat 段，模型会把背景当成开工指令。
     *
     * 形状与 `@diy-agent/context` 的 `NotifyItem` 结构兼容（这里不引它，避免协议层依赖上下文层）；
     * 真正的校验在产出端（`chat.ts::say`）与消费端（`user-envelope.ts`）。
     */
    notify?: { kind: string; text?: string } & Record<string, unknown>;
}

/**
 * `job-done` 通知的**结构化事实**（与 `text` 同一件事，只是不拍平）。
 *
 * 为什么要在条目上带一份：`text` 是一段给模型读的人话（命令 + 输出尾部），当分隔线糊在
 * 一行里既看不出状态也看不出退出码；而 `run` / `state` / `exitCode` / `tail` 本来就有，
 * 只是没进条目。UI 据此画作业卡片（2026-11-23）。
 */
export interface JobNotice {
    /** run id（`job status` / `job output` 的入参） */
    run: string;
    /** RunState：running / exited / killed / failed */
    state: string;
    exitCode?: number | null;
    signal?: string | null;
    durationMs?: number;
    command?: string;
    /** 输出尾部（已去过 ANSI 色码） */
    tail?: string;
    /** tail 之前被截掉的字节数 */
    truncatedBytes?: number;
}

/**
 * 压缩两态的**结构化事实**（与 `job-done` 同一分工：`text` 给模型读，这份给界面画卡）。
 *
 * `request` = 压缩后要 bot 自查的那条指令（Work #348：找回记忆 = 压完落「压缩已完成 + 自查指令」并叫醒 bot；
 *             摘要 recompute 直压，不再落请求卡）；
 * `result`  = 压缩结论卡（压了多少、摘要可展开）。
 * 两态靠 `kind` 区分（与外层 `data.kind`：compact-request / compact-result 同步）。
 */
export type CompactNotice =
    | {
          kind: 'request';
          /** 本次请求 id（受理 RPC 返回的同一个值） */
          requestId: string;
          /** 指令里告诉 bot 的保留轮数 */
          keepTurns: number;
          /** false = 本次不生成摘要（只折叠）；缺省 = 生成 */
          summarize?: boolean;
      }
    | {
          kind: 'result';
          /** 折叠了几条（判据整轮丢，不折条） */
          dropped: number;
          /** 前后规模（结论卡显示「34 → 22 条 / 68k → 41k 字符」） */
          before: { entries: number; chars: number };
          after: { entries: number; chars: number };
          keepTurns: number;
          /**
           * 自动压缩（轮首水位 / 超窗自救）：对话里没人点过按钮，但历史同样被丢了。
           * 界面在同一张结论卡上标一个「自动」，与手动区分（2026-12-12 用户裁：两处 UI 一致）。
           */
          auto?: boolean;
          /** 自动压缩为什么压（人话；手动 / compress 工具缺省） */
          reason?: string;
          /** 稳定的原因枚举（#321 §4.4：context-watermark / cache-ttl-* / cache-hit-drop…） */
          reasonCode?: string;
          /** 触发决策数据（#321 §4.4：idleMs / ttlMs / ttlSource / providerTtl / bucketHitRate / missProb） */
          data?: Record<string, unknown>;
          /** 触发这次自动压缩的模块名（如 `turn-engine` / `context-guard` / `bot-runtime`） */
          source?: string;
          /** bot 写的摘要正文（结论卡展开看的）；没成 = 缺省，看 summaryError */
          summary?: string;
          /** 摘要没成的原因（折叠已生效）；undefined = 成了或没试 */
          summaryError?: string;
          /** 压缩完成时刻 */
          at: number;
      };

/**
 * 一个场景的成本预测（输入 token 估算 + 两档花费）。
 *
 * 两档 = prompt cache 全命中（cacheRead 价）/ 缓存全过期（input 全价），都含峰谷倍率；
 * 缓存 TTL 不可预测，实际落在两档之间 —— 界面给区间并显式提示，不给单点值。
 */
export interface CompactCostForecast {
    /** 输入 tokens 估算（多笔请求 = 合计） */
    tokens: number;
    /** 缓存全命中档（USD；无价目 = 缺省） */
    cached?: number;
    /** 缓存全过期档（USD；无价目 = 缺省） */
    uncached?: number;
}

/**
 * 压缩成本预估（`chat.compactEstimate` 的回包；面板点压缩前给个数）。
 *
 * 2026-12-17 用户裁（修订）：**核算时不单独显示摘要消耗** —— 预估分两段：
 *   · `compress`：压缩成本预估 —— 执行当前选项这一下的花费：
 *     - 找回记忆：折叠（$0）+ 保留轮次（缓存失效 → 全价）+ 紧接着的自查多步查询
 *       （按生产日志案例估：6 步合计输入 196,481 tok / cacheRead 168,704 / 输出 1,963）；
 *     - 摘要：写摘要 + 同轮收尾回复（2 次全上下文请求）；
 *   · `after`：压缩后成本预估 —— 压缩后下一请求的预测（= `nextTokens` 的两档成本）。
 *   · `noCompress`：不压缩下一请求（保留在协议里供对比/其他消费方；界面已不再展示）。
 * 口径与真压缩同源（`TurnEngine.compactEstimate`）：tokens / retainedTokens 用压缩判据同一份
 * 估算；fixedTokens = 每请求固定开销（system + tools）—— 每次请求都带，不带它会把成本算成 $0。
 * 全是估算，不是 provider 账单，也不含输出 token（按实际）。
 */
export interface CompactEstimate {
    /** 当前 transcript 的估算 tokens（折叠前） */
    tokens: number;
    /** 保留 keepTurns 轮的估算 tokens */
    retainedTokens: number;
    /** 会被折叠的 tokens（tokens - retainedTokens） */
    foldTokens: number;
    /** 每请求固定开销估算 tokens（system + tools；压缩前后的请求都带） */
    fixedTokens: number;
    /** 不压缩：下一请求的预测（界面已不再展示，保留供对比） */
    noCompress: CompactCostForecast;
    /** 压缩成本预估：执行当前选项这一下的花费（找回记忆 = 保留轮次 + 自查多步预估；摘要 = 2 次全上下文请求） */
    compress: CompactCostForecast;
    /** 压缩后成本预估：压缩后下一请求的预测（= nextTokens 的两档成本） */
    after: CompactCostForecast;
    /** 压缩后下一请求的输入估算（固定开销 + 折叠说明/摘要 + 保留区；摘要模式含摘要正文） */
    nextTokens: number;
}

/**
 * 一条 run 的**列表投影**（`diy.jobs.list` 的回包项）：界面画「现在在跑什么」用的那一份。
 *
 * 为什么不直接发注册表的 `RunInfo`：那份是**账本内部形状**（`notified` / `awaitingGroup` /
 * `hadSurvivingGroup` / `dir` …），界面一个都不用；界面要的是「哪条在跑、跑了多久、什么命令、
 * 谁起的、日志在哪」。投影住协议里 ⇒ 服务端只挑一次，两个 surface 不再各猜一遍。
 */
export interface JobRunRow {
    id: string;
    /** RunState：running / exited / killed / failed */
    state: string;
    startedAt: number;
    endedAt?: number;
    /** 已跑时长（运行中 = 到现在；终态 = 收口时刻 − 起点） */
    durationMs: number;
    command: string;
    /** 人话标题（缺省 = 命令首行） */
    title?: string;
    cwd: string;
    logPath: string;
    pid?: number;
    exitCode?: number | null;
    signal?: string | null;
    error?: string;
    /** 谁起的：`taskUri` 是 dsh 的实体地址（房间 / 任务），turnId 是那一轮 */
    origin?: { taskUri: string; turnId?: string };
    /**
     * 结局有没有送到（`false` = 无人接：房间已删 / 成员已退）。
     * 只在这种确定落空时才带 —— 没这个键 = 正常投递或还没收口。
     */
    delivered?: boolean;
}

/**
 * 结构化技能引用（用户显式 `/skill:<名>` 调用留下的那一条，2026-12-17 u16）。
 *
 * 正文不进用户消息了：技能走挂载（`mounts['skill:名']`）进上下文，消息里只留
 * 人写的那句话 + 这个结构化字段（UI 画 chip / 悬停看 desc）。
 */
export interface ChatSkillRef {
    /** 技能名（挂载 id = `skill:${name}`） */
    readonly name: string;
    /** 技能说明（来自 catalog 的 desc） */
    readonly desc?: string;
    /** SKILL.md 的绝对路径（UI 展开组件里看来源路径） */
    readonly path?: string;
    /** 技能正文（发送时从 SKILL.md 读到的正文、去 frontmatter；UI 信息模式看；读不了就缺席） */
    readonly content?: string;
    /** SKILL.md 的完整原文（含 frontmatter；UI 编辑器模式看实际内容；读不了就缺席） */
    readonly source?: string;
}

/**
 * 结构化提及（2026-12-20 u35 任务 → u41 泛化为实体提及）。
 *
 * 正文里存稳定富文本记号 `[显示](mention:<type>:<id>)`（旧 `@<n>` 仍兼容），服务端解析成这条：
 * `kind` = 实体类型（`task` / `project`，用户 2026-12-20 裁），`id` = 实体 id（不是名字 / 号，
 * 以后改 id / 改类型可全文替换重构）。带名称 / 状态快照。存进 `item.data.mentions`（UI 画 chip），
 * 同时进模型的 user 信封 `chat[].mentions` —— 模型直接读到结构，不用猜符号。
 * 认不出的 id **不进** mentions（原文不动，模型当普通文本看）。
 */
export interface ChatMentionRef {
    readonly kind: 'task' | 'project';
    /** 实体 id（task:xxx / 项目 UUID 或旧 proj:xxx）—— 导航 / 查当前名字用 */
    readonly id: string;
    /** 任务号（kind = task 时的快照，正文里的 `@<n>` 的 n） */
    readonly number?: number;
    /** 名称快照（任务标题 / 项目名；任务后来改名以 chats 现查为准） */
    readonly title?: string;
    /** 状态快照（kind = task：open / closed） */
    readonly status?: string;
}

/** 旧名字（u35 只有任务提及）；保持导出名兼容，新代码用 `ChatMentionRef` */
export type ChatWorkMentionRef = ChatMentionRef;

export type Item =
    | (ItemBase & {
          type: 'chat';
          /**
           * `attachments` = 这条消息带的附件（图 / 文件 / 目录引用），由人发进来时附上。
           *
           * 为什么放在 `data` 里而不是新开一个 item 类型：附件**永远属于某条消息**
           * （没有「悬空的附件」），单独成 item 会让「这条图是哪句的」变成要拼的推断。
           * 形状归 `@diy-agent/attachment`（stored / linked 两支），协议层只管装得下。
           *
           * `skills` = 用户显式调用的技能引用（`/skill:<名>`，u16）：正文走挂载进 vars，
           * 这里只留 name / desc 给 UI 画 chip；用户文本 `text` 只留人写的那句话。
           *
           * `mentions` = 正文里提及记号的结构化引用（u35 → u41 泛化）：UI 据此画 chip，
           * 模型信封里同样带上（不用猜符号）。
           */
          data: {
              text: string;
              attachments?: readonly AttachmentRef[];
              skills?: readonly ChatSkillRef[];
              mentions?: readonly ChatMentionRef[];
              /**
               * 统一引用（u93）：正文里 `refTokensOf` 解析出来的结构化引用
               * （task/project/global/workitem/batch/skill/gh/path）—— 消息落库 + 模型信封都带。
               */
              refs?: readonly ChatRef[];
          };
      })
    /**
     * 模型的思考（`reasoning.delta` 流出来的那一段）。
     *
     * 为什么单独一个 item 类型而不是拼进 `chat`：它跟答复是**两件事** ——
     * 答复是「说给你听的」，思考是「我怎么想出来的」；前者要读，后者默认收起来（2026-12-13 用户裁：
     * 「折叠块：一行「想了想…」+ 展开看全文」）。拼进 chat 就再也分不开了。
     */
    | (ItemBase & {
          type: 'reasoning';
          data: {
              /** 正文（流式时逐步变长）；超 `REASONING_MAX_CHARS` 后只留开头，见 `truncated` */
              text: string;
              /** 全文的字数（UI 显示「想了 1.2k 字」；截断时与 text.length 不同） */
              chars: number;
              /** 存下来的只是开头一段（原文更长；完整思考在执行页/会话日志里） */
              truncated?: boolean;
          };
      })
    | (ItemBase & {
          type: 'notice';
          /**
           * `botId`：这条轮级事实是**哪个 bot 的结局**（`endItems()` 由 per-bot 的 session 产出）。
           *
           * 为什么不用 `author`：`author` 有「这是那个 bot 说的话」的含义，UI 据此把它归进 bot 的
           * 回复段（见 chat-core/timeline.ts）；而结局事实必须独立成条。两件事分开记：
           * 条目位置（独立成条）看 `author` 在不在，结局归属看这个字段。
           * 老数据没有它 —— 消费方按 `turnId` 退化处理（见 db.lastFactPerTurn）。
           */
          data: {
              text: string;
              kind: string;
              job?: JobNotice;
              /** 压缩请求 / 压缩结论（两态靠内部 kind 区分，与 data.kind 同步） */
              compact?: CompactNotice;
              botId?: string;
              /**
               * 同为 `kind: 'interrupted'` 的两种事实要分开判：
               * `stopped` = 人按的停（事实，不算故障）；`crashed` = 进程中断（失败，要人管）。
               *
               * 为什么不改成两个 kind：`items_interrupted` 部分索引与撤销 SQL
               * （`deleteInterruptedFacts`）都按 kind 认 —— 改名要动索引和迁移，不值当。
               */
              reason?: 'stopped' | 'crashed';
              /**
               * `kind: 'step-next'` 的可选备注（调用方给的偏离 / 受阻 / 已知问题）。
               * 与 `text`（instruction）分字段：模型下一轮拿到的是 `notify.note`，界面上拼在 instruction 后面。
               */
              note?: string;
              /** `kind: 'notify-batch'`：合并前的来源事件（多来源结构化；`sources[]`） */
              sources?: readonly { kind: string; text?: string; at?: number }[];
              /** `kind: 'notify-batch'`：合并了几条来源 */
              count?: number;
          };
      })
    | (ItemBase & {
          type: 'tool';
          data: {
              name: string;
              args?: unknown;
              /**
               * 结果**正文**。超阈值（64KB）时不再放在这里 —— 正文落库外、条目只留 `output`。
               * 两条判据：有 `result` = 正文在条目里（小输出 / 老数据）；有 `output` = 正文在文件里。
               */
              result?: unknown;
              /** 库外原文引用（见 `ToolOutputRef`）；与 `result` 互斥 */
              output?: ToolOutputRef;
              state: 'running' | 'ok' | 'error';
              /**
               * 失败原因（`tool.completed` 的 `error`，已截断）。
               *
               * 为什么单独一个字段（2026-11-27）：`state: 'error'` 只说明「失败了」，
               * 不说明为什么 —— 模型入参是坏 JSON 时（`AI_JSONParseError`）它根本没有 result，
               * 于是界面上只剩一行「失败 workitem_upsert」，排查得去翻 session_state 里的原始事件。
               */
              error?: { message: string };
              /**
               * 执行耗时（毫秒）—— 只有 bash / pwsh 从结果头里抠得出来时才在。
               *
               * 为什么落成字段（2026-12-13）：卡上那一行要「`cwd: 意图 305ms`」。前端本来想从
               * `output.preview.head` 里 parse，但外置预览到客户端会截短、头尾预览缺收尾分隔符，
               * 实测 19/19 条 parse 不出来 —— 时间只有**落库那一刻**拿得到，就先存下来。
               */
              durationMs?: number;
              /**
               * 退出码（只有 bash / pwsh、且结果头里带 `exit_code` 时才在）。
               * 单行卡上只在**非 0** 时露一个小徽标 —— 命令 exit≠0 时工具本身可能仍是 ok
               * （`grep` 没命中），藏进展开体就等于把失败信号藏了（2026-12-13 review 结论）。
               */
              exitCode?: number;
              /**
               * 工具产出的附件（如 `read_image` 看过的图）—— 只存 ref，不存字节。
               * UI 在工具卡片里据此画出来，让人看得见 bot 看过的图（2026-11-28）。
               */
              attachments?: readonly AttachmentRef[];
          };
      })
    | (ItemBase & {
          type: 'error';
          data: {
              /** 一句人话（旧字段，**永远有**；老数据只带它也能渲染） */
              message: string;
              botId?: string;
              modelKey?: string;
              /**
               * 机器可读的失败事实。
               *
               * 界面要「一眼分清谁的问题、要不要重试、原始错误是什么」，而 `message` 是翻译过的
               * 人话（2026-11-30：gateway 429 过载的 message 里连 "429" 都没有，界面只能显示英文原文）。
               * 事实由看得见原始错误的那一层（`agent.ts`）给，UI 只负责呈现。
               */
              facts?: ErrorFacts;
          };
      });

// ── 事件信封的兼容派生（老条目没有字段时用）──────────────────

/**
 * 老条目没有 `scope` 时按**今天的行为**派生 —— 这份表就是隐式规则的显式版本。
 *
 * 注意它只服务「已有数据」：新条目必须自己写 `scope`，别拿这里兜底（否则又把判断藏回 type 分支）。
 * `interrupted` 现在按实际行为派生为 `ui`（人看得见、模型读不到）；设计目标是 `self`，
 * 那条改动得显式落字段（见 `docs/demo/2026-11-30-event-envelope.html`）。
 */
export function eventScopeOf(item: Item): EventScope {
    if (item.scope !== undefined) {
        // 旧数据：2026-12-14 之前落库的 `scope: 'room'`（Room → Chat 改名）读作 `public`
        return (item.scope as string) === 'room' ? 'public' : item.scope;
    }
    switch (item.type) {
        case 'chat':
            return 'public';
        case 'tool':
            return 'trace';
        case 'reasoning':
            // 思考与工具同一档：只有发起它的 bot 的上下文里有
            return 'trace';
        case 'error':
            return 'ui';
        case 'notice':
            // 今天真正会 `session.post` 给某个 bot 的：作业收口、压缩指令（都定向给一个成员）
            return item.data.kind === 'job-done' || item.data.kind === 'compact-request' ? 'self' : 'ui';
    }
}

/**
 * 老条目没有 `target` 时派生：只有带 `botId` 的定向通知叫得动别人，其余一律不叫醒。
 *
 * 旧数据里 `target` 的收件人键叫 `members`（2026-12-16 改名 `recipients`）——
 * 这里统一归一，调用方只读 `.recipients`。
 */
export function eventTargetOf(item: Item): EventTarget {
    if (item.target !== undefined) {
        const raw = item.target as EventTarget & { members?: unknown };
        if (Array.isArray(raw.members)) {
            return {
                ...item.target,
                recipients: Array.isArray(raw.recipients)
                    ? raw.recipients
                    : (raw.members.filter((value): value is string => typeof value === 'string') as string[]),
            } as EventTarget;
        }
        return item.target;
    }
    if (item.type === 'chat') return { how: 'mention', text: item.data.text, recipients: [] };
    if (
        item.type === 'notice' &&
        (item.data.kind === 'job-done' || item.data.kind === 'compact-request') &&
        item.data.botId !== undefined
    ) {
        return { how: 'explicit', recipients: [item.data.botId], reason: 'owner' };
    }
    return { how: 'explicit', recipients: [] };
}

// ── 出现顺序（2026-12-09 引入 / 2026-12-11 提到协议层）────────

/**
 * 展示顺序 = 条目**出现**的顺序（`order`），不是落库顺序（`seq`）。
 *
 * 房间是 `order` 的唯一分配点，它单调递增且覆盖所有来源（人、bot、通知），
 * 而 `seq` 是 DB 自增列，分配时刻是「条目写进库」—— 挂起很久的条目（ask）、回填的条目（062）
 * 都会拿到一个与真实先后无关的 `seq`。
 *
 * ## 没有 `order` 的条目按 `at` 折算位置（2026-12-09 修）
 *
 * 原来写 `order ?? 0` ⇒ 缺 `order` 的整批当成 0 排到最前。062 回填的那 2099 条
 * （`at` 是 11 月的老时间、`order` 是空的）于是在生产上错位 333 条，用户看到「时序乱了」。
 *
 * 折算法：先在**有 order 的条目**里建「at → order」的梯子（同房间内两者同序），
 * 缺 order 的条目拿自己的 `at` 找到前后两条，取中间值。整份时间线因此只有**一个量纲**。
 *
 * 为什么放在协议层（2026-12-11）：UI 净值时间线与后端派生公共日志（u240
 * `entriesFromItems`）必须用同一个顺序规则 —— 两份实现各改各的，就会变成
 * 「界面上顺序对、bot 读到的顺序错」这种最难查的分叉。
 */
export interface OrderLadder {
    readonly rungs: ReadonlyArray<{ at: number; order: number }>;
}

/** 同一份 items 的梯子算一次、共用（别每次比都重扫） */
export function orderLadderOf(items: readonly Item[]): OrderLadder {
    const rungs = items
        .filter((item) => item.order !== undefined)
        .map((item) => ({ at: item.at, order: item.order as number }))
        .sort((left, right) => left.at - right.at);
    return { rungs };
}

/** 这个条目在时间线上的位置键：有 order 就用它，没有就按 at 在梯子里插值 */
export function orderKeyOf(item: Item, ladder: OrderLadder): number {
    if (item.order !== undefined) return item.order;
    if (ladder.rungs.length === 0) return 0;
    let index = -1;
    for (let i = 0; i < ladder.rungs.length; i += 1) {
        if (ladder.rungs[i]!.at <= item.at) index = i;
        else break;
    }
    if (index < 0) return (ladder.rungs[0]?.order ?? 0) - 1; // 比所有有 order 的都早
    const before = ladder.rungs[index]!.order;
    const after = ladder.rungs[index + 1]?.order;
    return after === undefined ? before + 0.5 : before + (after - before) / 2;
}

/** 按出现顺序排：位置键优先，同键再按 `seq` 稳定排序 */
export function orderedByAppearance(items: readonly Item[]): Item[] {
    const ladder = orderLadderOf(items);
    const keyed = items.map((item) => ({ item, at: orderKeyOf(item, ladder) }));
    keyed.sort((left, right) => left.at - right.at || left.item.seq - right.item.seq);
    return keyed.map((entry) => entry.item);
}

// ── 工具输出的库外引用（2026-11-28）──────────────────────────

/**
 * 工具输出原文落在库外时的引用。
 *
 * 为什么要有它：`entity_items` 里 `tool` 条目独占 145MB（真库，5 条 ≥4MB 吃 60MB），
 * 而这些东西没有查询价值 —— 界面要「跑了什么、成没成、头尾几行」，模型要「需要时自己 read 回取」。
 * 目录：`<数据根>/runs/tool/<YYYY-MM-DD>/<chatId>/<toolCallId>.txt`（按日分区，GC 就是删老目录）。
 */
export interface ToolOutputRef {
    /** 相对**数据根**的路径（数据根搬走后引用仍有效） */
    ref: string;
    bytes: number;
    lines: number;
    /** 超阈值才外置，所以有 ref 时恒为 true（留着让 UI 不必自己算） */
    truncated: boolean;
    /** 头尾各 40 行，UI 直接能画；全文按 ref 去取 */
    preview: { head: string; tail: string };
}

// ── 投递（消息 → bot 的到达状态）────────────────────────────────

/**
 * 一条消息交给某个成员的投递状态。**转移规则见 `delivery.ts` 的状态图**（唯一真源）。
 *
 *   pending   —— 在库里，成员还没开始处理它（UI 的「排队 N」只数这个）
 *   working   —— 成员正在处理它
 *   delivered —— 处理完了（终态）
 *   failed    —— 真的没送到（终态；例如成员被删、恢复时正文彻底丢失）
 *   cancelled —— 用户主动「停止」，队列里的被一起清掉（终态）
 *
 * **2026-11-28 修**：之前是 `pending | working | done` + `note: 'failed'` 这种
 * 两个字段打架的写法（`done` 同时表示「读完了」和「没送到」）。用户原话：
 * 「done 应该是发送成功了……还有个 note，这不是就是在解决状态不足的临时方案吗」。
 * 现在没有第二维：取消与失败是两个不同的终态，用户看到只有四档（`deliveryViewOf`）。
 */
export type DeliveryState = 'pending' | 'working' | 'delivered' | 'failed' | 'cancelled';

export interface Delivery {
    chatId: string;
    messageId: string;
    botId: string;
    state: DeliveryState;
    updatedAt: number;
}

// ── 命令 / 事件（前后端唯一契约）────────────────────────────────

export type Command =
    /** `attachments`：随这条消息一起发出去的附件（已落 blobs / 已 adopt 的 ref，不是原始字节） */
    | { kind: 'send'; text: string; attachments?: readonly AttachmentRef[] }
    /** 不传 botId = 停整个房间；传了只停那个成员。停 = 队列里还没被处理的一并标 `cancelled` */
    | { kind: 'cancel'; botId?: string };

// ── 向用户提问（模型需要人做决定时）────────────────────────────

export interface AskOption {
    value: string;
    label: string;
    description?: string;
}

export interface AskField {
    name: string;
    label: string;
    type: 'text' | 'textarea' | 'number';
    placeholder?: string;
    required?: boolean;
}

/**
 * 一批里的一个问题。
 *
 * 为什么一个提问能带多题：模型经常需要连着定几件相关的事（口径 / 拓扑 / 落地到哪步）。
 * 以前一次 ask 只能问一个，模型只能连调三次工具 ⇒ 界面上三张卡、用户点三次提交、
 * 模型收到三条独立的用户消息。现在一批一次问完、一次提交，用户一屏看全、能对比着答。
 * 这与 dsh（questions[]）、opencode（questions[] → Form fields）、assistant-ui
 * （display:'questions'）的批量契约一致。
 */
export interface AskQuestion {
    /** 批次内唯一：回答按它回传。缺省由闸门分配 q1 / q2 … */
    id: string;
    question: string;
    /** choice = 选项；form = 表单；text = 只有一个自由输入框 */
    kind: 'choice' | 'form' | 'text';
    options?: AskOption[];
    fields?: AskField[];
    /** 选项是否多选 */
    multiple?: boolean;
    /** 选项之外还允许自由输入（"其他：____"） */
    allowFreeform?: boolean;
    /** 这一问的补充说明（背景、影响） */
    note?: string;
    /**
     * 这题是否必须作答，缺省 true。
     *
     * 为什么要它：一批里常有「主决策 + 顺带确认」（比如「要不要顺手改文档」）——
     * 全都强制会逼着用户在明显无关的题上点一下，全都不强制又会让主决策漏答。
     * false 的题在界面上标「（可选）」、可以直接翻过去，提交时不拦。
     */
    required?: boolean;
}

/**
 * 一次待回答的提问 = 一批问题（至少 1 个），一次提交。
 * 为什么要走工具而不是让模型在正文里问：正文里的问题会被大段输出淹掉，
 * 用户看不到"现在需要你决定"；这里渲染成置顶的选项/表单。
 */
export interface AskRequest {
    askId: string;
    /** 这一批问题（至少 1 个）。顺序即界面顺序 */
    questions: AskQuestion[];
    /** 整批的背景说明（每题还有自己的 note） */
    note?: string;
    /** 触发它的工具调用：界面据此把卡片渲染在正文里那个工具行下面 */
    toolCallId?: string;
    /**
     * 提问的成员 id。回答据此投递；卡片找不到自己的工具行时也用它显示头像 ——
     * 否则一张滑出窗口的旧卡片既不知道谁问的，也看不出属于哪一轮。
     */
    owner?: string;
    /**
     * 提问发生在哪一轮。`(turnId, owner)` 就是那张卡片该挂进的那条回复的地址。
     *
     * 为什么必须盖在这里、不能由 UI 反推：卡片的归属靠工具行（`toolCallId`）定位，而那条
     * 工具行可能早滑出窗口了。没有 turnId 时 UI 只能造一张 `turnId: ''` 的独立卡片 ——
     * 它在数据上不属于任何一轮，既不参加"正在输入"的匹配，也不认领这一轮的页脚。
     */
    turnId?: string;
    at: number;
}

/**
 * 其中一题的回答：choice 用 values，form 用 fields，text 用 text。
 * `skipped` 与"没答"是两件事 —— 用户明确跳过时记 true，模型据此区分
 * 「他不想定」和「他漏了」（dsh 用 `{selected:[]}` 占位、shadcn 用 status:'skipped'
 * 表达同一件事，两家独立收敛）。
 */
export interface AskQuestionAnswer {
    /** 对应 AskQuestion.id */
    id: string;
    values?: string[];
    fields?: Record<string, string>;
    /** 自由输入（allowFreeform / kind='text'） */
    text?: string;
    /** 用户明确跳过了这一题 */
    skipped?: boolean;
}

/** 用户的回答：按题回传，一次提交整批 */
export interface AskAnswer {
    answers: AskQuestionAnswer[];
}

/**
 * 已经有结局的提问（被回答 / 被取消）。
 * 卡片不消失：留在时间线上把用户选过的项标出来，选项与答案的对应关系一眼可见。
 */
export interface AnsweredAsk {
    request: AskRequest;
    answer?: AskAnswer;
    cancelled?: boolean;
    /**
     * 过期（`cancelled` 的一种）：不是环境没了，而是**它依赖的状态翻篇了** ——
     * 提问者已经开了新一轮，或同一个人又提了一次问。界面上必须点明这件事
     *（「已过期：它已经继续工作了」），不能和其它失效混成一句「已失效」。
     */
    expired?: boolean;
    reason?: string;
    /** 收尾时刻（毫秒） */
    at: number;
}

/**
 * 一轮的进展分档（UI 按它渐进揭示：quiet 与现在完全一致 → slow 灰字提示 → stalled 报警）。
 *
 * 为什么放在 protocol 而不在 UI 里算：阈值只有一份，就在服务端的
 * `progressPolicyFromStall(DEFAULT_STALL)`（60s / 120s / 300s）；UI 拿秒数再比一次就是第二份真源。
 */
export type ProgressStage = 'quiet' | 'slow' | 'stalled';

/**
 * 一条调用链 span（观测用，进「执行」视图的账本）。
 *
 * 形状与后端内存环、落盘文件同构（`RecentSpanEntry`）：**一处序列化、多处读**，
 * 读的人不该分两套解析。属性已经过 4 KB 预算压缩（大的正文键会变成 `<省略 N 字节>`）。
 *
 * 进 `StreamEvent` 而不是另开一个话题的理由：它天然属于某个房间
 * （`attrs['gen_ai.conversation.id']` 就是房间 id），跟着房间流走就免费拿到
 * 「按会话订阅」——用户 2026-12-09：「那个会话就观测哪个会话的 session 事件」。
 */
export interface TraceSpan {
    readonly name: string;
    readonly trace_id: string;
    readonly span_id: string;
    readonly parent_id?: string;
    /** ISO 带时区（与日志同一格式） */
    readonly at: string;
    readonly duration_ms?: number;
    readonly status?: string;
    readonly attrs?: Record<string, unknown>;
    /** 单调递增：同一毫秒内的两条也能排定先后 */
    readonly seq: number;
}

/** 传输层回推给 UI 的事件流（目前是 SSE，将来可能是 diy-rpc 订阅） */
export type StreamEvent =
    | { kind: 'item'; item: Item }
    | { kind: 'delivery'; delivery: Delivery }
    | { kind: 'error'; message: string }
    /**
     * 账本 / 批次有变化（WorkItem增删改、批状态 / 修改要求 / 验收等）—— 房间级事实广播。
     *
     * 2026-12-20：账本界面以前靠 5 秒轮询刷新（浏览器还会节流后台定时器）；改成这条推送，
     * 收到就重拉 workItems.list / batches.list。**不带内容** —— 拉一次只要几毫秒，
     * 事件里再造一份口径只会跟真源漂。
     */
    | { kind: 'ledger.changed' }
    /**
     * worker 租约变了（acquire / release / revoke / 过期 / write）—— 项目级事实广播（u84）。
     *
     * 不带内容：侧栏蜂窝收到就重拉 `works.worker.list`（5s 轮询降为兑底）。
     */
    | { kind: 'worker.changed' }
    /**
     * 技能清单有变化（新建 / 改名 / 删除 / 改 SKILL.md）—— 房间级事实广播。
     *
     * 不带内容：UI 收到就重拉 `skills.list`（`+` 菜单 / `/skill:` 补全都用同一份清单）。
     */
    | { kind: 'skills.changed' }
    /** 模型在等用户回答 */
    | { kind: 'ask'; request: AskRequest }
    /** 已回答（或被取消 / 超时 / 过期） */
    | {
          kind: 'ask.answered';
          askId: string;
          answer?: AskAnswer;
          cancelled?: boolean;
          expired?: boolean;
          reason?: string;
      }
    /** 当前正在说话的成员（空数组 = 都停了）。谁是"说话中"由房间说了算，不由 UI 猜 */
    | { kind: 'running'; botIds: string[] }
    /**
     * 一条 span 刚刚结束（执行视图的数据源）。
     *
     * 为什么推而不是轮询：界面每 2 秒轮询一次，那些请求自己还带 span —— 既慢又自噪
     * （500 条窗口被 rpc 灌满，真事见 `span-ring.ts` 的 `keep`）。推送则天然是「一结束就到」。
     * 未打开执行视图的订阅者收到也无害（reducer 对未知 kind 返回原 state）。
     */
    | { kind: 'trace'; span: TraceSpan }
    /**
     * 某一轮结束了，以及**为什么**（`completed` / `max-tokens` / `interrupted` …）。
     *
     * 这是**事实广播**，不是错误：页面用它显示消息页脚的结局（"这一轮是怎么停的"），
     * 而"该做什么"由时间线上的 notice / error 条目说。两者分工，不要合并 ——
     * 页脚是稳定的一行，条目是可能有多条的解释。
     *
     * 刷新后不带回来（它不在快照里）：ephemeral 的结局靠条目持久，`completed`
     * 本来也不需要页脚。
     */
    | {
          kind: 'turn.end';
          botId: string;
          turnId: string;
          reason: TurnEndReason;
          /**
           * 这一轮的起止时刻（epoch ms）—— 与 `turn.start` 的 `startedAt` 是**同一个值**。
           *
           * 为什么必须由服务端成对给出：消息头写开始时刻、底部结算行写「耗时 + 结束于」，
           * 前端拿 `Date.now()` 或条目时间自己估，两个数字会各算各的（跨刷新更明显）。
           */
          startedAt?: number;
          endedAt?: number;
          /** 本轮实测用量（模型给的，不是估算）：结算行写 tokens 用它 */
          usage?: TurnUsage;
          /**
           * 本轮**实际生效**的模型键（例：`gh@commandcode/meta/muse-spark-1.3-contributor`）。
           *
           * 为什么独立给、不从 `pricing` 推：报错 / 被中断的轮次没有 `pricing`
           * （它要求「拿到 usage + 模型在目录里」），但「用的哪个模型」恰恰是排查
           * 这类轮次时最想知道的第一个事实。2026-12-05 实测：一轮跑了 98 次请求，
           * 库里一个模型名都查不到，只能去 grep 日志。
           */
          modelKey?: string;
          /** 本轮花费（USD；模型无价目 ⇒ 缺席，不写 0） */
          cost?: number;
          /** 本轮按什么价算的（模型 / 价目 / 峰谷倍率快照） */
          pricing?: TurnPricing;
          /** 本轮发起的工具调用数（结算行的「N 次工具」；缺省 = 这一轮没调工具） */
          toolCalls?: number;
          /**
           * 本轮的重试记录（缺省 = 一次也没重试）。
           *
           * 为什么要它（2026-12-06）：重试是**过程**，但它改变「这一轮花了多久 / 会怎样结束」，
           * 所以结算行要说「重试 2 次」、失败卡要列出每次的原因。
           * 实时的那一份走 `kind: 'retry'` 事件，这个只负责「事后还查得到」。
           */
          retries?: TurnRetries;
      }
    /**
     * 这一轮**正在重试**（ephemeral，实时）。
     *
     * 为什么单开一个事件而不复用 `progress`：`progress` 说的是「这一轮还在等吗」（秒数 / 档位），
     * 而「第 2/5 次重试，4 秒后重发」是另一类事实 —— 它的语义是「没出错、别管我，我马上再来」，
     * 恰好与失败相反。混进 progress 的 stage 档位里，`stalled` 那句「疑似卡住」就会和
     * 「正在重试」同时出现，自相矛盾。
     *
     * 与 `progress` 同纪律：**不进 items、不进快照**（过程不上墙），刷新即失 ——
     * 下一秒要么重试成功（什么都没发生过）、要么失败（落一条错误条目 + 结算行里的 retries）。
     */
    | {
          kind: 'retry';
          botId: string;
          turnId: string;
          attempt: number;
          max: number;
          code: string;
          /** 人话原因（服务端用 `retryReasonText` 拼） */
          reason: string;
          /** 这次重试前等多久（0 = 不等，例如压完上下文立刻重发） */
          delayMs: number;
          /** 等待的起点（epoch ms） */
          at: number;
      }
    /**
     * 一轮**开始**了（ephemeral）：带着服务端认定的开始时刻，供消息头与「已用 Ns」走字。
     *
     * 没有它，运行中的耗时只能从「本轮第一条条目」倒推 —— 那条通常是用户消息，看起来
     * 等价，但它是**落库**时刻而不是**开跑**时刻（排队、唤醒都有几十毫秒到几秒的差），
     * 而且收轮时 `turn.end` 给的 startedAt 会把它改掉，界面上的秒数会跳一下。
     */
    | { kind: 'turn.start'; botId: string; turnId: string; startedAt: number }
    /**
     * 这一轮**某一步**的真实用量与金额（ephemeral，实时）。
     *
     * 为什么要有（2026-12-08 用户报）：轮末的 `turn.end` 才带 usage / cost，于是
     *   · 「跑到第 5 步花了多少」在会话里看不到，只能干等这一轮结束；
     *   · 以失败 / 中断收尾的轮拿不到 `turn.end` 里的用量 —— 历史里那一轮的花费永远空白。
     * 现在每步一推（同一份事实同时同步落进会话 journal，崩溃也不丢），界面实时累加；
     * 刷新后由 journal 重放 + 结算行补齐，不靠这条 ephemeral 事件。
     */
    | {
          kind: 'turn.usage';
          botId: string;
          turnId: string;
          /** 本轮内的步序号（0 起） */
          step: number;
          /** 这一步实际用的模型键 */
          modelKey: string;
          /** **这一步**的用量（不是累计） */
          usage: TurnUsage;
          /** 这一步的金额（USD；模型无价目 ⇒ 缺席，不写 0） */
          cost?: number;
          /** 到这一步为止这一轮的累计（界面直接显示，不用自己再累） */
          running: { usage: TurnUsage; cost?: number; requests: number };
          /** 缺席 = 主请求；`vision` = read_image 这类子请求 */
          source?: 'vision';
      }
    /**
     * 这一轮**此刻在等什么、有多久没动**（即时事实，UI 的"还活着吗"用它）。
     *
     * 与 `running` 的分工：`running` 回答"谁在跑"（布尔级），这里回答"卡在哪"（诊断级）。
     * 与 `turn.end` 一样是 ephemeral：**不进快照、不进 items** —— items 是给人和别的 bot
     * 看的上下文，心跳污染它会让模型以为发生了什么事。
     *
     * 节流由服务端做（awaiting / alive 翻转、跨 60/120/300s 阈值才发，最多每 5s 一条）；
     * 客户端拿 `idleMs` 做初值自走，不需要每秒钟效、也不需要时钟校准。
     */
    | {
          kind: 'progress';
          botId: string;
          turnId: string;
          /**
           * 机器读短语（人读文案在 UI 拼）：
           *   `model-first` 等模型的第一块数据（排队 / 冷启都在这里）
           *   `model-stream` 模型在吐字（这一步已经有过数据）
           *   `after-tool` 工具都回来了、正在发下一条请求
           *   `tool:<name>` 某个工具在跑（配合 `toolStartedAt` 算「已跑多久」）
           *   `ask` / `compact` 等回答 / 压缩上下文
           */
          awaiting: string;
          /** 第几步（从 1 开始；一次模型请求 = 一步，工具跑完进下一步） */
          step: number;
          /** `awaiting` 是 `tool:<name>` 时：这个工具什么时候开始的（ms） */
          toolStartedAt?: number;
          /** 距最后一次进展多少毫秒（服务端算，客户端从这点起自走） */
          idleMs: number;
          /** 这个 await 有没有活的证据（工具还在吐输出 / 模型还在吐字） */
          alive: boolean;
          /**
           * 阈值分档，由服务端算（保证阈值只有一份：服务端的 `progressPolicyFromStall`）。
           * UI 不要自己拿秒数比 —— 那是第二份阈值，注定了会漂。
           */
          stage: ProgressStage;
      }
    /**
     * 常驻流刚连上（含重连成功）：客户端据此补拉快照，填平断线期间丢的事件。
     *
     * `keepaliveMs`：服务端向客户端声明「我以后会每隔这么久发一条 `keepalive` 帧」。
     * 缺省 / <=0 = 老服务端或未启用保活 —— 客户端据此关闭「静默看门狗」（没有保活
     * 依据时不能把空闲当成卡死：2026-12-30 部署偏斜让全部流每 30s 被误杀重开）。
     */
    | { kind: 'ready'; keepaliveMs?: number }
    | { kind: 'done' };

/** 房间自己会发的事件（`done` 属于传输层，不属于领域） */
export type ChatEvent = Exclude<StreamEvent, { kind: 'done' }>;

/**
 * **全局活动帧**（实例级，不属于任何房间）：这一刻整个进程里有什么在跑。
 *
 * 为什么需要它：房间流只盖「你在看的那个房间」，而用户在别人的页 / 导航收起时
 * 也想知道「现在有没有活在跑」（侧栏每一行、标题栏那颗图标）。三个选择里选了
 * 「服务端推一条全量快照」而不是「调快 `chat.list` 轮询」：轮询要算全部房间的
 * 草稿 / 待答 / 末条时间，房间一多就白烧；而这里推的是**已算好的结果**，只在
 * turn 起停 / 作业起停时发一次。
 *
 * 口径：`chats` 只列**有在跑成员**的房间（空数组 = 都闲着），`jobs` 是在跑的
 * 后台作业数（实例级账本）。两者都只有「数」和「谁在跑」—— 详情（命令 / 输出 / 卡在哪）
 * 仍旧各回各家（房间流 / `diy.jobs.list`），这里不当第二个真源。
 */
/**
 * 需要人注意的提醒（实例级广播，UI 据此弹 OS 通知 / 置顶提示）。
 *
 * 为什么挂在 ActivityFrame 上而不是房间流：提醒要通知「不在看这个房间」的人
 * （ask 升级 / 轮次失败 / 休眠醒来）。房间流只在打开那个房间时才有订阅者，
 * 而活动流是实例级、全页面常驻的那一条。
 *
 * `id` 是去重键：同一件事（同一 ask 同一级 / 同一轮失败）只提醒一次，
 * 客户端按 id 判「新不新」。
 */
export interface AttentionAlert {
    id: string;
    /** `watch` = 巡检发现（Work #338 u5：agent / work 面 Finding → 实例级提醒） */
    kind: 'ask-escalated' | 'turn-failed' | 'wake' | 'watch';
    level: 'info' | 'warn' | 'urgent';
    title: string;
    body?: string;
    chatId?: string;
    askId?: string;
    at: number;
}

export interface ActivityFrame {
    kind: 'activity';
    /** 有成员在跑的房间：`botIds` 就是那个房间此刻的 running 集合 */
    chats: { id: string; botIds: string[] }[];
    /** 在跑的后台作业数（一个实例一张表） */
    jobs: number;
    /**
     * 最近仍值得提醒的事件（无则缺省：老服务端 / 没提醒时不出这个键）。
     * 有新增就会推一帧新的活动快照 —— 客户端按 `id` 判新并弹通知。
     */
    alerts?: AttentionAlert[];
}

export interface Snapshot {
    items: Item[];
    /**
     * 这个房间**一共**有多少条 item（分页提示用：上面还有多少条没加载）。
     *
     * 缺省 `undefined` = 老服务端 / 已加载全量 —— 界面上就不说“还有更多”。
     */
    totalItems?: number;
    /**
     * 服务端只给了**最近一截**（`items` 不是从第一条开始的）。
     *
     * 为什么要有（2026-11-26 实测）：一个 6000+ 条的房间里 `chat.history` 一次回包
     * **5.7 MB**，浏览器 JSON.parse + 渲染就是 2~5 秒的长任务 —— 用户感受到的
     * “切任务很慢、点输入框要几秒”。现在默认只发最近的 400 条，这个标记告诉界面
     * “上面还有更早的”，由用户主动要（`load(id, { limit: 0 })`）。
     */
    truncated?: boolean;
    deliveries: Delivery[];
    /** 还在等用户回答的提问（刷新页面后卡片要能恢复） */
    asks?: AskRequest[];
    /** 已经有结局的提问（最近的若干条）：刷新后卡片仍在，显示已选状态 */
    answeredAsks?: AnsweredAsk[];
    /**
     * **服务端事实**：这一刻还在跑的成员（= 房间的 `running` 集合，与运行中广播同源）。
     *
     * 为什么必须进快照：客户端原先靠「快照里有没有 `status:'streaming'` 的条目」倒推，
     * 而一轮卡在**等上游**（还没吐第一个字）时一个流式条目都没有 —— 刷新之后既没有
     * 「正在说话…」也没有停止按钮，用户看不出它在跑、更停不掉（2026-11-23 实测）。
     *
     * 缺省 `undefined` = 老服务端：客户端退回旧的倒推。空数组是**有意义**的（确实没人跑）。
     */
    speaking?: string[];
    /**
     * 还在跑的那几轮的**开始时刻**（botId → epoch ms）：给消息头与「已用 Ns」走字。
     *
     * 只装 `speaking` 里那些 bot 的 turn；刷新后 `turn.start` 事件丢了，但时间不会变 ——
     * 所以它是快照事实，不是事件重放。缺省 / 缺某个 bot = 老服务端或数据没到，
     * 客户端退回用条目时刻（只会差几十毫秒，不会空白）。
     */
    runningTurns?: Array<{ botId: string; turnId: string; startedAt: number }>;
    /**
     * 快照那一刻「在干什么」（在跑的那几轮的当前进展）。
     *
     * 为什么必须进快照：`progress` 事件只在事实变化时才发，新开的页面 / 重连带不到
     * 当前值 —— 界面只能退化成「本轮跑了 ≥180s 就报疑似卡住」（2026-12-13 实测）。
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
     * **每一轮的结算事实**（落盘）：结算行要的耗时 / tokens / 步数 / 工具次数。
     *
     * 为什么必须落盘：`turn.end` 只是广播（`chat.ts` 的 `case 'turn.end'`），发完就没了。
     * 刷新后客户端只剩 `runningTurns`（在跑的那几轮），已收的轮次一律没有 `endedAt`
     * —— 于是 `turnSettleOf` 返回 undefined，`TurnFooter` 整行不渲染，历史轮次底下
     * 什么都没了（用户 2026-11-27 报的就是这个）。
     *
     * 缺省 `undefined` = 老服务端（只认 `runningTurns`）；空数组有意义（确实一轮都没跑完）。
     */
    turnSettlements?: TurnSettlement[];
}

/**
 * 一轮跑完后的结算事实（**落盘的那一份**，`turn_facts` 表一行）。
 *
 * 字段从 `TurnEndReason` / `TurnResult` 里挑「结算行要用的那几个」：不整包 reason，
 * 因为其中大半（`finishReason` / `note` / `awaiting` / `idleMs`）只对出错的那一轮有意义，
 * 而这张表每轮一行、要跟 chat 活一样久。`steps` / `toolCalls` 仍留在 `reason` 里归位不到 ——
 * 所以单独提上来两个数，与 `settleFactsOf` 读的位置一致。
 */
export interface TurnSettlement {
    botId: string;
    turnId: string;
    /** 轮号（房间内递增）：同一 bot 的历史轮次靠它排序 */
    turn: number;
    /** 开始时刻（缺省 = 那一轮没报，客户端退回用条目时刻） */
    startedAt?: number;
    /** 结束时刻 —— **这一行存在的理由**：没有它就没有结算行 */
    endedAt: number;
    /** 本轮实测用量（上游报的；缺省 = 没拿到，不要用 0 充数） */
    usage?: { inputTokens: number; outputTokens: number };
    /**
     * 本轮实际生效的模型键（与 `turn.end` 的 `modelKey` 同一个值）。
     *
     * 缺省 = 老数据（那时候没记）。**不要用 defaultModel 充数** —— 那一轮用的可能不是它。
     */
    modelKey?: string;
    /**
     * 本轮花费（USD，算好就落盘）。
     *
     * 为什么存金额而不是只存「模型 + 用量」事后重算：改一次价目，历史账全变 ——
     * 用户看到「上周这轮花了 3 分」今天就变成 5 分，这种数没人敢用来做决定。
     * 缺省 = 模型无价目 / 没报用量（不写 0）。
     */
    cost?: number;
    /** 本轮按什么价算的（模型 / 价目 / 峰谷快照）；缺省 = 老数据或没算过 */
    pricing?: TurnPricing;
    /** 本轮工具调用数（与 reason.toolCalls 同值；缺省 = 没报） */
    toolCalls?: number;
    /**
     * 怎么结束的 —— **整包存**（`TurnEndReason`）。
     *
     * 不挑字段出来：客户端那边 `TurnSettlement.reason` 就是这个类型、`settleFactsOf` 读
     * `reason.steps` / `reason.toolCalls`、`endFooterOf` 读 `reason.type` 换档。
     * 在这里拆成 `steps` + `endType` 两个扁平字段，客户端还得拼回去（拼错就是结算行
     * 说错话），不如让两端用同一个类型。
     */
    reason?: TurnEndReason;
}

/** capabilities 决定 UI 显示哪些按钮（不要写 surfaceId 分支） */
export interface Capabilities {
    /** 运行中还能发消息（在下一个 step 边界插入） */
    nextStep: boolean;
    approval: boolean;
    multiAgent: boolean;
    replay: boolean;
}

export const DEFAULT_CAPABILITIES: Capabilities = {
    nextStep: true,
    approval: false,
    multiAgent: true,
    replay: false,
};

// ── 运行时事件（模型 → 投影层）───────────────────────────────────

/**
 * 一轮的计价快照：按哪家的哪个模型、什么价目、乘了几倍。
 *
 * 金额**不在**这里（只在 turn 的 `cost` 上）：同一件事存两份，就有两个会漂的真相。
 * `rates` 缺省 = 模型在目录里但没配价目（界面说「未定价」）。
 */
export interface TurnPricing {
    providerId: string;
    modelId: string;
    /**
     * 峰谷倍率（一个概念一个对象）：`factor` 给机器乘，`label` 给人看。
     *
     * 拆成两个平铺字段就会被单独消费、单独改 —— 而它们描述的永远是同一件事。
     */
    multiplier: { factor: number; label?: string };
    /** 当时生效的价目（USD / 1M tokens；缺省 = 未定价） */
    rates?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
    /**
     * 视觉子请求（read_image）的计价快照：它可能跑在与主模型不同的模型上。
     *
     * 金额已并进 turn 的 `cost`；这里只是说明「哪几段旁路调用、按什么价」。
     */
    vision?: readonly TurnPricing[];
}

/**
 * 一轮的实测用量（上游报的，非估算）。`inputTokens` 含缓存读，与上游口径一致。
 *
 * 缓存两桶**单独给出**，缺省 = 上游没报（不是 0）：命中的输入与写入的输入跟普通输入不是一个价
 * （DeepSeek 差一个量级），只给总输入算不出钱。已知关系是
 * `inputTokens ⊇ cacheReadTokens + cacheWriteTokens`，所以计价侧要按
 * 「非缓存 = inputTokens − cacheRead − cacheWrite」拆桶，不能拿 inputTokens 直接乘非缓存价。
 */
export interface TurnUsage {
    inputTokens: number;
    outputTokens: number;
    /** 缓存读（命中）tokens；缺省 = 上游没报（不可测，不按 0 收钱） */
    cacheReadTokens?: number;
    /** 缓存写 tokens；缺省 = 上游没报 */
    cacheWriteTokens?: number;
}

/**
 * 一轮为什么结束。**只说事实，不猜原因**（判据在 runtime，文案在 UI）。
 *
 * 存在的理由：没有它的时候，「被输出上限截断」和「正常说完」在数据里长得一模一样 ——
 * 用户看到的是「执行一半就停下、UI 却显示完成」。老路径（`##288`/`##429`）有这套词汇，
 * entity-runtime 迁移时丢了，这里补回来。
 */
export interface TurnEndReason {
    /**
     * `unknown` = 我们**不知道**为什么停（没收到收尾信号 / 上游给了不认识的收尾原因 /
     * 空产出就停）。它按错误处理：不发结论，时间线上一条错误。
     * 「没有证据」不等于「正常完成」（未知按错误处理，见 end-reason.ts）。
     *
     * `stalled` = 我们**非常知道**为什么停：模型流太久没进展，agent 层的 StallWatchdog
     * （`stall-watchdog.ts`）主动 abort 了本轮，并随 `run.failed.stall` 把「卡在哪 / 等了多久」带上来。
     * 不能塞进 `unknown` —— 那是「不知道」，而 stall 知道在等谁、等了多久。
     */
    type:
        | 'completed'
        | 'max-tokens'
        | 'max-steps'
        | 'filtered'
        | 'tool-mismatch'
        | 'interrupted'
        /** 轮内上下文到了水位线（W×ceilingRatio）→ 本轮被打断，轮外自动压缩后继续（#348） */
        | 'context-watermark'
        | 'stalled'
        | 'unknown'
        | 'error';
    /** 上游的 `finishReason` 原文（`stop` / `length` / `tool-calls` / `error` / …） */
    finishReason?: string;
    /** 细因（机器读，`type` 只到类别）：`no-finish` / `empty-output` / `finish=xxx` */
    note?: string;
    /** 本轮实际发出去的输出上限（对账用：到底哪一层截的） */
    maxOutputTokens?: number;
    /** 本轮的步数上限（`max-steps` 撞的是这个数；对账用） */
    maxSteps?: number;
    /** 本轮的 step 数（多轮工具循环时用于区分「说完了」和「刚到一半」） */
    steps?: number;
    /**
     * 本轮发起的工具调用数（结算行的「N 次工具」）。
     *
     * 与 `steps` 分开：一步可以零次工具（纯思考）、也可以并行几次；用户看「跑了多久 /
     * 用了多少 token / 调了几次工具」比看 step 数有意义。缺省 = 一次也没调。
     */
    toolCalls?: number;
    /**
     * `stalled` 时：卡在哪个 await（`model-stream` / `tool` / `tool:<name>` / `compact`）。
     *
     * `tool`（无名字）来自 StallWatchdog 的 `phase:'tool'`（缺省 `toolMs:0`，正常不会出现）；
     * `tool:<name>` 是 session 层自己的写法（它知道工具名）。
     */
    awaiting?: string;
    /** `stalled` 时：多久没有进展（毫秒） */
    idleMs?: number;
    /**
     * `context-watermark` 时：被打断那一轮的**原轮首消息**（截到 ~500 字）。
     *
     * 继续轮要把它原话给 bot（“接着被打断的那一轮，原来要干的是这个”）。
     */
    triggerText?: string;
}

// ── bot 状态投影（`diy.bots.rows`）────────────────────────────────

/**
 * 这个 bot 此刻要你干什么 —— **一个值，不是一组标志**。
 *
 * 优先级 running > asking > needs-attention > idle：在跑时哪怕上一轮是错的也不催你
 * （它自己会接着干），跑完若还是错，下一轮才冒出来。
 *
 * **与 `bots.state` 不是一回事**（2026-12-12，u264 改名）：那是**生命周期**（`active` / `paused` /
 * `stopped` —— 这个 bot 能不能被叫醒），存库、跟着 run 的暂停停下；这个是**此刻的相位**，
 * 纯派生、不落库（`bot-phase.ts` 是唯一派生点）。名字里不许再有「state」。
 */
export type BotPhase = 'running' | 'asking' | 'needs-attention' | 'idle';

/**
 * 一个 bot 在某个房间里的**一行状态**（`diy.bots.rows` 的回包项）。
 *
 * 二级弹层（只要人动手的）与三级表格（全量可筛选）共用这一份 —— 两处不再各算一遍，
 * 否则「弹层说有 3 个出错、表格说有 4 个」这种对不上就必然出现。
 *
 * **故意不带 `closed`**：任务开/关的判据是 UI 的 `isClosed()` 唯一真源（它还要归一
 * 老数据的 `done`/`todo`，并且只对 `task` 成立）。服务端再算一份就会出现两个口径 ——
 * 消费者需要关没关，就按 `chatId` 去查它本来就有的 chat 列表。
 */
export interface BotRow {
    chatId: string;
    /** 房间标题（任务标题 / 项目名） */
    chatTitle: string;
    chatType: 'task' | 'project';
    botId: string;
    botName: string;
    botColor: string;
    /**
     * 这个 bot 用的模型（role 级；空串 = 继承全局缺省）。
     * 2026-12-04 加：左栏 bot 列表要「看得见模型参数」，不在界面上自己推。
     */
    modelKey?: string;
    state: BotPhase;
    /** 上一轮结局；从没在这个房间跑过就没有 */
    outcome?: BotOutcome;
    /** `outcome === 'failed'` 时的原文 */
    outcomeMessage?: string;
    /** 上一轮最后动静的时刻 */
    lastTurnAt?: number;
    /** `state === 'asking'`：在等回答的那道题 */
    askId?: string;
    askTitle?: string;
    /**
     * 还在排队里的投递数（`queued` / `delivering`）。
     *
     * 它**不是** `BotPhase` 的一档（那个是互斥单值，表达「此刻最要紧的一件事」）：
     * 一个正在跑的成员可以同时排着下一条，重启后的待续跑也落在这里。
     * UI 用它在行上多挂一颗灰色「排队中」，不进「要你看」的计数（2026-11-25）。
     */
    queued?: number;
}

/** 模型运行的原始事件（seq 单调；投影成 Item 后 UI 才消费） */
export type AgentEvent =
    | { seq: number; type: 'run.started'; turnId: string; messageId: string }
    | { seq: number; type: 'text.delta'; messageId: string; delta: string }
    | { seq: number; type: 'reasoning.delta'; messageId: string; delta: string }
    | { seq: number; type: 'tool.started'; turnId: string; toolCallId: string; name: string; args?: unknown }
    | {
          seq: number;
          type: 'tool.completed';
          turnId: string;
          toolCallId: string;
          name: string;
          result?: unknown;
          error?: string;
          /** 工具产出的附件 ref（透传到 item.data.attachments） */
          attachments?: readonly AttachmentRef[];
      }
    | { seq: number; type: 'message.completed'; messageId: string }
    /** 流正常结束时的收尾事实（截断/工具悬空都从这里看出来；`run.failed` 则不给它） */
    | {
          seq: number;
          type: 'run.finished';
          turnId: string;
          /** 上游 `finishReason`：`stop` / `length` / `content-filter` / `tool-calls` / `error` … */
          finishReason: string;
          steps: number;
          maxOutputTokens: number;
          /** 本轮的步数上限（`max-steps` 判据：撞到它且上游还想继续才算掐停） */
          maxSteps?: number;
          /** 轮内水位到线把本轮打断了（#348）：不是上游说完，是被我们叫停的 */
          watermarkInterrupt?: true;
      }
    | { seq: number; type: 'run.completed'; turnId: string }
    | {
          seq: number;
          type: 'run.failed';
          turnId: string;
          message: string;
          /**
           * 已经跑完的步数（`finish-step` 计数）——**失败 / 停摆也要带**。
           *
           * 结算行写「几步 + 几次工具」，而这两个数只有运行侧数得到。2026-12-13 实测：
           * 一轮跑过 26 次工具、EPIPE 失败后 `turns.reason` 里 `steps: 0` —— 那不是「真的一步没跑」，
           * 是「这条路径没带」（步数过去只在 `run.finished` 上带）。
           */
          steps?: number;
          /**
           * 上游静默、被 StallWatchdog 判超时中止时带上「卡在哪个时段 / 等了多久」。
           *
           * 有这个字段 = 这是**超时判定**（收尾判据落成 `stalled`），不是一般失败：
           * 中止的事实只有杀它的那一层知道，不带上来就只能报成 `error`。
           */
          stall?: {
              phase: StallPhase;
              waitedMs: number;
              /**
               * `phase === 'tool'` 时：卡住的是哪个工具（同一步并发多个工具时取最早开始的那个）。
               * 文案据此说「bash 在跑时」而不是笼统的「等模型回话时」（2026-12-13）。
               */
              toolName?: string;
              /**
               * **本次模型调用**有没有吐出过东西。
               *
               * 停摆重试的安全性只看这个：`false` = 这次请求一个 token 都没产 → 重发安全；
               * `true` = 已经吐了字 → 重发会出现两遍话，只能判死。
               */
              emittedInCall?: boolean;
          };
          /** 机器可读的失败事实（见 `ErrorFacts`）；UI 用它渲染「错误卡」而不是一句话 */
          facts?: ErrorFacts;
          /**
           * 上游以「上下文超窗」为由拒了这次请求（`context_length_exceeded` 一类的 400）。
           *
           * 有这个字段 = **可以自愈**：压缩一次把历史降下来再发，通常就过了。
           * 与 `stall` 同理，判定要在能看见原始错误的那一层做（`agent.ts`），
           * 只说一句人话的话术会把这条事实彻底丢掉（2026-11-27：一轮内堆过 100 万 token，
           * UI 上只剩网关那句英文，整轮作废且下一轮起步即爆）。
           */
          overflow?: true;
          /**
           * 请求**没送达**：写请求体 / 建连阶段就失败了（`EPIPE` / `ECONNRESET` / `ENOTFOUND` 一类）。
           *
           * 与 `overflow` 同理，这是在能看见原始错误的那一层认出来的事实：
           * 有它 = **模型一个字都还没开始生成** ⇒ 重发是安全的（不会出现两遍话）。
           * 不带的话，上层只能从「Cannot connect to API: write EPIPE」这种人话里反推，
           * 而那已是翻译过的文案（2026-11-29：这类失败一天 6 次，每次整轮作废）。
           */
          transport?: true;
          /**
           * 发前预检未过（u10）：真请求体与上一条摘要相比是意外破坏（无已知换段借口）⇒ 字节尚未发出。
           *
           * 有这个字段 = 模型一个字都没收到 ⇒ 先压 0 轮换段、记一条换段再重发。
           */
          prefixBreak?: true;
      };

/** 停摆看门狗的时段（`first` / `stream` / `tool`；三段的判据与时长各不同） */
export type StallPhase = 'first' | 'stream' | 'tool';

/**
 * 一次重试的事实（实时事件与结算行共用同一形状）。
 *
 * 为什么按「一次一条」给而不是只给个计数：界面要说「第 2/5 次重试 · 上游限流 · 4s 后」，
 * 三个数都得有；而且失败卡里要把每一次的**原因**列出来（连着 5 次 500 与 5 次超时是两回事）。
 *
 * 2026-12-06 用户要求（原话）：「重试策略可以指数退避策略重试 5 次，但需要显性化 UI 体现，
 * 比如『第 1 次重试...』这种」—— 所以这个形状的第一职责就是「能被说成一句话」。
 */
export interface TurnRetry {
    /** 第几次（1 起，对应「第 N/M 次重试」） */
    attempt: number;
    /** 上限（同一轮里恒定） */
    max: number;
    /** 机器码：`gateway/500` / `network/EPIPE` / `stall/first` / `context/overflow` */
    code: string;
    /** 人话原因（服务端拼好，UI 不自己映射） */
    reason: string;
    /** 这次重试前等多久（毫秒；0 = 不用等，例如压完上下文立刻重发） */
    delayMs: number;
    /** 这次等待的起点（epoch ms；客户端拿它自走倒计时，不依赖每秒钟效） */
    at: number;
}

/**
 * 一轮的重试汇总（落 `turn_settlements` 后刷新也还在）。
 *
 * `exhausted` 是**给界面判断要不要引导人点重试**的那个位：预算用尽 / 判据说不可重试
 * 都算「它自己不会再试了」。不用界面拿 `used === max` 自己推 —— 不可重试那一类
 * used 是 0 但同样不会再试。
 */
export interface TurnRetries {
    /** 一共重试了几次 */
    used: number;
    /** 预算（缺省 5，见 entity-runtime/retry-policy.ts） */
    max: number;
    /** 它自己不会再试了（预算用尽 / 这一类不可重试） */
    exhausted: boolean;
    /** 每一次（顺序即发生顺序） */
    items: readonly TurnRetry[];
}

/**
 * 一次失败的「机器可读事实」—— 界面靠它决定长什么样，日志/统计靠它聚合。
 *
 * 为什么不让 UI 自己从 message 里正则反推：文案是翻译层（`friendlyError`）的输出，
 * 随时会改；而且翻译会**丢掉**真相（429 过载那句 message 里没有 429）。
 */
export interface ErrorFacts {
    /** 稳定标识：`gateway/429`、`network/EPIPE`、`timeout/first-byte`、`context/overflow`、`app/unknown`… */
    readonly code: string;
    /** 谁的锅：网络 / 网关 / 上游 provider / 上下文 / 我们自己的 app */
    readonly origin: 'network' | 'gateway' | 'provider' | 'context' | 'app';
    /** 值不值得重试（传输失败、超时、429/5xx 是；401/超窗不是） */
    readonly retryable: boolean;
    /** HTTP 状态（拿到响应才有） */
    readonly httpStatus?: number;
    /** 原始错误：给「原始」开关用；不默认展示 */
    readonly raw?: {
        readonly type?: string;
        readonly message: string;
        readonly stack?: string;
        /** 上游错误体（截断到 2KB，避免把整页塞进条目） */
        readonly responseBody?: string;
    };
    /** 模型不可用时的事实（`code` = `model/disabled` / `model/not-found`）—— 错卡据此给「启用」/「模型设置」 */
    readonly model?: ModelUnavailableFacts;
}

/** 模型不可用的事实：哪个 provider × 哪个 model、为什么不可用（未启用 / 不存在） */
export interface ModelUnavailableFacts {
    readonly providerId: string;
    readonly modelId: string;
    /** disabled = 在目录里但被 `model.yaml` 的 filter 关了；missing = 目录里根本没有 */
    readonly reason: 'disabled' | 'missing';
}

// ── 模型目录的视图（`diy.models.list` 的回包）────────────────────
//
// 为什么放在 protocol：服务端（entity-runtime 从 model.yaml 生成）与客户端（选模型器 /
// 新建房间的缺省值）必须拿同一个形状 —— 各自定义一遍就会漂移，而这次的问题正是
// 「界面自带一份表」与真配置对不上。

/** 价目（$/1M tokens，与 `@diy-agent/model-catalog` 同口径） */
export interface ModelCostView {
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
}

/**
 * 推理强度候选（归一自 models.dev 的 reasoning_options，与 `@diy-agent/model-catalog` 同口径）。
 * 只有 type=effort 的模型才有；缺省（不推理 / 不能选 effort）= 无此字段。
 */
export interface ModelReasoningView {
    efforts: readonly string[];
    /** 该模型第一档，换模型时的默认 effort */
    defaultEffort: string;
}

/** 模型能力标记（表格「能力」列）；缺省 = 上游没声明，不是「不支持」 */
export interface ModelCapabilitiesView {
    vision: boolean;
    toolCall: boolean;
    reasoning: boolean;
    attachment: boolean;
    structuredOutput: boolean;
    temperature: boolean;
    openWeights: boolean;
    /** 支持的输入 / 输出模态（text / image / audio / video / pdf …） */
    inputs: readonly string[];
    outputs: readonly string[];
    releaseDate?: string;
    lastUpdated?: string;
}

/** 目录里的一个模型 */
export interface ModelCatalogModel {
    id: string;
    /** 人可读名（目录里没有就回落到 id，不编造） */
    name: string;
    /**
     * 输入模态（`models.dev` 的 `modalities.input` 投影；缺省 = **不知道**，不是「不收」）。
     *
     * 界面靠它画「收图」标记、并在贴图前拦一道 —— 往不收图的上游塞 image part 换回来的是 400。
     */
    input?: readonly string[];
    contextWindow?: number;
    maxOutputTokens?: number;
    cost?: ModelCostView;
    /** 价目来自哪层：`spec` = models.dev 快照；`override` = model.yaml 覆盖。无价目时缺省。 */
    costSource?: 'spec' | 'override';
    reasoning?: ModelReasoningView;
    capabilities?: ModelCapabilitiesView;
    /** 在目录里启用了吗（`model.yaml` 的 filter 结果）；缺省 = 是 */
    enabled?: boolean;
}

/** 一个 provider 的视图（**永不含 key 值**：账号只有名字与「填没填」） */
export interface ModelCatalogProvider {
    id: string;
    /** 给人看的名字：目录里没有名字字段 ⇒ 就用 id（不编造） */
    name: string;
    /** 上游基址（不含 `/chat/completions`） */
    api: string;
    npm?: string;
    accounts: Array<{ name: string; configured: boolean }>;
    models: ModelCatalogModel[];
}

/** `diy.models.list` 的回包 */
export interface ModelCatalogSnapshot {
    providers: ModelCatalogProvider[];
    /** `model.yaml` 的 `defaultModel`；缺省 = 这个实例还没配（界面不猜一个） */
    defaultModelKey?: string;
    /** `model.yaml` 的 `visionModel`；缺省 = 用当前模型（若 image-capable），否则没有视觉工具 */
    visionModelKey?: string;
    /**
     * 数据根里有没有 `model.yaml`。
     *
     * 不是「目录空不空」的另一种说法：目录空也可能是「配了但没有一家账号填了 key」，
     * 两者的出路不同（一个去写配置、一个去补 key）。`false` 是**明确状态**：界面挂横幅、
     * 不发请求（发了也只会得到「模型目录里没有 …」）。
     */
    configured: boolean;
    /** `model.yaml` 的绝对路径（横幅里给人看 / 复制） */
    modelConfigPath: string;
    /** 目录快照（`<home>/data/models.dev.json`）缺没缺；缺了 = 标准 provider 全没有规格 */
    snapshotMissing: boolean;
}

// ── 配置页的视图（`diy.models.config` / 写方法的回包）──────────────────
//
// 与 `ModelCatalogSnapshot` 的区别就一条：**这里列出目录里全部可用的 provider**，
// 包括还没接进 `model.yaml` 的（`configured: false`）。选模型器只需要「能选的」，
// 配置页要先有候选清单 —— 合成一份回包会逼着选模型器去过滤它不需要的数据。

export interface ModelConfigAccount {
    name: string;
    configured: boolean;
    /** 值是 `$VAR` 引用（键名不是 key 本身） */
    env: boolean;
    /** 字面量 key 的字符数（`env` 时缺省） */
    chars?: number;
}

export interface ModelConfigModel {
    id: string;
    name: string;
    contextWindow?: number;
    maxOutputTokens?: number;
    cost?: ModelCostView;
    /** 价目来自哪层：`spec` = models.dev 快照；`override` = model.yaml 覆盖；无价目时缺省 */
    costSource?: 'spec' | 'override';
    reasoning?: ModelReasoningView;
    /** 能力标记（目录透传；缺省 = 上游没声明）—— 配置页的模型表与 chat 的选模型表共用同一列 */
    capabilities?: ModelCapabilitiesView;
    /** 过了 filter 就会进目录；false = 在目录里但被关掉了 */
    enabled: boolean;
}

export interface ModelConfigProvider {
    id: string;
    name: string;
    kind: 'std' | 'custom';
    /** 在 `model/config.yaml` 里（false = 目录里可用、还没接） */
    configured: boolean;
    /** 规格来自哪个来源（`models.dev` / `custom` / 导入来源 id）；没有规格 = 缺省 */
    source?: string;
    /** 上游基址；缺 = 发不出请求（这家整家进不了目录） */
    api?: string;
    npm?: string;
    /** 规格里声明的环境变量名（填 key 时给人看） */
    envKeys: string[];
    doc?: string;
    accounts: ModelConfigAccount[];
    /** **含被关掉的**（`enabled: false`）：配置页要能把它们再打开 */
    models: ModelConfigModel[];
}

/** 一个来源的问题（故障 provider 带 providerId；整份 JSON 解析失败等没有） */
export interface ModelConfigSourceIssue {
    providerId?: string;
    message: string;
}

/** 来源里的一个 provider 摘要（配置页 provider 树用） */
export interface ModelConfigSourceProvider {
    providerId: string;
    name?: string;
    modelCount: number;
    /** adopted = 采纳进目录；duplicate = 同名被剔除；invalid = 字段校验失败 */
    state: 'adopted' | 'duplicate' | 'invalid';
    issue?: string;
}

/** 配置页「数据源」区的来源状态（`models.config.sources`） */
export interface ModelConfigSourceView {
    id: string;
    builtin: boolean;
    enabled: boolean;
    url?: string;
    /** 实际读 / 缓存的文件（绝对路径） */
    file?: string;
    state: 'ok' | 'disabled' | 'error';
    origin?: 'cache' | 'bundled' | 'file';
    /** 采纳进目录的 provider 数（被同名冲突 / 校验失败剔除的不算） */
    providerCount: number;
    issues: ModelConfigSourceIssue[];
    /** 来源里的 provider 摘要（树形展示用；按文件里的出现顺序） */
    providers: ModelConfigSourceProvider[];
    /** 数据文件 mtime（epoch ms） */
    updatedAt?: number;
}

/** `diy.models.config` 的回包；写方法的回包也是它（写完重算一份，界面不必自己拼） */
export interface ModelConfigSnapshot {
    /** 数据根（页头说清「这份配置写在哪」） */
    home: string;
    modelConfigPath: string;
    snapshotMissing: boolean;
    /** `config.yaml` 顶层 `defaultModel`；没设 = 缺省（界面不猜） */
    defaultModelKey?: string;
    /** `config.yaml` 顶层 `visionModel`；没设 = 当前模型 image-capable 时用它 */
    visionModelKey?: string;
    /** 各来源的加载状态（含 error + 故障 provider 列表；不静默吞） */
    sources: ModelConfigSourceView[];
    providers: ModelConfigProvider[];
}

// ── 消息来源（后端内部，类型放这里以便将来跨进程）─────────────

/**
 * 这条消息谁发的 —— 决定它能不能趁 bot 还在跑的时候并进当前轮。
 *
 * 以前这里是 `InboxMode = 'next-step' | 'next-turn'`，把**实现手段**（插进 step 边界 /
 * 等下一轮）当成了对外概念。其实用户不需要知道"插话"这回事：
 *   · 人的话：能并就并（他还在说，就别等），并不进去就排下一轮；
 *   · 系统的话（作业结束 / 别的 bot 的结论）：永远别插到半句话中间。
 * 两个值按"谁发的"分，比按"怎么送"分少一个概念。
 */
/**
 * 一条消息**是什么在说**：人 / 另一个 bot / 平台机制。
 *
 * 三者必须分开：`human` 能 steer 进正在跑的那一轮（人的插话特权）；
 * `bot` 是另一个参与者说的话 —— 排队等下一轮、**不许 steer**；
 * `system` 是平台自己的事实（提问结算、启动恢复）。
 * 把 bot 的话塞进 system，将来做会议时分不出「机制」和「参与者」。
 */
export type MessageKind = 'human' | 'bot' | 'system';


// ── 下一次请求预估（`chat.nextRequest` 的回包）────────────────────────

/**
 * 上一次 / 下一次请求的**全文**（pretty JSON 文本，同一形状 `{model?, system?, messages, tools?}`）。
 *
 * 请求本身就是一个 JSON/YAML 数据结构 —— 这里不再拆成 system/tools/messages 的指标，
 * 给文本让界面（VS Code 式文本 diff）与 bot 都能直接比较（同一份文本，不各算一套）。
 */
export interface NextRequestPreview {
    readonly ok: boolean;
    readonly chatId: string;
    readonly botId?: string;
    readonly at: string;
    readonly modelKey?: string;
    /** 正在跑一轮（此时 next 是当前轮下一步的预估；false = 下一轮首步） */
    readonly running: boolean;
    /** 预估的下一次请求全文（pretty JSON，含下一步变量增量与输入框草稿） */
    readonly next: { readonly text: string };
    /** 基线全文：当前上下文（上一轮结束时，已含上次 assistant 回复；不含下一步增量与草稿） */
    readonly previous?: {
        readonly at: string;
        readonly text: string;
    };
    readonly note?: string;
}
