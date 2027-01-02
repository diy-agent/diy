// bot-runtime.ts —— BotRuntime：**一个 bot 的运行期**（2026-12-13，u269）。
//
// 以前它叫 `BotActor`、自称「一个房间的聚合根」——而一房一 bot（u246）之后，
// 「这个房间拥有的东西」恒等于「这个 bot 拥有的东西」，那层「actor 拿着一份 bot 数据」
// 就是多余的。现在它是这个 bot 的运行期门面，一个 Chat 的东西都收在这里：
//   · 成员与默认应答（ChatMember：身份 + 本房间的模型/人格覆盖）
//   · 公共日志（TimelineLog：人话 / 结论 / 通知，append-only）
//   · 会话池（每个 bot 一条 TurnEngine）
//   · 回合与展示顺序（turn / order 的唯一分配点）
//   · 路由（@ 规则）、结论发布、投递状态
//
// 不知道 HTTP / SSE：只通过 `emit` 把房间事件交出去，传输层自己决定怎么送。
//
// 领域不变量（改动前先看）：
//   1. 普通消息默认 next-step；被 @ 的人才是收件人，其余人只进上下文不唤醒
//   2. bot 的结论进公共日志，复制给其他 session，**不唤醒任何人**
//   3. bot 之间只能单人 @ 唤醒（@all 在 bot 侧忽略，防一次结论炸醒全房间）
//   4. 压缩只影响自己：没有房间级水位，也没有共享摘要
//   5. 同一房间运行中再发消息 → 沿用当前 turn（时间线不乱）
//
// 状态的真源（改前必读）：`.diy/knowledge/chat/state.md` —— 投递 / 轮 / 相位 / 生命周期 /
// 提问 / 结局 六条轴各有唯一所有者。**磁盘的 `turns.ended_at IS NULL` 只给崩溃兜底**：
// 这个文件里只有 `reportOpenTurns()`（构造）与续跑 `settleOpenTurn()` 读它，别处一律读内存。

import {
    COMPACT_SEGMENT_REASON,
    compareRequestBodyDigest,
    digestOfRequestBody,
    judgeRequestBodyBreak,
    PrefixBreakBlockedError,
    type PersistedRequestBodyDigest,
    type RawRequestCapture,
    type RawRequestSink,
    type RunStopWhen,
} from '@diy-agent/agent';
import type { CompactSettings } from '@diy-agent/compaction';
import { readFile } from 'node:fs/promises';
import { localISOString } from '@diy-agent/time';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';

import type { ModelMessage, ToolSet } from 'ai';
import { convertToLanguageModelPrompt, prepareTools as prepareCoreTools } from 'ai/internal';
import {
    convertToOpenAICompatibleChatMessages,
    prepareTools as prepareOpenAICompatibleTools,
} from '@ai-sdk/openai-compatible/internal';

import {
    resolveApprovalMode,
    mentionsOf,
    stripMentionLinks,
    type ChatSkillRef,
    type ChatMentionRef,
    type ChatRef,
    type CompactEstimate,
    type CompactNotice,
    type ApprovalMode,
    type EventOrigin,
    type EventScope,
    type EventSource,
    type FlowCatalog,
    type FlowSettings,
    type JobNotice,
    type ProgressStage,
} from '@diy-agent/protocol';
import type { ProgressFact } from '@diy-agent/agent';
import { createBlobStore, DEFAULT_HASH_LIMIT, DEFAULT_MAX_BYTES } from '@diy-agent/attachment';
import { TOOL_OUTPUT_MAX_BYTES, TOOL_OUTPUT_MAX_LINES } from '@diy-agent/tools';
import type { AttachmentRef } from '@diy-agent/attachment/types';
import type { ModelPricing } from '@diy-agent/llm-provider/cost';
import type { ProviderStrategies } from '@diy-agent/llm-provider/strategies';
import {
    createMountLayer,
    DEFAULT_PRESENTATION_STRATEGY,
    type ChangeSignal,
    type ContextSession,
    type MountLayer,
    type PresentationStrategy,
} from '@diy-agent/context';
import type { ContextFaultDigest } from './context-faults';
import type { NotifyItem } from '@diy-agent/context/envelope';

import { activitySourceOf, touchActivity } from './activity';
import {
    AskGate,
    askAnswerHeading,
    describeAnswer,
    type AnswerOutcome,
    type AskInput,
    type AskResult,
} from './ask';
import { skillLookupOf } from './skill-lookup';
import {
    BASE_BACKOFF_MS,
    canonicalToolsOf,
    DEFAULT_BUDGET,
    DEFAULT_MAX_STEPS,
    MAX_RETRIES,
    instructionsOf,
    selfcheckInstruction,
    describeToolsDiff,
    diffToolsDigest,
    toolsDigestOf,
    toolsFingerprintOf,
    type Compactor,
} from '@diy-agent/agent';
import { ASK_DRAFT_PREFIX, type CoreStore, type JournalEntry, type WorkRecord } from './db';
import type { AsyncCoreStore, AsyncStore } from './async-store';
import { sourceOf } from '@diy-agent/agent';
import { effectiveModelKeyOf, effectiveVisionModelKeyOf, modelHome, parseModelKey } from '@diy-agent/model-runtime';
import { captureCase } from '@diy-agent/agent/case-capture';
import { TimelineLog, type TimelineEntry } from '@diy-agent/agent/timeline-log';
import type { AttachmentPathOf, AttachmentReader } from '@diy-agent/agent';
import type { TurnUsageTotal } from '@diy-agent/agent/session-journal';
import { loadMountedIds, saveMountedIds } from './mount-store';
import { workDirDigest } from './task-dir';
import { registerSkillNamespace } from './skill-mount';
import { createChatContext, dirsOfChat, skillCatalogOf } from './system-context';
import { A2UI_COMPOSER_HINT, A2UI_COMPOSER_SYSTEM_NOTE, a2uiModeFromEnv, type A2uiMode } from './a2ui-mode';
import {
    envelopeHint,
    flowStepOf,
    promptReminder,
    resolveRemindMode,
    toolReminder,
    type RemindMode,
    type RemindState,
} from './workItems-remind';
import type { AdoptImage, ChatToolsOptions, CompressHost, RunCodeHost } from './tool-host';
import { createToolOutputCapper } from './tool-output';
import type { WorkContextFacts, WorkItemFacts, WorksContextSource } from '@diy-agent/work';
import { jobNoticeOf, jobOwnerOf, type JobOwner } from './jobs';
import { createOutputStore, TOOL_RESULT_OFFLOAD_CHARS } from '@diy-agent/agent/output-store';
import type { JobDoneEvent, RunRegistry } from '@diy-agent/jobs/node';
import type { CacheTtlFacts, CompactEvent, CompactTriggerSnapshot } from '@diy-agent/agent';
import type { SegmentResetKind, SegmentResetRecord } from '@diy-agent/agent/session-journal';
import {
    TurnEngine,
    type CompactOptions,
    type SessionDeps,
    type SessionEvent,
    type SessionStats,
    type Turn,
} from '@diy-agent/agent';
import { publishable } from '@diy-agent/agent';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import type {
    AskAnswer,
    AskRequest,
    Author,
    Bot,
    Delivery,
    MessageKind,
    Item,
    Chat,
    ChatEvent,
    TurnEndReason,
} from '@diy-agent/agent';

/**
 * 日志句柄：业务包只碰 OTel 接口（装配层 `installAppLog` 装了 provider 才落地：
 * jsonl + 终端行（带时间 / trace_id）+ OTLP）。不要在这里碰 console。
 */
const chatLog = logs.getLogger('entity-runtime:chat');

/**
 * 激活类机器通知的批合并窗口（Work #331 u3，缺省 300ms）。
 *
 * 同窗口内到达的多条通知（多条 job 完成 / 回执 / 定时器…）合并成**一轮一条**结构化消息
 * （`notify.kind='batch'` + `sources[]`），不再 N 条通知各起一轮。
 * 窗口开得太短凑不到、太长响应慢；300ms 能吸收同一批收口的抖动（实测 job 收口间隔在百毫秒级）。
 */
const NOTIFY_BATCH_MS_DEFAULT = 300;

/**
 * 一条**激活类机器通知**（Work #331 u3 合批的输入）：job 完成 / 定时器 / 回执 / ask 被答 …
 * 窗口内多条会合并成一条 `notify.kind = 'batch'` 消息（`sources[]` 里保留来源）。
 */
export interface ActivationNotice {
    /** 给模型读的正文（可带前缀） */
    text: string;
    /** 落库 / 展示用的正文（缺省 = `text`） */
    itemText?: string;
    notify: NotifyItem;
    at: number;
    source: { kind: 'job'; jobId: string; botId: string } | { kind: 'system'; id: string; label?: string };
    /** notice 条目上的结构化数据（单条时原样落库；多条合并时只看 `kind`） */
    data: { kind: string; job?: JobNotice };
}

/**
 * 一个 bot 此刻的「在干什么」——对外唯一的形状（2026-12-12，u262）。
 *
 * 三个字段回答三个不同的问题，**不要拿错**：
 *   · `running`：引擎真的转起来了（`pump()` 置位）—— 面板说「在跑」用它
 *   · `hasWork`：在跑 **或** 队列里还有没消费的 —— 判「复用当前轮还是新开一轮」用它
 *   · `turn`：当前轮的身份（没在跑就没有）
 */
export interface BotSnapshot {
    readonly botId: string;
    readonly running: boolean;
    readonly hasWork: boolean;
    readonly turn?: { readonly turnId: string; readonly startedAt: number };
}

/**
 * 「下一次请求预估」的原始素材（只读快照；不发送、不推进 cursor、不落盘）。
 *
 * 只给本进程的读口（`chat.nextRequest` / 预览 tab）：system / tools / messages + 下一步变量增量。
 * 为什么不让调用方自己拼：消息组装有去重、悬空 tool-call 修复、附件说明三道口径，
 * 预估必须与 `TurnEngine` 真发的那份共用同一批函数（详见 `previewNextMessages`）。
 */
export interface NextRequestEstimate {
    /** 估算时刻（ISO） */
    readonly at: string;
    readonly modelKey: string;
    /** 正在跑一轮（此时预览的是当前轮的下一步；false = 下一轮首步） */
    readonly running: boolean;
    /**
     * 下一次请求的**全文**（pretty JSON，形状 `{model?, system?, messages, tools?}`）。
     *
     * 与内容仓 `stepOf` 读出来的上一次请求同形 —— 界面直接拿两份文本做编辑器 diff，
     * bot 也能拿同一份文本校验（不再拆 system/tools/messages 指标）。
     */
    readonly text: string;
    readonly note?: string;
}

/** `nextRequestEstimate` 的选项 */
export interface NextRequestEstimateOptions {
    /** 输入框里尚未发送的草稿（作为新 user 消息拼进预估；缺省不拼） */
    readonly draftText?: string;
    /** 是否拼下一步变量增量（缺省 true；false = 当前上下文基线，不含下一步增量） */
    readonly includeDelta?: boolean;
}

export interface SessionInfo {
    botId: string;
    name: string;
    /** 实际生效的模型键（房间没定 → 数据根 defaultModel）；界面按它算窗口 */
    modelKey: string;
    stats: SessionStats;
    compactions: ReturnType<TurnEngine['compactions']>;
}

/**
 * 缺省读法：`<home>/blobs` 里取字节；`linked`（工作区文件）直接读原路径。
 *
 * 为什么 `linked` 也能读：用户拖进来的工作区图片不该为了一次看图而拷一份 ——
 * 到发请求时按路径读一次就够了（原件被删就自然落到「未送达」）。
 */
function defaultAttachmentReader(home: string | undefined): AttachmentReader | undefined {
    if (home === undefined) return undefined;
    const blobs = createBlobStore({
        maxBytes: DEFAULT_MAX_BYTES,
        hashLimit: DEFAULT_HASH_LIMIT,
        root: join(home, 'blobs'),
    });
    return async (ref: AttachmentRef) =>
        ref.type === 'linked' ? new Uint8Array(await readFile(ref.path)) : blobs.read(ref);
}

/** 缺省路径：stored 在 `<home>/blobs/<relPath>`；linked 用原路径 */
function defaultAttachmentPath(home: string | undefined): AttachmentPathOf | undefined {
    if (home === undefined) return undefined;
    return (ref) => (ref.type === 'linked' ? ref.path : join(home, 'blobs', ref.relPath));
}

export interface BotRuntimeDeps {
    spec: Chat;
    /** 激活类通知合批窗口（ms；缺省 `NOTIFY_BATCH_MS_DEFAULT`；测试可调 0 关掉合批） */
    notifyBatchMs?: number;
    /** 算价器（实例注入；组合根 `builtinModelPricing()` / 自建一份 —— 不再有全局策略表） */
    pricing: ModelPricing;
    /** provider 策略表（实例注入；组合根 `builtinProviderStrategies()` / 自建一份） */
    providerStrategies: ProviderStrategies;
    /** 2026-12-14（#73）：核心逻辑只要 `CoreStore`（31 个方法）—— 域相关的用不上，也不该用（u11 起是异步门面） */
    store: AsyncCoreStore;
    /**
     * 工具装配：由装配方提供（apps/diy 传 `buildChatTools`）。**核心不 import tools 的实现**
     * —— 要把「具体有哪些工具」换成另一套（stub / 别的产品），只换这个函数。
     * 不传 = 这个房间没有工具（纯对话）。
     */
    buildTools?: (options: ChatToolsOptions) => ToolSet;
    /**
     * 外部工具就绪闸（如 MCP 后台连接）：会话第一次对齐工具前先等它。
     *
     * 为什么不能在连接完成后才把工具加进来：tools 定义是指纹 / 前缀的一部分，
     * 先拿「缺外部工具」的快照开跑、随后补进来 ⇒ 每次重启都误报 tools-changed 并全清上下文。
     * 不传 = 没有外部工具（单测 / 纯对话）。
     */
    waitForToolsReady?: () => Promise<void>;
    /**
     * 全量 store：**只给工具装配**（artifacts / workItems 那些工具确实要读写域表）。
     * 核心逻辑（会话 / 对话循环 / 投递）禁止用这个 —— 它存在的意义就是把这个
     * 「核心要做域的事」的事实收在一处，将来工具变插件时删的就是它。
     */
    domainStore: AsyncStore;
    /** 全局 bot 身份表（可变化；u11 起可以返回 Promise，BotRuntime 在 async 入口刷新进缓存） */
    bots: () => Bot[] | Promise<Bot[]>;
    /** 房间事件出口；传输层在这里挂 SSE / rpc 推送 */
    emit: (event: ChatEvent) => void;
    /** 测试注入：假的模型运行 */
    run?: SessionDeps['run'];
    compactor?: Compactor;
    budget?: CompactOptions;
    /**
     * 模型窗口（token）。不传 = 按模型目录查（`contextWindowOf`）。
     *
     * 存在只为测试：水位触发（`shouldCompact`）只在**真实小窗口**下才摸得到，
     * 而真模型的目录值动辄 1M —— 测试要验「到线就压」，得能把窗口调小。
     */
    windowTokens?: number;
    /**
     * 压缩配置（`compact.yaml`；Work #350）：4 字段 —— `strategy` / `keepTurns` / `ceilingRatio` /
     * `cacheTtlFallbackMs`。thunk：系统配置里改完立刻生效，不必重建房间。
     */
    compactSettings?: () => CompactSettings;
    /** 模型 prompt cache TTL 估计（ms）供触发压缩；不传 = 不判断缓存过期 */
    cacheTtlMsOf?: (modelKey: string) => number | undefined;
    /** 缓存 TTL 估计事实（#321 u3：来源 / 历史 f(gap) / 桶命中率） */
    cacheTtlFactsOf?: (modelKey: string) => CacheTtlFacts | undefined;
    /** 缓存过期触发的最少上下文 token（缺省 100k） */
    cacheCompactMinTokens?: number;
    /** 房间的工作目录；不传 = 不给文件/命令工具（只用内置 get_time） */
    cwd?: string;
    /**
     * 现行工作目录 + 缺失 / 回退说明（2026-12-31，Work #304 u2）：**每步现取** ——
     * worktree 改名 / 删除后上下文能标「目录不存在」并跟上最新 worktree。
     * 不传 = 用 cwd（context 自己做目录存在检查）。
     */
    cwdInfo?: () => { path: string; note?: string; isFallback?: boolean } | undefined;
    /**
     * 技能根（缺省 `~/.agents`）。**context 的 skills 节与 `skill` 工具读同一个值** ——
     * 传了就必须两边一致，否则会出现「列表里有、工具说没有」（#25）。
     */
    skillsRoot?: string;
    /**
     * custom 技能目录（rank 300）：app 自己的技能目录 / diy.yaml 的 `skills.customDirs`。
     * 与 `skillsRoot` 一样：**context 的 skills 节、`skill` 工具、技能挂载层、宿主 skills.list 读同一份**。
     */
    customDirs?: readonly string[];
    /**
     * 应用数据根（diy = 实例 home）：`<home>/AGENTS.md` 进规则链首。
     * 不传 = 没有应用级规范（测试 / 无 app 宿主）。
     */
    home?: string;
    /**
     * 代码执行（`run_code`）：引擎 + 进程内 RPC client。不传 = 没这个工具。
     *
     * 为什么拿 `RunCodeHost` 而不是自己 import 引擎：引擎是可换的策略（进程内 vm /
     * worker / 子进程），房间只负责「把它包成工具」，不该决定它在哪个进程跑。
     *
     * **为什么是函数不是值**：deps 是构造 actor 时的快照，而房间 actor 通常先于
     * 「进程内 RPC client」就绪（`seed()` 重读存量房间时，`bindDiyApi` 还没跑）——
     * 传值的话，重启前就存在的房间永远拿不到 `run_code`（实测：bot 手里根本没这个工具）。
     * 取值的时机跟着 `toolsFor` 走（第一次跑 turn），那时 client 已经在了。
     *
     * **入参是 botId**：`api` 按 bot 封装（如 `chat.send` 自动注入 `source`）——
     * 每个成员拿到的 api 带着自己的身份（不能再是一份全进程共享的裸 client）。
     */
    code?: (botId: string) => RunCodeHost | undefined;
    /** 是否开放 shell（缺省开放） */
    shell?: boolean;
    /**
     * 后台作业账本（进程级单例，由宿主创建）。不传 = bash 没有 `background`、也没有 `job` 工具。
     * 收口通知由宿主挂 `RunRegistry` 的 notifier 后调 `notifyJobDone` 送回来（见 jobs.ts）。
     */
    jobs?: { registry: RunRegistry };
    /**
     * 跨 bot 发消息（`post_message` 工具）：宿主给的目标 bot 目录 + 投递入口。
     * 不传 = 没这个工具（CLI / 单测自己 new 的会话不该能往别人的会话发东西）。
     */
    postMessage?: import('./tool-host').BotsHost;
    /**
     * `vars.task` 的上层扩展（如委派的 parent / children）：**现取**（改了立刻进增量）。
     * 中立端口 —— 核心不认识委派词，只把返回对象摊进 `vars.task`。
     */
    taskExtensions?: (workId: string) => Record<string, unknown> | undefined;
    /** 步数上限（缺省 `DEFAULT_MAX_STEPS`；到顶按 `max-steps` 收尾） */
    maxSteps?: number;
    /**
     * 额外停止条件（装配方注入；原样透传给 `runAgent`）。核心不认识哪个工具会结束本轮：
     * 比如 step_next 的受理判据（工具名 + ok 形状）归 chat-tools，由装配根（apps/diy）接线。
     */
    stopWhen?: RunStopWhen;
    /** shell 超时（组合根传 DEFAULT_BASH_TIMEOUT_MS） */
    bashTimeoutMs: number;
    /** 所有工具的统一硬超时（组合根传 `--tool-timeout-ms` 的解析值 / 内核缺省）；不传 = 不装 */
    toolHardTimeoutMs?: number;

    /** 压缩事件（日志 / 监控） */
    onCompact?: (bot: Bot, event: CompactEvent) => void;
    /**
     * 包在最底层 fetch 外面的装饰器（缺省不装）—— dev 的故障注入用的唯一入口。
     *
     * 为什么这条链要从宿主一路透传到 `modelOf`：故障必须落在**真的 fetch** 上才对，
     * 而 diy 里唯一能既看见请求、又不碰业务代码的位置就是那里（详见 providers.ts 的同名参数）。
     */
    decorateFetch?: (next: typeof globalThis.fetch) => typeof globalThis.fetch;
    /** 原始请求体落盘（u49）：宿主注入，缺省不记 */
    onRawRequest?: RawRequestSink;
    now?: () => number;
    /** 「用户」在时间线上的身份（回答提问时以它投递）；缺省就是「我」 */
    human?: Author;
    /** 覆盖附件读法（缺省从 `home` 推 blobs；测试注入内存表） */
    readAttachment?: AttachmentReader;
    /** 覆盖「当前有没有可用视觉模型」的判据（缺省 `effectiveVisionModelKeyOf`；测试注入常量） */
    hasVision?: (modelKey: string) => boolean;
    /** 覆盖附件路径推导（缺省 stored → `<home>/blobs/<relPath>`，linked → 原路径） */
    attachmentPath?: AttachmentPathOf;
    /** 呈现策略（缺省 envelope-in-system）；切策略 = 换段（known reset: strategy-changed） */
    presentationStrategy?: () => PresentationStrategy | undefined;
    /** 上下文 / 缓存链路的混沌故障注入（只测试 / dev；生产传 NO_CONTEXT_FAULTS 或不传） */
    contextFaults?: ContextFaultDigest;
    /** 当前运行的 app 版本（请求账带 app_version；花费分析按版本收敛 bug 提示，2026-12-19 用户） */
    appVersion?: string;
    /**
     * 工作规范 + 工作流目录（`<home>/flow/`）的现读函数：上下文 `vars.batches` 带 flow 进度、
     * 工具 `batch` 靠它算阶段流转。不传 = 没有 flow 视图。
     */
    catalog?: () => FlowCatalog | undefined;
    /** 全局审批挡默认（`<home>/flow/settings.json` 现读）；不传 = auto */
    flowSettings?: () => FlowSettings;
}

/**
 * job 使用判据的提示词正文 —— 与知识库 `app/rule#job-when` **同源**（那边是判据，这里是它的落地）。
 *
 * 单独导出是为了让测试直接锁住它：原文「后台长活（构建 / 测试 / 装依赖）用 background」把
 * **测试**列进了该 job 的例子，于是 check / test / tsc 全被后台化 —— job runs 从每日 26
 * 涨到 138（2026-11-26 查）。**例子会过时，判据不会**：先给判据，例子只当注脚。
 */
/**
 * 后台作业取舍判据的**极短引用**（全文搬到内置技能 `diy-agent-jobs/SKILL.md`，Work #325 u1）。
 */
export const JOB_HINT_BODY = '后台作业取舍见内置技能 diy-agent-jobs（skill 工具按名读全文）。';
// 「起完别轮询 / 查状态 / 取输出 / 停用 job」不再重复：bash / job 的工具描述里已经有。

/**
 * A2UI（聊天直接吐 UI）的模型侧说明（2026-12-15 · #108 PoC）。
 *
 * 载体是回复正文里的围栏代码块（a2ui JSON / a2ui-express / mermaid）：entity-chat 的
 * Markdown 查注册表交给 @diy-agent/a2ui 渲染（不加工具、不改协议）。这里只列口径与速查入口，
 * 组件字段以知识库 chat/a2ui.md 为准。
 */
/**
 * A2UI 输出说明的**极短引用**（全文并入内置技能 `diy-agent-a2ui/SKILL.md`，Work #325 u1）。
 */
export const A2UI_HINT_BODY =
    '结构化 / 可交互的东西优先用 A2UI 围栏（`a2ui` / `a2ui-express`）呈现，流程图/结构图用 `mermaid` 围栏；' +
    '别再只写文字列表或甩外部链接。组件字段、A2UI 1.0 形状与避坑见内置技能 diy-agent-a2ui（skill 工具按名读全文）。';

/**
 * system `tools:` 段的内容（**只放工具描述里没有的东西**）。
 *
 * `read` / `write` / `edit` / `bash` / `journal` / `ask` / `job` / `run_code` / `read_image`
 * 的 description 已经在 wire 的 `tools` 字段里（u31 把触发句前置到那里）——这里只留：
 * `workItems` 提醒（A 档）、`a2ui` 输出协议、`jobs` 的取舍判据、没有视觉模型时的动态告知。
 * 2026-12-17 用户指：tools 描述两层重复——以前这里还摆了 files / journal / ask /
 * run_code / 有视觉模型时的 vision，全是工具描述的同义重复。
 */
export function chatToolsHint(input: {
    chatType: string;
    remindMode: RemindMode;
    jobsEnabled: boolean;
    visionAvailable: boolean;
    /** 缺省读 DIY_A2UI_MODE；测试可直接指定。 */
    a2uiMode?: A2uiMode;
}): Record<string, string> {
    const out: Record<string, string> = {};
    // 任务房间才有账本树。三处提醒的开关在 `workItems-remind.ts`（实验用 `DIY_WORKITEMS_REMIND`
    // 或 `<home>/workItems-remind.txt` 换档）：这里只放 A 档（常驻提示词）那一段。
    const workItemHint = input.chatType === 'task' ? promptReminder(input.remindMode).trim() : '';
    if (workItemHint !== '') out['workItems'] = workItemHint;
    if (input.jobsEnabled) out['jobs'] = JOB_HINT_BODY;
    if (!input.visionAvailable) {
        out['vision'] =
            '当前没有可用视觉模型：不要声称看过图片；用户发来附件时，如实说明无法读取，' +
            '让对方用文字描述或配置 visionModel。';
    }
    out['a2ui'] = (input.a2uiMode ?? a2uiModeFromEnv()) === 'off' ? A2UI_HINT_BODY.trim() : A2UI_COMPOSER_HINT.trim();
    return out;
}

/**
 * 一个**席位**的运行时（2026-12-12 从 `ChatActor` 改名）。
 *
 * ## 为什么叫 BotRuntime 而不是 ChatActor
 *
 * 一房一 bot（#879 / #880）之后，「房间」剩下的只是**地址**：`chat.list` 的 id 指向一个
 * task / project，真正在跑的是那一个 bot 的会话。这个类管的正是那份会话 ——
 * 投递与重投、条目与序号、暂停 / 恢复 / 停止、未结提问、轮次结算与花费。
 * 名字里再写 chat 会让人以为它管的是「多个 bot 的房间」，而那种东西今天不存在。
 *
 * **`chatId` 这个字段名暂时保留**：它现在是「这个 bot 服务的地址」，改名要动协议与库列
 * （见 u261 的盘点），和这次改名分开做。
 *
 * 为什么不每轮直接问 journal：`load()` 要重放整个会话（实测 27MB 的），而「这一轮是不是
 * 续跑」每轮都要判一次 —— 预读只发生在启动 / 恢复，`resumeUsage` 只查表（取走即删）。
 */
export class BotRuntime {
    private log!: TimelineLog;
    /**
     * 这个 bot 的会话上下文（2026-12-13，u269 批 2：一房一 bot 之后恒一条）。
     * `key` = 成员的 botId。
     */
    private session: { key: string; engine: TurnEngine } | undefined;
    /**
     * 「未闭合轮已花掉的量」按 **bot** 记（2026-12-12，u255）。
     *
     * 以前按 turnId 记，赌的是「续跑会用同一个 turnId」；#904「续跑开新轮」之后那个赌法不成立了
     * —— 崩溃的 `t-old` 花的钱挂在新轮 `turn-xxx` 的账上永远对不上，等于凭空消失（用户 2026-12-08
     * 报的「出错后没有花费」的翻版）。改成按 bot 记：谁先来取（`settleOpenTurn` 给老轮补结算，
     * 或新轮开跑时 `resumeUsage`）就归谁，取走即删，不会重复计。
     */
    private readonly resumeSpend = new Map<string, TurnUsageTotal>();
    /** `recover()` 正在跑（见 recover 的注释：并发进两次会把旧轮收口两遍、队列里塞两条同消息） */
    private recovering = false;
    /**
     * 每个成员最近一次压缩请求的 keepTurns（botId → 轮数）。
     *
     * 为什么留一份：上面板上的「保留最近 N 轮」随指令发给 bot，但工具参数是可选的 ——
     * bot 不填时宿主不能默默回落到全局常量（那会把用户选的 5 压成 2），应以**这次请求**的
     * 值为准。没有请求记录（比如直接调工具）才退回 `DEFAULT_BUDGET`。
     */
    private readonly compressKeep = new Map<string, number>();
    /** 展示顺序（跨 bot 稳定） */
    private order = 0;
    /** 回合号 */
    private turnSeq = 0;
    /**
     * 每个成员**自己的**当前回合。
     *
     * 为何按 bot 存而不是房间一份（2026-12-05 真机踩到）：原来是
     * `this.currentTurn !== null && this.busy() ? this.currentTurn : this.newTurn()`，
     * 而 `busy()` 是「**任一**会话在跑」。工作流房里第一个阶段的 bot 在跑时，
     * 发给下一个阶段 bot 的指令就复用了上一个 bot 的那个 Turn —— 两个 session
     * 拿到同一个 `turnId`，后一个的 pump 从没真正跑起来。
     *
     * 铁证（run fl-01a246bb）：dev 的 turn.start 在 23:03:10、review 的在 23:03:25，
     * 两次 `newTurn()` 应该得到 `turn-mxajl6xx` 与 `turn-mxajlia0`，
     * 而两条 delivery 的 `turn_id` **都是 `turn-mxajl6x7`** —— 只可能是复用了同一个对象。
     *
     * 一个 Turn = 一个成员的一轮。多个成员同时被同一条消息叫醒时，
     * 它们各开各的轮（各自的 `turnId`），只是消息条目 id 相同。
     */
    private readonly currentTurnOf = new Map<string, Turn>();
    private initialized = false;
    /** item.id → 展示顺序（同一 id 的流式更新不能换顺序） */
    private readonly orderOf = new Map<string, number>();
    /**
     * 工具条目 id → 它属于哪一轮。提问闸门用它给卡片盖 `turnId`（见 `AskGateDeps.turnOf`）。
     * 生命周期与 `orderOf` 相同（按 item id 累积）：只多了工具条目这一种，量级一样。
     */
    private readonly turnOfTool = new Map<string, string>();
    /** 已落库的 item id（流式更新会重复发同一条） */
    private readonly persisted = new Set<string>();
    /**
     * 事件驱动的落库 / 结论操作串行链（u11：store 是异步门面，而事件回调是同步的）。
     * 写在同一进程 inline 时本来同步；isolated 时靠这条链保序，`say` 等它落完再返回。
     */
    private eventChain: Promise<void> = Promise.resolve();
    private chainEvent(label: string, op: () => Promise<unknown> | unknown): void {
        this.eventChain = this.eventChain
            .then(async () => {
                await op();
            })
            .catch((error: unknown) => {
                chatLog.emit({
                    severityNumber: SeverityNumber.WARN,
                    body: `事件链出错：${label}`,
                    attributes: { chatId: this.id, op: label },
                    exception: error,
                });
            });
    }
    /** 提问闸门：模型需要用户做决定时把卡片推到界面上（不阻塞本轮） */
    private gate!: AskGate;
    /** 用户的身份（回答提问时那条消息的作者） */
    private readonly human: Author;
    /** bot 身份表缓存（deps.bots 可能异步）：在 init / refreshIdentities / update / say 等异步入口刷新 */
    private botsCache: Bot[] = [];
    private async refreshBots(): Promise<void> {
        this.botsCache = await this.deps.bots();
    }
    /**
     * 每个成员一份上下文会话：provider 值共享，但 cursor（模型已经看过哪棵树）各自推进。
     * 一个成员没被 @ 时只 ingest、不 step；等它下一次跑，增量会一次补齐。
     */
    private readonly contexts = new Map<string, ContextSession>();
    /** 会话还没建时收到的上下文变化来源（建会话后补发，免得丢了 causes） */
    private readonly pendingContextSignals: ChangeSignal[] = [];
    /** 每个 bot 上次真发的 tools 定义指纹（不可控前缀；变了触发自动压缩换段） */
    private readonly knownToolsHash = new Map<string, string>();
    /** 上次真发的逐工具摘要（工具名 → 定义指纹）：只用来把「哪个工具变了」说清楚（诊断；不参与判据） */
    private readonly knownToolsDigest = new Map<string, Record<string, string>>();
    /** 换段语义记录（known reset；跟 context_state 一起落盘，成本归因靠它区分 bug） */
    private readonly segmentResets = new Map<string, SegmentResetRecord[]>();
    /** 每会话上一条**真正发出去的**整请求摘要（u9；跟 context_state 一起落盘） */
    private readonly lastRequestDigest = new Map<string, PersistedRequestBodyDigest>();
    /** 每会话上次真发的**有效模型身份**（u32：有效模型键 + 推理强度；跟 context_state 一起落盘） */
    private readonly sentModelSigs = new Map<string, string>();
    /** 等下一次「引擎换段回调」时使用的语义（tools / help / strategy / chaos 分别标） */
    private readonly pendingResetKind = new Map<string, { kind: SegmentResetKind; detail?: string }>();
    /** 系统自己的身份：「你的提问被挤掉了」这类通知的作者（不能冒充用户） */
    private static readonly SYSTEM: Author = { id: 'system:ask', name: '系统', color: '#9ca3af', role: 'system' };
    private lastRunningKey = '';
    /**
     * 附件 ref → 字节（传给每个 session）。
     *
     * 没有 `home` 也没有注入 ⇒ `undefined`：session 会在正文后补一行「附图未送达」，
     * 而不是默默把图吃掉（测试 / 无 app 宿主就是这个状态）。
     */
    private readonly readAttachment: AttachmentReader | undefined;
    /**
     * `read_image` 看过的图拷进 blobs 的入口（与 reader 共用同一个 `<home>/blobs`）。
     * 没有 home ⇒ undefined（测试 / 无 app 宿主：图只给模型看，人不进图库）。
     */
    private readonly adoptImage: AdoptImage | undefined;
    /** 当前是否有可用视觉模型（决定是否注册 read_image / 附件描述怎么写） */
    private readonly hasVision: (modelKey: string) => boolean;
    /** ref → 本地绝对路径（用户附件描述给 read_image 用） */
    private readonly attachmentPath: AttachmentPathOf | undefined;
    /**
     * 工具输出外置（2026-11-28）：数据根 = `home`；没有 home（测试 / 无 app 宿主）⇒ 不外置，全留在条目里。
     *
     * 每个 actor 一份（不是每 session）：它只是路径拼装，无状态，但没必要重复构造。
     */
    private readonly output: ReturnType<typeof createOutputStore> | undefined;
    /** 可挂载上下文资源（u15）：namespace:key 注册表 + 当前挂载集；持久化在 `<home>/mounts/<房间>.json` */
    readonly mounts: MountLayer;
    /** 激活类通知批合并窗口（ms；0 = 不合并，立刻投） */
    private readonly notifyBatchMs: number;
    /** 待投递的通知批（botId → 窗口内攒着的条目 + 定时器） */
    private readonly noticeBatches = new Map<
        string,
        { entries: ActivationNotice[]; timer: ReturnType<typeof setTimeout> | undefined }
    >();

    private constructor(private readonly deps: BotRuntimeDeps) {
        this.notifyBatchMs = deps.notifyBatchMs ?? NOTIFY_BATCH_MS_DEFAULT;
        // 字段初始化早于参数属性赋值 ⇒ 只能放构造里（放字段上会读到 undefined 的 deps）
        this.output =
            deps.home === undefined
                ? undefined
                : createOutputStore({ dataRoot: deps.home, minChars: TOOL_RESULT_OFFLOAD_CHARS });
        this.readAttachment = deps.readAttachment ?? defaultAttachmentReader(deps.home);
        const blobs =
            deps.home === undefined
                ? undefined
                : createBlobStore({
                      maxBytes: DEFAULT_MAX_BYTES,
                      hashLimit: DEFAULT_HASH_LIMIT,
                      root: join(deps.home, 'blobs'),
                  });
        this.adoptImage =
            blobs === undefined
                ? undefined
                : async ({ bytes, name, mime, path }) => {
                      // 用户附件本来就在 `<home>/blobs` 里：read_image 不要复制第二份。
                      // 只有 agent 自己截的 /tmp 图才需要拷进图库给人看。
                      if (path.startsWith(join(deps.home!, 'blobs') + sep)) return undefined;
                      return blobs.putBytes({ bytes, name, mime, source: 'tool', kind: 'image' });
                  };
        this.hasVision =
            deps.hasVision ?? ((modelKey) => effectiveVisionModelKeyOf(effectiveModelKeyOf(modelKey)) !== undefined);
        this.attachmentPath = deps.attachmentPath ?? defaultAttachmentPath(deps.home);
        // 可挂载上下文资源（u15）：挂载集从磁盘恢复；变化时写回（home 不传 = 只活内存）
        this.mounts = createMountLayer({
            initial: loadMountedIds(deps.home, this.id),
            // 单条挂载值上限与 read 工具同一份预算（64KB / 2000 行，Work #325 u6）
            limits: { maxBytes: TOOL_OUTPUT_MAX_BYTES, maxLines: TOOL_OUTPUT_MAX_LINES },
            ...(deps.home === undefined ? {} : { onChange: (ids) => saveMountedIds(deps.home, this.id, ids) }),
        });
        // 技能命名空间（u16）：`/skill:<名>` 与 bot 工具挂的就是这里的 `skill:<名>` 条目
        if (deps.cwd !== undefined) {
            registerSkillNamespace(this.mounts, {
                cwd: deps.cwd,
                skillsRoot: deps.skillsRoot ?? join(homedir(), '.agents'),
                ...(deps.customDirs === undefined ? {} : { customDirs: deps.customDirs }),
            });
            // frontmatter `auto-mount: true` 的技能默认自动挂上（Work #325 u2/u3）
            this.mounts.autoMount();
        }
        this.human = deps.human ?? { id: 'human:我', name: '我', color: '#9ca3af', role: 'human' };
    }

    /**
     * 建一个房间运行期（u11）：async 初始化（从库里恢复日志 / 提问 / 会话 / 残轮）在 `init` 里跑完。
     *
     * 为什么不用 constructor：u11 起 store 是异步门面（inline / isolated），构造里的读库都要 await。
     */
    static async create(deps: BotRuntimeDeps): Promise<BotRuntime> {
        const runtime = new BotRuntime(deps);
        await runtime.init();
        return runtime;
    }

    private async init(): Promise<void> {
        // 序号起点在构造时一并预取：`ensureInit` 在同步路径（newTurn / nextOrder）里被调，不能等库
        const max = await this.deps.store.maxOrderTurnOf(this.id);
        this.order = Math.max(this.order, max.order);
        this.turnSeq = Math.max(this.turnSeq, max.turn);
        this.initialized = true;
        await this.refreshBots();
        // 公共日志从库里恢复（append-only，seq 接着走）
        this.log = new TimelineLog(await this.deps.store.chatEntries(this.id));
        this.gate = new AskGate({
            request: (request) => {
                // 先落库再广播：进程在广播后、用户回答前挂掉，重启还能把卡片捞回来
                // （不 await：同步推卡片；inline 当场落库，isolated 按 IPC 发出顺序排）
                void Promise.resolve(
                    this.deps.store.putAsk({
                        askId: request.askId,
                        entityId: this.id,
                        at: request.at,
                        request,
                        state: 'pending',
                    }),
                ).catch((error: unknown) =>
                    chatLog.emit({
                        severityNumber: SeverityNumber.WARN,
                        body: 'putAsk 失败',
                        attributes: { chatId: this.id },
                        exception: error,
                    }),
                );
                this.deps.emit({ kind: 'ask', request });
            },
            settle: (request, result, owner) => this.settleAsk(request, result, owner),
            turnOf: (toolCallId) => (toolCallId === undefined ? undefined : this.turnOfTool.get(`tool-${toolCallId}`)),
            now: () => this.deps.now?.() ?? Date.now(),
        });
        // 待答的提问从库里恢复（ask 不阻塞，内存状态扛不住重启）
        this.gate.restore(
            (await this.deps.store.asksOf(this.id)).map((record) => ({
                request: record.request,
                state: record.state,
                ...(record.answer === undefined ? {} : { answer: record.answer }),
                ...(record.reason === undefined ? {} : { reason: record.reason }),
                at: record.at,
                ...(record.settledAt === undefined ? {} : { settledAt: record.settledAt }),
            })),
        );
        // 这个 bot 的 session 一开始就建好：上下文、统计、恢复都不需要等第一条消息
        const own = this.bot();
        if (own !== undefined) await this.sessionOf(own);
        await this.reportOpenTurns();
    }

    /**
     * 上次没收尾的轮（进程崩溃 / 被杀）→ 补一条轮级事实，然后销标记。
     *
     * 为什么必须补：`turn.end` 在 session 的 finally 里发，进程死在那一步之前就什么都没落，
     * 磁盘上那一轮与「正常说完」完全同形。
     * 补成 `notice(kind: 'interrupted')` 是最省的那条路：走的是已有的轮级事实通道，
     * 直接以一条 notice 落盘，不需要新造事件类型。
     *
     * 没有开着的轮时**一次查询就走**（不读 items）—— 正常重启不该为此付 ensureInit 的钱。
     *
     * ⚠️ 只有「**不会续跑**的开轮」才算中断。diy 的恢复会按原 turn 号重放还挂在
     * `queued` / `delivering` 的投递（见 `recover()`），那一轮马上就会重新 `turn.start` ——
     * 对它报「没跑完」会落成一条与紧随其后的续跑内容自相矛盾的事实；更要紧的是续跑完成
     * **不产条目**，于是这条 notice 永远是那一轮的最后一条轮级事实，bot 被永久误标成中断。
     * 所以：还挂着待重放投递的轮，一句都不报、标记也不销。
     */
    private async reportOpenTurns(): Promise<void> {
        /*
         * **先查有没有残轮，再决定要不要读 journal**（2026-12-08 启动慢的主因之一）。
         *
         * 以前这两句是反的：`primeResumeSpend()` 在 `openTurns()` **之前**无条件跑，
         * 而它要对房间的**每一个成员** `journal.load()` —— 也就是把整个 `.jsonl` 重放一遍。
         * 实测（真库 CPU profile，cpu-2026-12-08T18-47-59）：`primeResumeSpend` 占
         * BotRuntime 构造的 **33.5%**，而这些钱在绝大多数房间上是**纯浪费**：
         * 没有残轮的房间，`resumeSpend` 一次都不会被读到（只有续跑才会问 `resumeUsage`）。
         *
         * 顺序换过来之后语义不变：有残轮时照样先预读再处理；没残轮时一次 SQL 就返回。
         */
        const opens = await this.deps.store.openTurns(this.id);
        if (opens.length === 0) return;
        // 有残轮了才付这笔钱：把「未闭合轮已花掉的量」接进内存表，供续跑时 `resumeUsage` 查
        // （不预读的话，续跑一轮要重读 27MB 的会话文件）。
        await this.primeResumeSpend();
        // botId → 他名下会被续跑的 turnId（turnId 是房间级的，@all 时必须按 bot 分开认）
        const replaying = new Map<string, Set<string>>();
        for (const delivery of await this.deps.store.pendingDeliveries(this.id)) {
            if (delivery.turnId === undefined) continue;
            const turns = replaying.get(delivery.botId) ?? new Set<string>();
            turns.add(delivery.turnId);
            replaying.set(delivery.botId, turns);
        }
        for (const open of opens) {
            const bot = this.botWithId(open.botId);
            // 成员已经不在这个房间里（被移出）：没有可归属的事实，直接销标记
            if (bot === undefined) {
                await this.deps.store.closeTurn(this.id, open.botId);
                continue;
            }
            if (replaying.get(open.botId)?.has(open.turnId) === true) {
                // 不报、不销标记：留给续跑的 turn.start / turn.end 自己收口。
                // 万一续跑没成（投递重放失败 → state 变 failed），它就不在 pending 里了，
                // 下次启动会走下面那条正经分支 —— 真中断不会漏报，只是晚一个启动周期。
                // 顺手把**上次启动已经报错落到磁盘**的那条撤掉（自愈旧误报）。
                await this.deps.store.deleteInterruptedFacts(this.id, open.turnId, open.botId);
                continue;
            }
            await this.settleOpenTurn(bot, open);
        }
    }

    /**
     * 把一条「开着的轮」按中断收口：落轮级事实 + 补结算 + 销标记。
     *
     * 两处用：启动时发现残轮（`reportOpenTurns`）与**续跑前收口旧轮**（`recover`）。
     *
     * 为什么续跑也要收口（2026-12-12 用户裁，##83）：续跑原先沿用原 turnId，断点前后
     * 隔了十三个小时的条目被并进同一条回复 —— 时间线把整轮画成一条、位置取首条 item，
     * 于是续跑后写下的话显示在断点处，用户看到的就是「消息没按时间顺序排」；页脚时间
     * 又读 `turns.started_at`（续跑收尾覆盖成新时刻），同一张卡上位置与时间互相打架。
     * 旧轮收口、续跑开新轮之后，每段自成一条，位置与时间同源。
     */
    private async settleOpenTurn(bot: Bot, open: ReturnType<CoreStore['openTurns']>[number]): Promise<void> {
        const order = this.nextOrder();
        const seq = (await this.deps.store.seqOf(this.id)) + 1;
        const notice: Item = {
            id: `n-${open.at.toString(36)}-${order}`,
            seq,
            order,
            turn: open.turn,
            turnId: open.turnId,
            // 用「发现时刻」而不是 open.at：时间线的位置按 order（出现时刻）排，
            // 这条排在末尾却标着昨晚的时间会让人以为消息被插错了地方 ——
            // 事实内容（哪一轮没跑完）由 turnId 与文案表达，不需要 at 来冒充
            at: Date.now(),
            status: 'done',
            type: 'notice',
            // 事件信封：平台自己的恢复动作；可见性 = 只有人（模型读不到自己上一轮断了，见
            // docs/demo/2026-11-30-event-envelope.html 里那条待定）。
            source: { kind: 'system', id: 'chat.recover', label: '启动恢复' },
            scope: 'ui',
            target: { how: 'explicit', recipients: [], reason: '给界面' },
            // 不带 author：轮级事实，UI 据此让它独立成条；
            // 归属记在 data.botId（turnId 是房间级的，@all 时认不出是谁）
            data: {
                text: `${bot.name} 的上一轮没跑完（进程中断），结论可能不完整`,
                // kind 仍是 'interrupted'（撤销路径 `deleteInterruptedFacts` 与部分索引都认它），
                // 但带 `reason: 'crashed'`：**进程中断算失败**，与「人按的停」分开判
                // （2026-11-30 用户：出错就该是出错的状态）。改 kind 会动索引与撤销 SQL，不值当。
                kind: 'interrupted',
                reason: 'crashed',
                botId: open.botId,
            },
        };
        this.deps.emit({ kind: 'item', item: await this.deps.store.appendItem(this.id, notice) });
        // 这一轮**已经花掉的量**给回一条结算行：journal 里每步一条 `usage`，恢复时求和
        // （`JournalSnapshot.openTurnUsage`）。不补的话，崩溃 / 中断的轮在花费统计里
        // 等于免费 —— 用户 2026-12-08 报的「出错后没有花费」就是这个形状。
        // 拿不到（还没有 usage 记录：死在第一个请求之前）⇒ 不写，绝不用 0 冒充。
        // 按 bot 取（见 `resumeSpend` 的注释）：老轮先到就先归老轮
        const spend = this.resumeSpend.get(bot.id);
        if (spend !== undefined) this.resumeSpend.delete(bot.id);
        if (spend !== undefined) {
            await this.deps.store.saveSettlement(this.id, {
                botId: open.botId,
                turnId: open.turnId,
                turn: open.turn,
                ...(open.at === undefined ? {} : { startedAt: open.at }),
                endedAt: Date.now(),
                usage: spend.usage,
                ...(spend.cost === undefined ? {} : { cost: spend.cost }),
                ...(spend.modelKey === undefined ? {} : { modelKey: spend.modelKey }),
                reason: {
                    type: 'interrupted',
                    note: 'crashed',
                    steps: spend.requests,
                },
            });
        }
        await this.deps.store.closeTurn(this.id, open.botId);
    }

    /**
     * 把「未闭合轮已花掉的量」从 journal 接进 `resumeSpend`（每个成员读一次日志）。
     *
     * 只跑在构造 / 恢复那一下：`journal.load()` 要重放整个会话文件（实测有 27MB 的），
     * 不能变成每轮一次的代价。
     */
    private async primeResumeSpend(): Promise<void> {
        this.resumeSpend.clear();
        const own = this.bot();
        if (own === undefined) return;
        const spend = (await this.deps.store.sessionJournal(own.id).load())?.openTurnUsage;
        if (spend !== undefined) this.resumeSpend.set(own.id, spend);
    }

    get id(): string {
        return this.deps.spec.id;
    }

    get spec(): Chat {
        return this.deps.spec;
    }

    // ── 成员 ───────────────────────────────────────────────────

    /**
     * **这个 bot 自己**（2026-12-13，u269）：一房一 bot 之后成员恒为一个，
     * 「房间有谁」这个问题只剩一个答案 —— 就是自己。
     */
    bot(): Bot | undefined {
        /* **不能拿 `this.id` 顶替**：`bots` 行按 bot id 存，取的是会话的 botId */
        const identity = this.botsCache.find((item) => item.id === this.deps.spec.botId);
        return identity === undefined ? undefined : this.inChat(identity);
    }

    /** 这个房间里那条会话的键（= 成员的 botId；没有成员时退回房 id） */
    private get botKey(): string {
        return this.deps.spec.botId;
    }

    /** 取自己那条会话；`botId` 不匹配 → undefined（单 bot 化后唯一入口） */
    private engineOf(botId: string): TurnEngine | undefined {
        return this.session?.key === botId ? this.session.engine : undefined;
    }

    /** 只有 `botId` 就是这间房自己的 bot 时才返回它（同一个对话只有这一个 bot，没有「成员表」） */
    private botWithId(botId: string): Bot | undefined {
        const bot = this.bot();
        return bot !== undefined && bot.id === botId ? bot : undefined;
    }

    /**
     * 一个成员此刻的快照 —— **「它在干什么」的唯一读端**（2026-12-12，u262）。
     *
     * 以前这个事实有五个出口（`busy` / `busyOf` / `runningBots` / `runningTurns` /
     * `queuedByBot`），调用方各挑一个，于是同一个问题在不同地方得出不同答案。
     * 现在五个都是它的薄投影：在跑 = `pumping`，有活 = `hasWork`，当前轮 = `turn`。
     * 排队数要查库，单独走 `snapshots()`（每个成员一条 SQL 太浪费）。
     */
    snapshotOf(botId: string): BotSnapshot {
        const engine = this.engineOf(botId);
        const turn = engine?.currentTurn;
        return {
            botId,
            running: engine?.pumping === true,
            hasWork: engine?.hasWork === true,
            ...(turn === undefined ? {} : { turn }),
        };
    }

    /** 自己的快照（含排队数，一次库查）—— 一房一 bot 之后没有「全体成员」这回事 */
    async snapshot(): Promise<BotSnapshot & { queued: number }> {
        const key = this.botKey;
        const queued = await this.queuedByBot();
        return { ...this.snapshotOf(key), queued: queued.get(key) ?? 0 };
    }

    /** 单元素包装，留给还没改的调用方（批 2 连同调用点一起删） */
    async snapshots(): Promise<Array<BotSnapshot & { queued: number }>> {
        return [await this.snapshot()];
    }

    busy(): boolean {
        return this.snapshotOf(this.botKey).running;
    }

    /**
     * 这个成员手上还有没有活（判「它的回合该复用还是新开」用这个，不是房间级的 `busy()`）。
     *
     * 为什么用 `hasWork` 而不是 `busy`：`busy` 只在 `pump()` 里置位，而 `say()` 里
     * 刚 `post()` 完那一刻 pump 还没起来 —— 拿 `busy` 判会在那个缝里多开一轮
     * （表现为「同一个人连说两句变成两个 turn」）。
     */
    private busyOf(botId: string): boolean {
        return this.snapshotOf(botId).hasWork;
    }

    // ── 时间线 ─────────────────────────────────────────────────

    async items(afterSeq: number): Promise<Item[]> {
        return this.deps.store.itemsOf(this.id, afterSeq);
    }

    /** 最后 n 条（时间线顺序）—— 展示层默认只要这一截，见 `Store.lastItemsOf` */
    async lastItems(n: number): Promise<Item[]> {
        return this.deps.store.lastItemsOf(this.id, n);
    }

    /** 条目总数（分页提示用） */
    async countItems(): Promise<number> {
        return this.deps.store.countItemsOf(this.id);
    }

    async deliveries(): Promise<Delivery[]> {
        return this.deps.store.listDeliveries(this.id);
    }

    /** 公共日志（只读，调试 / 重放用） */
    entries(): readonly TimelineEntry[] {
        return this.log.all();
    }

    // ── 写 ─────────────────────────────────────────────────────

    /**
     * 投一条消息：落库 → 进公共日志 → 按 @ 规则分发 → 等这一轮跑完。
     *
     * `quiet`：只留痕 —— 时间线上看得到、所有人的上下文里也有，但**不投给任何人**，
     * 于是不会叫醒任何成员跑一轮。用于系统通知（「你那问作废了」）：那是给人看的状态，
     * 不是需要回复的消息；走普通投递会把一个空闲成员叫起来，只为读一句「不用再等」。
     */
    async say(input: {
        text: string;
        author: Author;
        recipients?: string[];
        /** 谁发的：缺省 `human`（人的话，能并进当前轮就并）；系统消息传 `system` */
        kind?: MessageKind;
        /**
         * 事件信封的来源（谁发的 / 从哪个面发）—— 缺省由 author 推（`sourceOf`）。
         * `chat.send` 从 RPC 上下文派生好来源（含 via / bot 名字）时显式给（Wire #336 u1）。
         */
        source?: EventSource;
        quiet?: boolean;
        /** `quiet` 时条目上那行回执（缺省 `quiet：只留痕，不叫醒`）—— `/loop:` 命令用「已起循环」 */
        quietReason?: string;
        /**
         * 随消息带的附件（已落 blobs 的 ref）。
         *
         * 为什么允许 `text` 为空：贴一张图什么都不打是最常见的用法，逼人写一句话反而多余。
         * 但「两者都空」仍然是错误（@ 路由也靠 text，完全空的消息没有意义）。
         */
        attachments?: readonly AttachmentRef[];
        /**
         * 用户显式调用的技能引用（`/skill:<名>`，u16）：正文走挂载进 vars，
         * 消息上只留结构化字段（UI 画 chip）。
         */
        skills?: readonly ChatSkillRef[];
        /**
         * 正文里 `@<n>` 的结构化任务提及（u35）：存进 `item.data.mentions`（UI 画 chip），
         * 并进模型 user 信封的 `chat[].mentions`。
         */
        mentions?: readonly ChatMentionRef[];
        /**
         * 统一引用（u93）：`refTokensOf` 解析出的结构化引用（task/project/global/workitem/batch/skill/gh/path）——
         * 存进 `item.data.refs`，并进模型 user 信封的 `chat[].refs`。
         */
        refs?: readonly ChatRef[];
        /**
         * 这条是从别的房间转过来的（`post_message`）：记来源房间 + 来源条目。
         * 存成字段而不是正文前缀 —— 前缀会被模型当正文复述，界面也没法从文本里可靠拆出来做跳转。
         */
        origin?: EventOrigin;
        /**
         * 要不要等收件人把这一轮**跑完**再返回（缺省 true）。
         *
         * 跨房间发消息必须传 false：`post()` 的 Promise 是「那一轮结束」才 resolve 的，
         * 等它等于把「发一句话」的预算花在等对方干活上（实测十几分钟）。而且等到的只是
         * 「跑完了」这个信号，对方的结论并不在这里 —— 这种阻塞没有价值。
         */
        awaitRecipients?: boolean;
        /**
         * `awaitRecipients:false` 时投递失败的收口（缺省只记日志）。
         * `chat.send` 用它照旧广播 UI 的 error 事件（与 awaitRecipients 缺省路径的 catch 等价）。
         */
        onDeliveryError?: (error: unknown) => void;
        /**
         * 谁读得到（事件信封，2026-11-30）：缺省按消息类型推导（`sourceOf` 那边的兼容表）。
         * 工作流要显式给：给 bot 的指令是 `chat`（它自己读得到），系统状态是 `ui`（只给人看）。
         */
        scope?: EventScope;
        /**
         * 这条内容其实是一件**机器事件**（账本变更 / 日志 / 压缩完成…）：
         * 进了模型的上下文也不会混进 `chat`，而是落在 `notify:` 段（见 user-envelope.ts）。
         */
        notify?: NotifyItem;
        /**
         * 挂到已开好的回合（缺省按收件人算 / 新开一个）。
         * 用于 `/loop:<策略> <任务>`：人发的命令原文要与第 1 轮 notice 同属一个 turn。
         */
        turn?: Turn;
    }): Promise<Item> {
        const text = input.text.trim();
        const attachments = input.attachments ?? [];
        const skills = input.skills ?? [];
        const mentions = input.mentions ?? [];
        const refs = input.refs ?? [];
        if (text === '' && attachments.length === 0 && skills.length === 0) {
            throw new Error('text or attachments required');
        }

        await this.refreshBots();
        const own = this.bot();
        if (own === undefined) throw new Error('chat has no bot');
        // 列表形态留给下面「收件人循环」的既有形状（一个对话只有这一个 bot）
        const participants = [own];

        // 先把这个 bot 的 session 建好（新建的会回放日志），再追加这条公共条目，
        // 否则它会把同一条消息收两遍（日志 + steering）
        await this.sessionOf(own);

        // 谁被这条叫醒，先算出来：`route()` 只读正文里的 @ 与成员表（无副作用），
        // 而条目上的 `target.recipients` 必须落**那一刻的解析结果** —— 成员会变，事后重算等于改历史。
        const recipients = input.quiet === true ? [] : this.route(text, participants, input.recipients);
        /*
         * 每个收件人的这一轮 —— **在这里一次算好，后面只读**（2026-12-05 修）。
         *
         * 为什么必须一次算好：`turnFor` 有副作用（没在跑就新开一个轮）。原来这里算一次
         * 给条目、下面投递循环再算一次给 post，同一个 bot 就拿到两个不同的 turn
         * （测试 `运行中再发消息：沿用当前 turn` 抓到的就是这个）。
         *
         * 语义：一条消息是「房间的一件事」（`item.turnId` 记第一个收件人的轮），
         * 但**每个成员的这一轮是独立的** —— 各有各的 turnId。以前只有一个房间级 turn，
         * 于是工作流第一阶段 bot 在跑时，发给第二阶段的指令挂到了第一阶段的轮上，
         * 后者的 pump 永远跑不起来（run fl-01a246bb 卡 24 分钟零请求）。
         */
        const turnOfRecipient = new Map<string, Turn>();
        for (const bot of recipients) turnOfRecipient.set(bot.id, this.turnFor(bot.id));
        // 没人被叫醒时条目也得有个归属：给第一个成员开一个（不投递给任何人）；调用方给了 turn 就用它
        const turn = input.turn ?? turnOfRecipient.get(recipients[0]?.id ?? '') ?? this.newTurn(participants[0]!.id);
        const now = this.deps.now?.() ?? Date.now();
        const seq = (await this.deps.store.seqOf(this.id)) + 1;
        const item: Item = {
            id: `u-${now.toString(36)}-${this.order + 1}`,
            seq,
            order: this.nextOrder(),
            turn: turn.turn,
            turnId: turn.turnId,
            at: now,
            status: 'done',
            author: input.author,
            type: 'chat',
            // 事件信封：谁发的 / 谁读得到 / 叫醒谁（三件各管各的，不再由 type 推）
            source: input.source ?? sourceOf(input.author),
            scope: input.scope ?? 'public',
            target: {
                how: 'mention',
                text,
                recipients: recipients.map((bot) => bot.id),
                ...(input.quiet === true ? { reason: input.quietReason ?? 'quiet：只留痕，不叫醒' } : {}),
            },
            data: {
                text,
                ...(attachments.length === 0 ? {} : { attachments }),
                ...(skills.length === 0 ? {} : { skills }),
                ...(mentions.length === 0 ? {} : { mentions }),
                ...(refs.length === 0 ? {} : { refs }),
            },
            ...(input.origin === undefined ? {} : { origin: input.origin }),
            // 机器事件跟着 item 走（2026-12-09）：读端将来要能从 items 重建 room_entries，
            // 而 `notify` 原先只落在条目上 —— 缺了它，账本/日志这类事件会被当成「人说的话」
            // 进 `chat:` 段，模型会把「账本新增了一条WorkItem」读成「用户叫我加一条WorkItem」。
            ...(input.notify === undefined ? {} : { notify: input.notify }),
        };
        const saved = await this.deps.store.appendItem(this.id, item);
        this.deps.emit({ kind: 'item', item: saved });

        const entry = this.appendEntry(
            {
                kind: 'say',
                author: input.author,
                text,
                // 附件跟着条目走：别的 bot 读不到发送者的 blobs，只能靠 ref
                ...(attachments.length === 0 ? {} : { attachments }),
                // 技能引用跟着条目走（u16）：正文在挂载层（vars.mounts），这里只留 name/desc
                ...(skills.length === 0 ? {} : { skills }),
                // 任务提及跟着条目走（u35）：模型信封 + UI 芯片都靠它
                ...(mentions.length === 0 ? {} : { mentions }),
                // 统一引用跟着条目走（u93）：模型信封 chat[].refs + UI chip 都靠它
                ...(refs.length === 0 ? {} : { refs }),
                // 投递 / 公共条目对得上的唯一钥匙：崩溃恢复要靠它问 session「你读过这句没有」
                messageId: saved.id,
                turn: turn.turn,
                turnId: turn.turnId,
                // 机器事件：回放 / ingest 时同样只产 notify 段，不变成一条“人话”（a4）
                ...(input.notify === undefined ? {} : { notify: input.notify }),
                // 跨房间来源：落在条目上，非收件人 ingest / 重启重投也读得到（a3）
                ...(input.origin === undefined ? {} : { origin: input.origin }),
            },
            // 条目与 item 用**同一个时刻**（派生要能逐条对上，见 appendEntry 的说明）
            now,
        );

        // 投递读**条目上落库的名单**（`target.recipients`），不再重算一遍：
        // 解析只发生在产生那一刻（route），之后投递 / 崩溃重投 / 界面显示「谁收到」
        // 都读同一个字段 —— 一处真相，不会被后来的成员变动改掉。
        // 空名单 ＝ 所有人都走 ingest（下面那条循环），谁也不被 post 叫醒。
        const recipientIds = new Set(saved.target?.recipients ?? []);
        for (const bot of participants) {
            if (!recipientIds.has(bot.id)) (await this.sessionOf(bot)).ingest(entry);
        }

        // 投递用上面**已经算好**的那份 turn（一个收件人一个轮），不在这里再算一次 ——
        // `turnFor` 有副作用，重算会多开一个轮（见上面 turnOfRecipient 的说明）。
        for (const bot of participants) {
            if (!recipientIds.has(bot.id)) continue;
            const own = turnOfRecipient.get(bot.id) ?? turn;
            // 入队信息一起落库：崩溃后靠它重新投递
            const delivery = await this.deps.store.setDelivery({
                chatId: this.id,
                messageId: saved.id,
                botId: bot.id,
                state: 'pending',
                // 正文跟着投递走：恢复时直接用它，不必回 items 里找（2026-11-28）
                text,
                // db 列名还是 `mode`，值已从 next-step/next-turn 改成 human/system
                mode: input.kind ?? 'human',
                turn: own.turn,
                turnId: own.turnId,
            });
            this.deps.emit({ kind: 'delivery', delivery });
        }

        // 变量增量不在这里算：它属于**模型步**（session 的 prepareStep 每步取一次），
        // 这样 say / 恢复重投 / agent 间结论走的是同一条路，不会有「时机不同就漏一把」。
        const posts = Promise.all(
            participants
                .filter((bot) => recipientIds.has(bot.id))
                .map(async (bot) => {
                    // 盖章：这一轮是这个成员被**这条消息**叫醒的（workitem_upsert 靠它记来源）
                    this.turnSources.set(bot.id, saved.id);
                    try {
                        await (
                            await this.sessionOf(bot)
                        ).post({
                            messageId: saved.id,
                            text,
                            /*
                             * 发言人 / 机器事件 / 来源房间**不再在这里重传**：`entry` 带着它们，
                             * `post` 以条目为准。多传一份就是又一个会与条目漂移的真相。
                             */
                            kind: input.kind ?? 'human',
                            // 这个成员自己的轮（见上面 turnOfRecipient 的说明）
                            turn: turnOfRecipient.get(bot.id) ?? turn,
                            entry,
                        });
                    } finally {
                        // 收尾就撤：来源只对「这一轮」有效，留着会让下一轮的条目认错爹
                        if (this.turnSources.get(bot.id) === saved.id) this.turnSources.delete(bot.id);
                    }
                }),
        );
        if (input.awaitRecipients === false) {
            // 不等：投递已经发出，收件人照常在它自己的房间里跑。失败也不能吞（会变成
            // unhandled rejection），但也不能把失败当成「消息没送到」——条目已经落库了。
            void posts.catch((error: unknown) => {
                chatLog.emit({
                    severityNumber: SeverityNumber.WARN,
                    body: 'say 不等收件人时投递出错（条目已落库）',
                    attributes: { chatId: this.id },
                    exception: error,
                });
                input.onDeliveryError?.(error);
            });
            return saved;
        }
        await posts;
        // 本轮收尾的落库 / 结论（turn.end 驱动）也在链上：等它落完再返回，调用方看到的就是完整结果
        await this.eventChain;
        return saved;
    }

    /**
     * 记一件**已经发生的事**（账本变了 / 写了日志 / 起了 worktree）。
     *
     * 用户 2026-12-06 定的口径：事件类上下文变化要**以消息形式投到房间**，
     * 而不是只在请求前静默 diff 一段 user 增量插进去 —— 理由是「要能明确知道 chat 的变化」。
     * 环境类（AGENTS.md / 技能 / 知识库）仍旧走注入，不进这里。
     *
     * 与 `say` 的区别只有两件，都很关键：
     *   · `quiet: true` —— 进所有人的上下文（ingest），但**不叫醒任何人**。
     *     事件通常发生在某个 bot 自己那一轮里（它调 `workitem_upsert` / `journal` 写下的），
     *     要是走普通投递，等于它自己把自己叫醒再来一轮，直接把这一轮搅乱。
     *   · `kind: 'system'` —— 界面按系统消息卡片显示，人一眼看出「这是环境变化，不是谁在说话」。
     *
     * 为什么不做去重 / 合并：事件本身是被工具显式写下的，一次写一件事；
     * 真要压缩噪音，应该在**产生端**收敛（比如不把细碎抖动写成事件），这里只忠实转发。
     */
    async sayEvent(input: { text: string; author?: Author; kind?: string }): Promise<void> {
        await this.say({
            text: input.text,
            author: input.author ?? { id: 'system', name: '系统', color: '#a1a1aa', role: 'system' },
            kind: 'system',
            scope: 'public',
            quiet: true,
            /*
             * 交给模型的形态是 **notify**（a4）：它是环境变化，不是谁在跟它说话。
             * 以前它作为一条 user 人话进上下文，模型分不清「账本新增了一条WorkItem」和
             * 「用户叫我加一条WorkItem」—— 后者是要开工的活，前者只是背景。
             */
            notify: { kind: input.kind ?? 'event', text: input.text },
        });
    }

    /**
     * 记一条**上下文变化来源**（UI 操作 / 外部事件）：下一步 updates 里对应单元带 `causes`。
     *
     * 会话还没建（房间没跑过轮）→ 先存着，建会话后补发（否则那一条 cause 就丢了）。
     */
    signalContext(input: { path: string; cause?: string; wake?: boolean }): void {
        const signal: ChangeSignal = {
            path: input.path,
            ...(input.cause === undefined ? {} : { cause: input.cause }),
            ...(input.wake === undefined ? {} : { wake: input.wake }),
        };
        const bot = this.bot();
        const ctx = bot === undefined ? undefined : this.contexts.get(bot.id);
        if (ctx === undefined) {
            this.pendingContextSignals.push(signal);
            return;
        }
        ctx.signal(signal);
    }

    /**
     * 崩溃恢复：把还没送达的投递重新投一遍。
     * `delivering` 视为未送到（进程中途挂了，模型回复也没落盘）。
     *
     * **返回 Promise 且内部串行**（2026-11-25）：以前是 `void post()` 一口气全排出去，
     * 于是启动时十几个房间同时向网关发请求 —— 一屏 429，再加上各自的压缩，UI 一打开
     * 就是灾难（## turn 180 的实测）。现在一个投递跑到收尾（post 的 Promise 在轮结束时
     * resolve）再放下一个；卡住的轮有 StallWatchdog 兜住，不会把后面永久堵死。
     *
     * 单个投递失败不中断其余：失败已经在 session 里落成事实，这里只记一行。
     */
    async recover(): Promise<void> {
        /*
         * **同一个房间同时只跑一遍**（2026-12-12，##83）。
         *
         * `recover()` 的 Promise 要到**整轮跑完**才 resolve（它 await post），跨度以分钟计；
         * 而启动时的自动恢复（`recoverAll`）和人在界面上点「恢复房间」会同时进同一个房间。
         * 两份 recover 读到同一批 `pendingDeliveries`，各自给旧轮收口、各自开新轮、
         * 各自投同一条消息 —— 旧轮的中断事实落两遍，队列里还会出现两条同 messageId、
         * turnId 不同的项，先到的那条带着**已经被收口的旧轮**再跑一遍。
         */
        if (this.recovering) return;
        this.recovering = true;
        try {
            await this.recoverOnce();
        } finally {
            this.recovering = false;
        }
    }

    private async recoverOnce(): Promise<void> {
        // 续跑要用的「崩溃前已花」随重启那一刻的 journal 重算一次：构造早于崩溃写入时
        // （同一个进程里多次 recover / 测试直接造现场）光靠构造时的快照会拿到空值。
        await this.primeResumeSpend();
        /*
         * 房间自己的生命周期（2026-12-03）：paused / stopped 的房间**不续跑**。
         *
         * 这条判据属于 chat 自己，不属于任何房间类型 —— 「暂停了就别再动」是容器的属性，
         * 谁把房间设成 paused 是它的事（工作流只是调用 `setChatStatus` 的其中一个消费者）。
         * 不收口的话：重启时会把没投完的消息重投一遍，于是「已暂停」的工作流又跑起一轮，
         * 严重的还会把下一步的指令当真执行（用户 2026-12-03 报的就是这个担忧）。
         */
        const lifecycle = await this.deps.store.chatStatusOf(this.id);
        if (lifecycle !== 'active') {
            for (const delivery of await this.deps.store.pendingDeliveries(this.id)) {
                await this.deps.store.setDelivery({
                    chatId: this.id,
                    messageId: delivery.messageId,
                    botId: delivery.botId,
                    state: 'cancelled',
                });
            }
            chatLog.emit({
                severityNumber: SeverityNumber.WARN,
                body: '启动时不续跑未投递消息（房间非 active）',
                attributes: { chatId: this.id, lifecycle },
            });
            return;
        }
        /**
         * 这一轮恢复里「该成员续跑用的新轮」—— 每个成员只开一轮。
         *
         * 为什么不是一条投递一个轮：同一批 pending 本来就是「同一轮还没投完」，
         * 一条一条开会让同一个回答被切成好几个轮次（页脚、步数、花费全碎）。
         */
        const resumed = new Map<string, Turn>();
        for (const delivery of await this.deps.store.pendingDeliveries(this.id)) {
            /*
             * 逐条看「要投给谁、它停没停」，而不只看房间（按目标 bot 甄别，u57）。
             * 2026-12-16（#11）：状态在 bots 行上、按 `domain_id` 查 —— 房内那个 bot 就是本房
             * （一房一 bot），所以传本房 id；`delivery.botId` 是脱钩后的 bot id，不能拿去比 domain_id。
             */
            const targetState = await this.deps.store.chatStatusOf(this.id);
            if (targetState !== 'active') {
                await this.deps.store.setDelivery({
                    chatId: this.id,
                    messageId: delivery.messageId,
                    botId: delivery.botId,
                    state: 'cancelled',
                });
                continue;
            }
            const bot = this.botWithId(delivery.botId);
            if (bot === undefined) {
                // 成员被删了：这条投递**没人可投**。以前这里是 `continue` —— 既不投也不标，
                // 于是它永远停在 pending，房间的「排队 N」永不消失（2026-11-28 核出）。
                await this.deps.store.setDelivery({
                    chatId: this.id,
                    messageId: delivery.messageId,
                    botId: delivery.botId,
                    state: 'cancelled',
                });
                continue;
            }
            // H4（main 2026-11-29）：崩在「journal.commit 写完」与「delivery 标 delivered」之间时，
            // 投递仍是 pending。checkpoint 里的 closedTurnId 说明这一轮已经跑完 —— 直接收口，
            // 绝不再拿同一句重跑一遍（否则时间线会出现第二个回答）。
            if (delivery.turnId !== undefined) {
                const closed = (await this.deps.store.sessionJournal(bot.id).load())?.closedTurnId;
                if (closed === delivery.turnId) {
                    // 轮已经收尾：只把投递收口 + 销掉「开了没收尾」标记。
                    // turn_settlements 可能没来得及写，但至少别留下一个永远「未收尾」的轮。
                    // 状态用 `delivered`（旧模型这里是 `done + note='turn-closed'`，
                    // 2026-11-28 起状态自己说结局，没有 note 这一维了）。
                    await this.deps.store.setDelivery({
                        chatId: this.id,
                        messageId: delivery.messageId,
                        botId: delivery.botId,
                        state: 'delivered',
                    });
                    await this.deps.store.closeTurn(this.id, delivery.botId);
                    continue;
                }
            }
            // 优先用投递自带的正文；只有迁移前写下的老行（text 为 NULL）才回落一次，
            // 拿到后写回，下次就不必再查。
            let text = delivery.text;
            if (text === undefined) {
                text = await this.deps.store.textOf(this.id, delivery.messageId);
                if (text !== undefined) {
                    await this.deps.store.setDelivery({
                        chatId: this.id,
                        messageId: delivery.messageId,
                        botId: delivery.botId,
                        state: delivery.state,
                        text,
                        ...(delivery.mode === undefined ? {} : { mode: delivery.mode }),
                        ...(delivery.turn === undefined ? {} : { turn: delivery.turn }),
                        ...(delivery.turnId === undefined ? {} : { turnId: delivery.turnId }),
                    });
                }
            }
            if (text === undefined) {
                // 正文真的没了（被剪 / 被删）→ 无从投递，标「发送失败」而不是「done + note」
                await this.deps.store.setDelivery({
                    chatId: this.id,
                    messageId: delivery.messageId,
                    botId: delivery.botId,
                    state: 'failed',
                });
                continue;
            }
            /*
             * 续跑**开新轮**（2026-12-12 用户裁 ##83）：不再沿用投递上记的旧 turnId。
             *
             * 为什么：旧轮可能已经隔了十几个小时（崩溃 / 卡死），断点前后的条目并进同一条
             * 回复后，时间线把整轮画成一条、位置取首条 item —— 续跑后写下的话显示在断点处，
             * 用户看到的就是「消息没按时间顺序排」；页脚时间又读 `turns.started_at`（续跑收尾
             * 会把旧行覆盖成新时刻），同一张卡上位置与时间互相打架。
             * 旧轮先按中断收口（`settleOpenTurn`），续跑这段自成一条。
             */
            let turn: Turn | undefined;
            if (delivery.turn !== undefined) {
                const open = (await this.deps.store.openTurns(this.id)).find(
                    (candidate) => candidate.botId === delivery.botId && candidate.turnId === delivery.turnId,
                );
                if (open !== undefined) {
                    // `working` = 已经开跑过（claim 后落的库），它有真产出要收口；
                    // `pending` = 还在排队就崩了，那一轮从没开始，只销标记、不编造一条「没跑完」。
                    if (delivery.state === 'working') await this.settleOpenTurn(bot, open);
                    else await this.deps.store.closeTurn(this.id, delivery.botId);
                }
                const fresh = resumed.get(bot.id) ?? this.newTurn(bot.id);
                resumed.set(bot.id, fresh);
                turn = fresh;
                // 投递自己也换成新轮：不换的话下次崩溃恢复又拿旧 turnId 去判「续跑」（无限续）。
                await this.deps.store.setDelivery({
                    chatId: this.id,
                    messageId: delivery.messageId,
                    botId: delivery.botId,
                    state: delivery.state,
                    turn: fresh.turn,
                    turnId: fresh.turnId,
                });
            }
            // 这条投递对应的公共条目（只有 say 带 messageId）。拿到它才能问 session
            // 「你上下文里到底有没有它」—— 不传的话 session 无处可查，只像个眼瞎的盲标。
            const entry = this.log.all().find((item) => item.kind === 'say' && item.messageId === delivery.messageId);
            // step_next / loop 排的下一轮不是 say：它们的条目是 `type:'notice'`（`data.kind` =
            // `step-next` / `loop`），不在公共日志里（`chatEntries` 只认 `type:'chat'`）。
            // 重投时按 notice 原文还原 `notify` 形状，否则模型会把 instruction 当成一条普通 chat 人话。
            let notify = entry === undefined ? await this.stepNextNotifyOf(delivery.messageId) : undefined;
            await this.postOrWarn(bot, delivery, text, entry, turn, notify);
        }
    }

    /**
     * 续跑一条投递，失败只留一行线索（不拖住后面）。
     *
     * 为什么不在 `recover` 里内联 try/catch：那段已经有 5 个可空参数，再套一层就别想读了。
     * post 自己会把失败落成事实（delivery `state: failed` + notice）—— 这里只是不把
     * 「一条坏消息」升缆成「整台实例后面的房间都不续跑」。
     */
    private async postOrWarn(
        bot: Bot,
        delivery: ReturnType<CoreStore['pendingDeliveries']>[number],
        text: string,
        entry: TimelineEntry | undefined,
        turn: Turn | undefined,
        notify?: NotifyItem,
    ): Promise<void> {
        try {
            this.turnSources.set(bot.id, delivery.messageId);
            await (
                await this.sessionOf(bot)
            ).post({
                messageId: delivery.messageId,
                text,
                // 发言人 / 来源 / 事件类型全部从公共条目上取（投递行只存正文）：
                // 重启后重投也一样带得出「谁说的、从哪个房间来」（a3）
                // db 列名还是 `mode`，值已从 next-step/next-turn 改成 human/system
                kind: delivery.mode ?? 'human',
                // 不写 alreadyInContext：由 session 按序号自己判断（回放带了就带上它，
                // 水位跳过了就当普通消息补上）。原先无条件写 true 就是把消息凭空抹掉的那一刀。
                ...(entry === undefined ? {} : { entry }),
                ...(notify === undefined ? {} : { notify }),
                ...(turn === undefined ? {} : { turn }),
            });
        } catch (error) {
            chatLog.emit({
                severityNumber: SeverityNumber.WARN,
                body: '续跑投递失败',
                attributes: { chatId: this.id, botId: bot.id, messageId: delivery.messageId },
                exception: error,
            });
        } finally {
            if (this.turnSources.get(bot.id) === delivery.messageId) this.turnSources.delete(bot.id);
        }
    }

    /**
     * **暂停**这一摊（2026-12-10，u239 / u57）：停掉在跑的那一轮 + 记下 `paused`。
     *
     * 为什么不只是 cancel：`cancel` 只是「这一轮别说了」，进程重启后 `recover()` 照样
     * 会把没投完的消息重投一遍 —— 用户按了暂停，机器一重启就自己跑起来，正是 2026-12-03
     * 报过的担忧。所以状态要**落库**（`bots.state`），由 `recover()` 按它甄别。
     *
     * 落在 bot 上而不是 chat 上：领域就是 bot，这一摊停没停是它自己的事。
     */
    async pause(): Promise<void> {
        this.cancel();
        await this.deps.store.setChatStatus(this.id, 'paused');
    }

    /** 继续：状态回 active（停下的那一轮不会自己重来，排队中的投递在下次被叫起时照常走） */
    async resume(): Promise<void> {
        await this.deps.store.setChatStatus(this.id, 'active');
    }

    /**
     * **停止**：取消在跑的那一轮并把状态记成 `stopped`（重启也不再自动续跑，与 `paused` 同效，
     * 语义差别只在于「人打算不再要它了」—— 恢复要显式 `resume`）。
     */
    async halt(): Promise<void> {
        this.cancel();
        await this.deps.store.setChatStatus(this.id, 'stopped');
    }

    /**
     * 停止：不给 botId 就停整个房间；给了只停那个成员。
     * 开会时"谁在说"是分开的，停一个人不该把别人也停掉。
     */
    cancel(options: { botId?: string } = {}): void {
        // 注意：不动待回答的提问。ask 不阻塞，点「停止」时那一轮早就跑完了，
        // 卡片还得留在界面上等用户作答（回答会另开一轮）。
        if (options.botId === undefined) {
            this.session?.engine.cancel();
            return;
        }
        this.engineOf(options.botId)?.cancel();
    }

    /**
     * 容器即将被删除：先停掉还在跑的会话和挂着的提问。
     * 不先停就删行的话，跑到一半的 race 收尾时还会往已删的容器里写条目。
     */
    stop(): void {
        if (this.busy()) this.cancel();
        // 容器要没了：挂在界面上的提问一并清掉，否则回答还会往已删的容器里投递
        this.gate.cancelAll('容器已关闭');
    }

    /**
     * 谁在跑（按成员顺序）：直接问 TurnEngine 的 `busy`，**不再自己存一份**。
     *
     * 以前这里有个 `speaking: Set<string>`，由 `busy` 事件维护 —— 那是 session.running 的
     * 副本。两份真源一旦错拍（事件发了但回调没跑完、或刷新时机不同），界面就会
     * 「在跑却写排队中」（2026-11-26 报过）。现在只有 session 自己说那句话。
     */
    async runningBots(): Promise<string[]> {
        return (await this.snapshot()).running ? [this.botKey] : [];
    }

    /**
     * 此刻每个在跑成员「在干什么」的**最新事实**（不是事件）。
     *
     * 为什么需要：`progress` 事件只在事实变化时发，新订阅的房间流 / 刚打开的页面拿不到
     * 「当前值」，只能退化成「本轮跑了多久」这种猜测（2026-12-13 实测：13 分钟的活轮次
     * 一进页面就报「疑似卡住」）。订阅那一刻用它补一帧。
     */
    progressFacts(): Array<{ botId: string; turnId: string; fact: ProgressFact; stage: ProgressStage }> {
        const progress = this.session?.engine.currentProgress();
        const key = this.session?.key;
        return progress === undefined || key === undefined ? [] : [{ botId: key, ...progress }];
    }

    /**
     * 「还没被开始处理」的投递，按成员计数（UI 的「N 条消息等着」）。
     *
     * 以前这里要数 `queued + delivering` 再**减一**（「在跑那位手上那条不算」）——
     * 那个减法依赖「一次只取一条」的假设，而 `pump()` 其实一次取空队列，于是连发
     * 3 条时界面报「2 条排队」（那 2 条正在跑）。状态收到三个之后这条启发式不需要了：
     * `pending` 就是「还没轮到」，`working` 就是「正在处理」，一一对应。
     */
    async queuedByBot(): Promise<Map<string, number>> {
        const counts = new Map<string, number>();
        for (const delivery of await this.deps.store.pendingDeliveries(this.id)) {
            if (delivery.state !== 'pending') continue;
            counts.set(delivery.botId, (counts.get(delivery.botId) ?? 0) + 1);
        }
        return counts;
    }

    /**
     * 在跑的那几轮的开始时刻（快照用）。
     *
     * 直接读 session 的 `currentTurn` —— 不再拿 `turnStarts` 那份副本去筛。
     */
    async runningTurns(): Promise<Array<{ botId: string; turnId: string; startedAt: number }>> {
        const turn = (await this.snapshot()).turn;
        return turn === undefined ? [] : [{ botId: this.botKey, ...turn }];
    }

    /**
     * 这个房间所有轮的结算事实（落盘那份，快照下发）。
     *
     * 与 `runningTurns` 分工：那个回答「现在谁在跑、什么时候开始的」，
     * 这个回答「跑过的每一轮花了多久 / 多少 token / 几步」—— 刷新后结算行靠它。
     */
    async turnSettlements(): Promise<Awaited<ReturnType<CoreStore['turnSettlements']>>> {
        return this.deps.store.turnSettlements(this.id);
    }

    /** 用户的回答（整批一次提交）；返回结局（命中 / 已失效 / 答不全） */
    answerAsk(askId: string, answer: AskAnswer): AnswerOutcome {
        return this.gate.answer(askId, answer);
    }

    /**
     * 用户撤回某一问（不想答了）：卡片收尾成「已失效」，待回答计数减一。
     *
     * 不碰正在跑的运行 —— 那件事是 `cancel()`，与这张卡无关（ask 不阻塞，
     * 点「停止」时那一轮早就跑完了）。也不叫醒任何人：只给提问的成员留一句系统说明，
     * 它下次真正被叫起来时才读到（见 `notifyAskDropped`）。
     */
    cancelAsk(askId: string, reason: string): boolean {
        return this.gate.cancel(askId, reason);
    }

    /** 还有几个提问在等回答 */
    pendingAsks(): number {
        return this.gate.pendingCount();
    }

    /** 挂起的提问（刷新 / 重连时恢复卡片） */
    pendingAskRequests(): ReturnType<AskGate['list']> {
        return this.gate.list();
    }

    /** 已有结局的提问（最近的若干条）：刷新后卡片仍在，并带着已选状态 */
    answeredAskRequests(): ReturnType<AskGate['answeredList']> {
        return this.gate.answeredList();
    }

    /**
     * 外部触发一条提问（系统监督 / work_steps escalate 等）：走同一个 AskGate（落库 + 广播）。
     * owner = 提问的成员 id（回答时按它投递；缺省 = 没人接，仅卡片展示）。
     */
    requestAsk(input: AskInput, owner?: string): AskRequest | undefined {
        return this.gate.request(input, owner);
    }

    /**
     * 提问解决：卡片收尾 + 留痕 + （关键）把回答变成一条用户消息投给提问的人。
     *
     * 为什么必须是消息：ask 不阻塞，模型的 run 早已结束，没有 tool call 能填回答案了。
     * 他会说话 ⇒ 走 steering 在下一个 step 边界注入；已经说完 ⇒ 这条消息开新的一轮。
     */
    private settleAsk(request: AskRequest, result: AskResult, owner?: string): void {
        // 先落库（待答 → 已答/已撤）：重启后卡片仍能带着「已选」或「已失效」回来。
        // 不 await：这是同步出口（AskGate.answer / cancel 同步返回），inline 下调用当场落盘，
        // isolated 下 IPC 请求按发出顺序排。
        void Promise.resolve(
            this.deps.store.putAsk({
                askId: request.askId,
                entityId: this.id,
                at: request.at,
                request,
                state: result.answer === undefined ? (result.expired === true ? 'expired' : 'cancelled') : 'answered',
                ...(result.answer === undefined ? {} : { answer: result.answer }),
                ...(result.reason === undefined ? {} : { reason: result.reason }),
                settledAt: Date.now(),
            }),
        ).catch((error: unknown) =>
            chatLog.emit({
                severityNumber: SeverityNumber.WARN,
                body: 'putAsk 失败',
                attributes: { chatId: this.id, askId: request.askId },
                exception: error,
            }),
        );
        /*
         * 不再 `pruneAsks`（2026-12-09，u233 第 4 步）：事件流是 append-only，
         * 删了历史提问就再也派生不出来。旧的「只留最近 50 条已收尾」改成**读时截断**
         * （`ASK_KEEP_SETTLED`，见 `deriveAsks`），行为不变但数据不再丢。
         */
        // 提问有结局 ⇒ 半填的答案就该消失（**这个**才是回收条件，不是"过多久没人动"）。
        // 答上来 / 被撤回 / 被新提问挤掉 / 房间关了，都走这里：卡片从此只读或不再显示，
        // 留着草稿只会让侧栏的 ? 为一个不存在的提问常亮（docs/drafts-design.md §12）。
        // 只删自己这一条 field：同一房间的发言框草稿不许受牵连。
        void Promise.resolve(this.deps.store.deleteDraft(this.id, `${ASK_DRAFT_PREFIX}${request.askId}`)).catch(
            (error: unknown) =>
                chatLog.emit({
                    severityNumber: SeverityNumber.WARN,
                    body: 'deleteDraft 失败',
                    attributes: { chatId: this.id, askId: request.askId },
                    exception: error,
                }),
        );
        this.deps.emit({
            kind: 'ask.answered',
            askId: request.askId,
            ...(result.answer === undefined ? {} : { answer: result.answer }),
            ...(result.cancelled === true ? { cancelled: true } : {}),
            ...(result.expired === true ? { expired: true } : {}),
            ...(result.reason === undefined ? {} : { reason: result.reason }),
        });
        // 取消（容器关闭 / 成员被移除 / 超时）：卡片消失就够了，不往时间线上写痕
        if (result.answer === undefined) {
            // 例外：被新提问挤掉的那条。提问的成员还在原地看着，而 ask 不阻塞、
            // 没有 tool call 能回填 —— 不告诉它，它会永远停在「我问了、等回答」。
            if (result.notifyOwner === true) this.notifyAskDropped(request, result, owner);
            return;
        }

        // 不再单独落一条 notice：回答本身就是一条消息，时间线上看得到，刷新也不丢。
        // 内容写成模型一眼能对上的样子：哪一问 + 答了什么
        const message = `${askAnswerHeading(request)}\n${describeAnswer(request, result.answer)}`;
        // 回答投给提问的成员；他已经不在房间了就退给主成员，再退给第一个成员。
        // 不退的话 recipients 会被 route() 过滤成空：消息落库了、没任何成员收到、也不报错 ——
        // 用户看到的是「我答了、时间线上有这条、没人理」。
        const target = owner !== undefined && this.botWithId(owner) !== undefined ? owner : this.bot()?.id;
        void this.say({
            text: message,
            author: this.human,
            ...(target === undefined ? {} : { recipients: [target] }),
        }).catch((error: unknown) => {
            // 不能再吞：房间里一个成员的 session 都建不起来时 say 会抛，那种情况下用户必须知道答案没送到
            const reason = error instanceof Error ? error.message : String(error);
            this.deps.emit({ kind: 'error', message: `回答没有送出去：${reason}` });
        });
    }

    /**
     * 「你那问作废了」—— 落一条系统痕迹，进上下文，**不叫醒任何人**。
     *
     * 为什么是 `quiet` 而不是普通 `say`：`say` 会 post 给收件人，而 post 一个空闲成员
     * 就是**真的跑一整轮**（实测：B 先问一个→空闲，A 连问 21 个挤掉它 → 运行列表变成
     * `[bot:b#1, bot:a#1, bot:b#2]`，多出来的那一轮只为读一句「不用再等」）。
     * 通知变成叫醒：费钱、多一条无意义回复，还可能让它再提问、再挤掉别人。
     *
     * 作者是系统而不是 this.human：这条不是用户说的话，冒充用户会让模型以为
     * 「我问了、他自己把话题撤了」。transcript 里渲染成 `[系统] …`，跟真回答区分得开。
     */
    private notifyAskDropped(request: AskRequest, result: AskResult, owner?: string): void {
        const target = owner === undefined ? undefined : this.botWithId(owner);
        // 成员已经不在房间了：没人需要知道（它那一份 pending 在移除时已被 cancelFor 清掉）
        if (target === undefined) return;
        const reason = result.reason;
        const suffix = reason === undefined || reason === '' ? '' : `：${reason}`;
        // 「过期」和「作废」对模型是两件事：作废=这问不算数了；过期=它自己已经往前走，
        // 需要的话重新提问（模型据此决定要不要再问，别一味重试一张早就过时的卡）。
        const headline = result.expired === true ? '已经过期' : '已经作废';
        // 多题时把题目都列出来：只说「提问已作废」，它不知道是哪一批（同一个成员可能问过好几张）
        const titles = request.questions.map((question) => `「${question.question}」`).join('');
        void this.say({
            text: `提问${titles}${headline}${suffix}。不用再等这个回答；还需要的话重新提问。`,
            author: BotRuntime.SYSTEM,
            quiet: true,
        }).catch((error: unknown) => {
            // 同 settleAsk：送不到必须让用户看见，不能静默
            const message = error instanceof Error ? error.message : String(error);
            this.deps.emit({ kind: 'error', message: `提问作废的通知没有送出去：${message}` });
        });
    }

    /**
     * 发起压缩（Work #350：三种方式 **recall / summary / reset**，自动与手动同一实现、同一参数）——
     *
     * · 找回记忆（recall，缺省）：simpleCompactor 纯折叠（不调 LLM）→ 落结论卡 + 自查指令 → 叫醒 bot 自查；
     * · 摘要（summary）：createSummaryCompactor 对丢弃段做一次 LLM 摘要 → 落结论卡；不注入自查，
     *   失败降级（summarized=false）时按找回记忆补一份；
     * · 清零（reset）：彻底截断上下文，不摘要 / 不自查 / 不叫醒。
     *
     * 返回 `requestId`：UI 只用它排错 / 去重，进展看会话里的消息与结论卡。
     */
    async compact(
        botId: string,
        options: { keepTurns?: number; strategy?: 'recall' | 'summary' | 'reset' } = {},
    ): Promise<{ requestId: string }> {
        const bot = this.botWithId(botId);
        if (bot === undefined) throw new Error('bot not in chat');
        const requestId = `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        /*
         * 「清零」（2026-12-16 用户）：彻底截断上下文 —— transcript 清空、不留说明，
         * **不摘要、不发自查指令、不叫醒 bot**（有些对话不需要上下文，下一轮从零开始）。
         * 与压缩的区别：压缩是「折叠 + 让 bot 去找回状态」，清零是「当没发生过」。
         */
        if (options.strategy === 'reset') {
            const dropped = await (await this.sessionOf(bot)).resetContext();
            await this.resetContextSegment(botId, { kind: 'reset' });
            const now = this.deps.now?.() ?? Date.now();
            const turn = this.currentTurnOf.get(botId) ?? this.newTurn(botId);
            const seq = (await this.deps.store.seqOf(this.id)) + 1;
            const item: Item = {
                id: `n-${now.toString(36)}-${this.order + 1}`,
                seq,
                order: this.nextOrder(),
                turn: turn.turn,
                turnId: turn.turnId,
                at: now,
                status: 'done',
                type: 'notice',
                source: { kind: 'system', id: 'compress', label: '压缩' },
                scope: 'ui',
                target: { how: 'explicit', recipients: [] },
                data: {
                    text:
                        dropped > 0
                            ? `上下文已清零：丢弃 ${dropped} 条（不摘要、不发自查指令；下一轮从零开始）`
                            : '上下文已经是空的，无需清零',
                    kind: 'compact-reset',
                },
            };
            this.deps.emit({ kind: 'item', item: await this.deps.store.appendItem(this.id, item) });
            return { requestId };
        }
        // 缺省 = 系统设置里的「默认保留轮次」（与自动压缩同一份设置）；没传就用它
        const keepTurns = options.keepTurns ?? this.deps.budget?.keepTurns ?? DEFAULT_BUDGET.keepTurns;
        // 压缩方式（Work #350）：recall（找回记忆）/ summary（摘要）；直接压（同一条 compactor 管线）
        const strategy = options.strategy === 'summary' ? 'summary' : 'recall';
        // 工具参数缺省时以**这次请求**的保留轮数为准（见 compressKeep 的注释）
        this.compressKeep.set(botId, keepTurns);

        const engine = await this.sessionOf(bot);
        let event: Awaited<ReturnType<TurnEngine['forceCompact']>>;
        try {
            event = await engine.forceCompact({ keepTurns, strategy });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw new Error(`压缩执行失败：${message}`);
        }
        if (event === null) {
            const noneTurn = this.currentTurnOf.get(botId) ?? this.newTurn(botId);
            const now = this.deps.now?.() ?? Date.now();
            const seq = (await this.deps.store.seqOf(this.id)) + 1;
            const none: Item = {
                id: `n-${now.toString(36)}-${this.order + 1}`,
                seq,
                order: this.nextOrder(),
                turn: noneTurn.turn,
                turnId: noneTurn.turnId,
                at: now,
                status: 'done',
                type: 'notice',
                source: { kind: 'system', id: 'compress', label: '压缩' },
                scope: 'ui',
                target: { how: 'explicit', recipients: [] },
                data: { text: '没有可压缩的内容（历史都在保留轮内，或本来就不长）', kind: 'compact-none' },
            };
            this.deps.emit({ kind: 'item', item: await this.deps.store.appendItem(this.id, none) });
            // 没压成就不叫醒：这一轮没有要它做的事
            return { requestId };
        }
        const turn = this.newTurn(botId);
        const instruction =
            event.summarized !== true
                ? selfcheckInstruction(keepTurns, event.dropped, this.id, {
                      ...(event.position === undefined ? {} : { position: event.position }),
                  })
                : undefined;
        const notice = await this.appendCompactResult(botId, event, keepTurns, turn, {
            ...(instruction === undefined ? {} : { instruction, post: true }),
        });
        if (instruction !== undefined) {
            // 投递失败必须出声（同 notifyJobDone 的教训：裸 void 会把失败吞成零日志）
            void engine
                .post({
                    messageId: notice.id,
                    turn,
                    kind: 'system',
                    text: instruction,
                    notify: compactNotifyOf(instruction),
                })
                .catch((e: unknown) => {
                    chatLog.emit({
                        severityNumber: SeverityNumber.WARN,
                        body: 'compact 自查指令投递失败',
                        attributes: { chatId: this.id, requestId, turnId: turn.turnId },
                        exception: e,
                    });
                });
        }
        return { requestId };
    }

    /** 压缩事件 → 卡片触发信息（所有路径都有；Work #350） */
    private compactTriggerOf(event: CompactEvent): CompactNotice['trigger'] {
        const code = event.reasonCode;
        let kind: CompactNotice['trigger']['kind'] = 'manual';
        if (code === 'context-watermark') kind = 'context-watermark';
        else if (code === 'cache-ttl-estimated' || code === 'cache-ttl-fallback' || code === 'cache-ttl') kind = 'cache-ttl';
        else if (code === 'cache-hit-drop') kind = 'cache-hit-drop';
        else if (code === 'prefix-changed' || code === 'forced-uncontrolled') {
            kind = event.source === 'model-changed' ? 'model-changed' : 'prefix-changed';
        } else if (code === 'model-changed') kind = 'model-changed';
        else if (code === 'prefix-overflow' || code === 'overflow') kind = 'overflow';
        const label =
            event.reason ??
            (kind === 'manual'
                ? '手动压缩'
                : kind === 'context-watermark'
                  ? '水位到触发线'
                  : kind === 'cache-ttl'
                    ? '缓存 TTL 到点'
                    : kind === 'cache-hit-drop'
                      ? '缓存命中率降幅到边缘'
                      : kind === 'prefix-changed'
                        ? '不可控前缀变化'
                        : kind === 'model-changed'
                          ? '换模型'
                          : '上下文超窗');
        return { kind, label, ...(event.data === undefined ? {} : { data: event.data }) };
    }

    /**
     * 落一张**压缩卡**（Work #350：单一结构化卡，不再分请求 / 结论两态）。
     * `instruction` 非空 → 卡上带指令区；`post=true` → 这条 item 同时是发给模型的自查指令消息
     * （由调用方 `engine.post`）。`turnId` 用独立值 `compact-<ts>-<seq>`（压缩轮次记录，不与对话轮混编）。
     */
    private async appendCompactResult(
        botId: string,
        event: CompactEvent,
        keepTurns: number,
        turn: Turn,
        opts: { instruction?: string; post?: boolean } = {},
    ): Promise<Item> {
        const at = Date.now();
        const summaryChars = event.summary?.length ?? 0;
        const instruction = opts.instruction;
        const text =
            instruction ??
            `压缩完成：折叠 ${event.dropped} 条` +
                `（${event.before.entries} → ${event.after.entries} 条 / ` +
                `${event.before.chars} → ${event.after.chars} 字符）` +
                (event.summarized ? `，摘要 ${summaryChars} 字` : '，未生成摘要');
        const trigger = this.compactTriggerOf(event);
        const strategy: 'recall' | 'summary' = event.strategy === 'summary-fold-drop' ? 'summary' : 'recall';
        const seq = (await this.deps.store.seqOf(this.id)) + 1;
        const notice: Item = {
            id: `n-${at.toString(36)}-${this.order + 1}`,
            seq,
            order: this.nextOrder(),
            turn: turn.turn,
            turnId: `compact-${at.toString(36)}-${String(seq)}`,
            at,
            status: 'done',
            type: 'notice',
            source: { kind: 'system', id: 'compress', label: '压缩' },
            scope: opts.post === true ? 'self' : 'ui',
            target:
                opts.post === true
                    ? { how: 'explicit', recipients: [botId], reason: 'owner' }
                    : { how: 'explicit', recipients: [] },
            data: {
                text,
                kind: 'compact-result',
                botId,
                compact: {
                    kind: 'compaction',
                    origin: event.origin ?? 'manual',
                    trigger,
                    strategy,
                    keepTurns,
                    dropped: event.dropped,
                    before: { entries: event.before.entries, chars: event.before.chars },
                    after: { entries: event.after.entries, chars: event.after.chars },
                    summarized: event.summarized === true,
                    ...(event.summary === undefined ? {} : { summary: event.summary }),
                    ...(event.summaryError === undefined ? {} : { summaryError: event.summaryError }),
                    ...(instruction === undefined ? {} : { instruction }),
                    ...(instruction !== undefined
                        ? { source: instruction }
                        : event.summary === undefined
                          ? {}
                          : { source: event.summary }),
                    at,
                },
            },
        };
        this.deps.emit({ kind: 'item', item: await this.deps.store.appendItem(this.id, notice) });
        return notice;
    }

    /**
     * `compress` 工具的宿主：压这个成员自己的上下文（摘要来自工具参数，不调 LLM），
     * 成了就落一张结论卡（界面画「压了多少 / 摘要可展开」）。
     * 在 `toolsFor` 里按 botId 绑 —— 压缩 per bot，宿主只管自己这一间。
     */
    private compressHostFor(botId: string): CompressHost {
        return {
            compress: async ({ summary, keepTurns }) => {
                const bot = this.botWithId(botId);
                if (bot === undefined) return { ok: false, reason: '你已经不在这个房间里了' };
                const keep =
                    keepTurns ??
                    this.compressKeep.get(botId) ??
                    this.deps.budget?.keepTurns ??
                    DEFAULT_BUDGET.keepTurns;
                let event: Awaited<ReturnType<TurnEngine['forceCompact']>>;
                try {
                    event = await (
                        await this.sessionOf(bot)
                    ).forceCompact({
                        keepTurns: keep,
                        ...(summary === undefined
                            ? { strategy: 'recall' }
                            : { strategy: 'summary', providedSummary: summary }),
                    });
                } catch (error) {
                    // 宿主异常转成回执（而不是抛出去）：抛错会把这一轮打成失败，而压缩失败
                    // 不该连累对话 —— 模型拿到一句原因，自行决定要不要重试。
                    const message = error instanceof Error ? error.message : String(error);
                    return { ok: false, reason: `压缩执行失败：${message}` };
                }
                if (event === null) {
                    return { ok: false, reason: '没有可压缩的内容（历史都在保留轮内，或本来就不长）' };
                }
                const turn = this.turnFor(botId);
                const instruction =
                    event.summarized !== true
                        ? selfcheckInstruction(keep, event.dropped, this.id, {
                              ...(event.position === undefined ? {} : { position: event.position }),
                          })
                        : undefined;
                await this.appendCompactResult(botId, event, keep, turn, {
                    ...(instruction === undefined ? {} : { instruction }),
                });
                return {
                    ok: true,
                    dropped: event.dropped,
                    before: { entries: event.before.entries, chars: event.before.chars },
                    after: { entries: event.after.entries, chars: event.after.chars },
                    keepTurns: keep,
                    summarized: event.summarized === true,
                    ...(event.summaryError === undefined ? {} : { summaryError: event.summaryError }),
                };
            },
        };
    }

    /**
     * 调试 / 测试：直接压一次（不发消息、不叫醒）。产品路径一律走 `compact()` 发指令 ——
     * 压缩由 bot 在自己那一轮里调 compress 工具完成；这里只留给回归测试 / 诊断要一个
     * 「不经过消息、立刻执行」的口子。
     */
    async forceCompactFor(botId: string, options: CompactOptions = {}): Promise<CompactEvent | null> {
        const bot = this.botWithId(botId);
        if (bot === undefined) throw new Error('bot not in chat');
        return (await this.sessionOf(bot)).forceCompact(options);
    }

    /** 压缩对比预测（只读）：不压缩下一请求 vs 当前压缩选项整体（核算时不单独拆摘要） */
    async compactEstimate(
        botId: string,
        options: { keepTurns?: number; strategy?: 'recall' | 'summary' } = {},
    ): Promise<CompactEstimate> {
        const bot = this.botWithId(botId);
        if (bot === undefined) throw new Error('bot not in chat');
        return (await this.sessionOf(bot)).compactEstimate(options);
    }

    /**
     * 压缩触发快照（Work #350 u4）：「判定条件 + 当前位置」—— 费用面板与手工压缩面板共用同一份
     * （`TurnEngine.triggerSnapshot`；会话未建就建，`sessionOf` 幂等）。
     */
    async compactTriggers(): Promise<CompactTriggerSnapshot | undefined> {
        const bot = this.bot();
        if (bot === undefined) return undefined;
        return (await this.sessionOf(bot)).triggerSnapshot();
    }

    /** 调试 / 测试：某个成员当前的上下文快照 */
    contextOf(botId: string): readonly ModelMessage[] | undefined {
        return this.engineOf(botId)?.context();
    }

    /** 自己那条会话的信息（一房一 bot 之后只有一条；`sessionsInfo()` 是它的单元素包装） */
    sessionInfo(): SessionInfo | undefined {
        const key = this.botKey;
        const session = this.engineOf(key);
        if (session === undefined) return undefined;
        return {
            botId: key,
            name: this.bot()?.name ?? key,
            modelKey: session.effectiveModelKey(),
            stats: session.stats(),
            compactions: session.compactions(),
        };
    }

    sessionsInfo(): SessionInfo[] {
        const info = this.sessionInfo();
        return info === undefined ? [] : [info];
    }

    /**
     * 预估下一次请求（只读、无副作用）：给预览 tab 与 bot 校验 API 用同一份实现。
     *
     * - system：`instructionsOf` 拿当前 `ContextSession.system` + 同一份 toolsHint（与 runAgent 同口径）
     * - 变量增量：`context.preview()`（**不 commit**，所以不会偷推 cursor）
     * - messages：`TurnEngine.previewNextMessages`（空闲=下一轮首步，运行中=本轮下一步）
     * - tools：当前 `toolsFor()` 的名字 + description（schema 未展开）
     */
    async nextRequestEstimate(options: NextRequestEstimateOptions = {}): Promise<NextRequestEstimate> {
        const bot = this.bot();
        if (bot === undefined) throw new Error('房间没有 bot');
        const engine = await this.sessionOf(bot);
        const context = this.cwdNow() === undefined ? null : await this.contextSessionOf(bot);
        if (context !== null && options.includeDelta !== false) await this.refreshContextData();
        const peeked = context === null || options.includeDelta === false ? null : context.preview();
        const deltaText = peeked === null || peeked.delta === null ? '' : peeked.user;
        const draftText = options.draftText?.trim() ?? '';
        const systemContext = context?.system ?? '';
        const system = instructionsOf(systemContext === '' ? {} : { systemContext });
        const messages = await engine.previewNextMessages({
            deltaText,
            ...(draftText === '' ? {} : { draftText }),
        });
        // 与 streamText → openai-compatible 同一条转换链（ai/internal + provider/internal），
        // 得到与真发出去的请求体相同的消息 / 工具 JSON（去掉了 baseline 不存的其余字段）。
        const prompt = await convertToLanguageModelPrompt({
            prompt: { instructions: undefined, messages },
            supportedUrls: {},
            download: undefined,
        });
        const chatMessages = convertToOpenAICompatibleChatMessages(prompt);
        const coreTools = await prepareCoreTools({ tools: this.toolsFor(bot.id) });
        const { tools: wireTools } = prepareOpenAICompatibleTools({ tools: coreTools, toolChoice: undefined });
        let modelId: string | undefined;
        try {
            modelId = parseModelKey(engine.effectiveModelKey()).model;
        } catch {
            /* 解析不出就不带 model 键 */
        }
        const body = {
            ...(modelId === undefined ? {} : { model: modelId }),
            ...(system === '' ? {} : { system }),
            messages: chatMessages,
            ...(wireTools === undefined ? {} : { tools: wireTools }),
        };
        return {
            at: localISOString(new Date()),
            modelKey: engine.effectiveModelKey(),
            running: engine.pumping,
            text: JSON.stringify(body, null, 2),
            ...(context === null ? { note: '房间没有 cwd，未装配上下文会话（system 只有静态段）' } : {}),
        };
    }

    /**
     * 成员名单刷新（2026-12-13，u269 批 1）：一房一 bot 之后名单恒为一个，
     * 所以这里只剩「写回 spec + 让会话换身份」——不再有「谁离开要清 session / 提问」那串。
     */
    async syncBot(botId: string): Promise<void> {
        this.deps.spec.botId = botId;
        await this.deps.store.saveChat(this.deps.spec);
        await this.refreshIdentities();
    }

    /**
     * 角色改了（名字 / 人格 / 模型），**成员名单没变**：已经建好的 session 把旧快照换代。
     *
     * 与 `setMembers` 分工：那个管「谁在房间里」，这个管「这些人还是不是原来那个他」。
     * 不推的话，角色页改完人格，房间要重启才生效 —— 而用户刚看到「已保存」。
     */
    async refreshIdentities(): Promise<void> {
        await this.refreshBots();
        const own = this.bot();
        if (own !== undefined) this.engineOf(own.id)?.setIdentity(own);
    }

    /**
     * 改容器元数据：默认模型 / data（名字、任务状态、描述…）。
     * data 是**浅合并**（`null` = 删掉这个键）：任务状态这类字段后端不懂语义，
     * 只按调用方给的值落库 —— 在这里写枚举就是让新类型（股票/日历）每次都要改 runtime。
     *
     * 容器的名字也在 data 里（task 的 `title` / `project` 的 `name`），所以改名不再有
     * 独立入参。
     *
     * ⚠ 改名**不再**同步角色名（2026-11-24 角色改成类型级之后）：一个角色服务该类型的
     * 所有房间，跟着某一间房改名字就等于把别的房里的助手一起改了。反过来说，任务标题
     * 和助手名字现在是两个独立概念 —— 这也是角色页存在的意义。
     */
    async update(patch: { data?: Record<string, unknown> }): Promise<void> {
        if (patch.data !== undefined) {
            for (const [key, value] of Object.entries(patch.data)) {
                if (value === null) delete this.deps.spec.data[key];
                else this.deps.spec.data[key] = value;
            }
        }
        // 改名 / 改 data 都要落库，否则重启后回到旧值
        await this.deps.store.saveChat(this.deps.spec);
        await this.refreshBots();
    }

    // ── 内部 ───────────────────────────────────────────────────

    /** 只在"谁在说话"真的变了时广播（读引擎内存态，不查库：在同步事件里被调） */
    private syncRunning(): void {
        const list = this.snapshotOf(this.botKey).running ? [this.botKey] : [];
        const key = list.join(',');
        if (key === this.lastRunningKey) return;
        this.lastRunningKey = key;
        this.deps.emit({ kind: 'running', botIds: list });
    }

    /**
     * 追加一条公共条目：内存 + 落库（唯一的写入口）。
     *
     * `at` 传的是**那条 item 的时刻**（2026-12-11，u240）：条目将来要从 item 派生，
     * 派生拿不到「写条目的那一刻」—— 只有 item 的 `at`。两条各调一次 `now()`
     * 会留下几十毫秒的差（生产 6456 条里 4178 条差 1~12ms），派生就对不齐了。
     */
    private appendEntry(input: Parameters<TimelineLog['append']>[0], at: number): TimelineEntry {
        /*
         * **不再落 `room_entries`**（2026-12-11，u240）：公共日志是 item 的派生视图，
         * 写两份必然漂。这里只维护内存里的那份（`since()` 供回放、`lastSeq()` 给水位），
         * 落盘只有 `entity_items` 一条路。
         */
        return this.log.append(input, at);
    }

    /**
     * 工具集：房间目录 + 审批闸门（每个成员一份，ask 带 owner）。
     *
     * **不缓存**（2026-11-27）：工具的有无不只由「房间」决定 —— `code` 那种宿主能力
     * 晚于 actor 就绪（进程内 RPC client 建完才有）。一旦缓存，先算出的那份会永久生效：
     * 实测重启后所有存量房间都拿不到 `run_code`，只有重启后新建的房间有。
     * 每轮重建一次 ToolSet 只是几个对象字面量，比“静默拿到降级能力”便宜得多。
     */
    /**
     * 现行工作目录 + 状态（2026-12-31，Work #304 u2）：有 `cwdInfo` 用现取值，
     * 否则退回构造时的 `cwd`（context 层仍会查目录是否存在）。
     */
    private cwdInfoNow(): { path: string; note?: string; isFallback?: boolean } | undefined {
        const info = this.deps.cwdInfo?.();
        if (info !== undefined) return info;
        return this.deps.cwd === undefined ? undefined : { path: this.deps.cwd };
    }

    private cwdNow(): string | undefined {
        return this.cwdInfoNow()?.path;
    }

    private toolsFor(botId: string): ToolSet | undefined {
        const cwd = this.cwdNow();
        const build = this.deps.buildTools;
        const tools =
            cwd === undefined || build === undefined
                ? undefined
                : build({
                      cwd,
                      // 技能按名字取全文（#24 第二步）：与 context 的 skills 节共用同一份 catalog（带缓存）
                      skills: skillLookupOf(
                          skillCatalogOf(cwd, this.deps.skillsRoot ?? join(homedir(), '.agents'), this.deps.customDirs),
                      ),
                      // 可挂载上下文资源（u17）：mount / unmount / mount_list 直接操作挂载层
                      mounts: this.mounts,
                      ...(this.deps.shell === undefined ? {} : { shell: this.deps.shell }),
                      bashTimeoutMs: this.deps.bashTimeoutMs,
                      ...(this.deps.jobs === undefined
                          ? {}
                          : { jobs: { registry: this.deps.jobs.registry, owner: jobOwnerOf(this.id, botId) } }),
                      // 跨 bot 发消息：把「我是谁」在这里绑好（工具只看得到「往哪个 bot 发什么」）
                      ...(this.deps.postMessage === undefined
                          ? {}
                          : {
                                postMessage: {
                                    list: () => this.deps.postMessage!.list(this.id),
                                    post: (input: {
                                        toBotId: string;
                                        text: string;
                                        replyTo?: string;
                                        kind?: 'review-request' | 'blocked' | 'merged';
                                        artifactVersion?: number;
                                    }) =>
                                        this.deps.postMessage!.post({
                                            fromBotId: botId,
                                            toBotId: input.toBotId,
                                            text: input.text,
                                            ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }),
                                            ...(input.kind === undefined ? {} : { kind: input.kind }),
                                            ...(input.artifactVersion === undefined
                                                ? {}
                                                : { artifactVersion: input.artifactVersion }),
                                        }),
                                },
                            }),
                      ask: this.gate,
                      askOwner: botId,
                      // 工具在吐输出 = 活的证据（已节流）：进度账本据此说「bash 运行中 · 有进展 3s前」
                      onToolOutput: (info) => this.session?.engine.noteToolOutput(info),
                      // 工具输出的实时正文（u10）：拼进运行中 tool 条目的 `data.result`，界面实时看
                      onToolOutputChunk: (info) => this.session?.engine.appendToolOutput(info),
                      // 压缩：摘要模型自己写，这里只给「落盘 + 落结论卡」的执行口
                      compress: this.compressHostFor(botId),
                      // 投递层截断：单条工具输出超 2000 行 / 64KB ⇒ 头尾 + marker，原文落
                      // `<home>/toolout/`（模型不够自己 read 回取）。不接这一层 = 大输出的
                      // 原文直接进这一轮请求，压缩（只管轮首）拦不住。
                      toModelOutput: createToolOutputCapper({
                          ...(this.deps.home === undefined ? {} : { home: this.deps.home }),
                          // 跟投影层同一个落位（`runs/tool/…`）：否则同一份原文写两遍
                          chatId: this.id,
                      }),
                      onJournal: async (input) => {
                          /*
                           * 只落库，**不投递到会话窗口**（2026-12-10 用户裁，##236）。
                           *
                           * 以前这里还会 `sayEvent` 发一条「记录 progress：…」的 notify 卡片：
                           * 那条卡片既进时间线又进下一轮上下文，而人看的是「日志」栏、模型读的是
                           * 账本与上下文 —— 于是同一笔记录在一个会话里出现三份，界面也乱。
                           * 判据：**要不要投递到会话**才决定进不进窗口；`<type>.journal` 事件仍然是
                           * 日志栏（`journalOf`）与账本工具的真源，一分没少。
                           */
                          const workId = await this.workIdOf(input.workId);
                          await this.deps.store.appendJournal(workId, {
                              kind: input.kind,
                              text: input.text,
                              ...(input.workitemId === undefined ? {} : { workitemId: input.workitemId }),
                              // 2026-12-31 Work #304 u1：记下写它的 bot —— owner 与 worker 不再互相误认待办
                              writer: this.deps.spec.botId,
                          });
                      },
                      // 产物清单的显式出口（挂 / 改 / 删）。自动捕获在 appendItem 里，
                      // 但那条路只认「当时有 doing 的WorkItem」，用户要改链接/改归属时得走这里。
                      artifacts: {
                          store: this.deps.domainStore,
                          workIdOf: (input: unknown) => this.workIdOf(input),
                      },
                      // workitem 账本：task 房 / dir bot 房都要求调用方显式传 workId（2026-12-28 u80 去聚焦）
                      ...(this.deps.spec.type === 'task' || this.deps.spec.type === 'project'
                          ? {
                                workItems: {
                                    store: this.deps.domainStore,
                                    botId,
                                    workIdOf: (input: unknown) => this.workIdOf(input),
                                    // C 档提醒文案由宿主算好注入（work-tools 不再值导入 toolReminder，见 tool-host.ts 注释）
                                    toolReminder: toolReminder(this.remindMode),
                                    // 「这条WorkItem来自哪句话」：由宿主按**本轮触发消息**盖章
                                    sourceOf: () => this.turnSources.get(botId),
                                    /*
                                     * 账本变了**不再投递进会话窗口**（2026-12-10 用户裁，##236）：
                                     * 以前每次 `workitem_upsert` / `workitem_upsert` 都发一条「账本新增：…」的
                                     * notify 卡片，时间线被这些卡片刷满、下一轮上下文里也都是它们。
                                     *
                                     * 账本自己的事实没变：`task.workitem.*` 事件照记（`tools/workItems.ts` 的
                                     * `emit`），账本页读它；工具的返回结果仍然告诉模型改了什么；
                                     * 模型下一轮的 system 里也有全量树。所以「投递」这一层是纯多余。
                                     */
                                },
                            }
                          : {}),
                      // worker 房（u78）：租约覆盖的 Work —— 受限账本工具（只读 + 只能把已有条目标 done）
                      ...(this.deps.spec.type === 'worker'
                          ? {
                                workItems: {
                                    store: this.deps.domainStore,
                                    botId,
                                    workIdOf: (input: unknown) => this.workIdOf(input),
                                    workerScope: true,
                                },
                            }
                          : {}),
                      // worker 租约（批 11 / u42）：任务房 / dir bot 房 = owner 派活口（acquire / revoke / list）；
                      // worker 的 Session 房 = 写交付口（heartbeat / release / write）。工具一律显式传 workId。
                      ...(this.deps.spec.type === 'task' ||
                      this.deps.spec.type === 'worker' ||
                      this.deps.spec.type === 'project'
                          ? {
                                workers: {
                                    store: this.deps.domainStore,
                                    botId,
                                    workIdOf: (input: unknown) => this.workIdOf(input),
                                },
                            }
                          : {}),
                      ...(() => {
                          const host = this.deps.code?.(botId);
                          return host === undefined ? {} : { code: host };
                      })(),
                      // 视觉模型：全局 visionModel 优先，否则当前 image-capable 模型。
                      // 两者都没有 ⇒ 不注册 read_image（不是注册后再报错）。
                      ...(() => {
                          const bot = this.botsCache.find((item) => item.id === botId);
                          const modelKey = effectiveVisionModelKeyOf(effectiveModelKeyOf(bot?.modelKey ?? ''));
                          return modelKey === undefined
                              ? {}
                              : {
                                    readImage: {
                                        modelKey,
                                        sessionId: `${botId}:vision`,
                                        pricing: this.deps.pricing,
                                        providerStrategies: this.deps.providerStrategies,
                                        ...(this.adoptImage === undefined ? {} : { adopt: this.adoptImage }),
                                        // 视觉子请求的 usage 回收到 bot 自己的这一轮：
                                        // 读图花的钱不能只出现在 provider 账单里，界面却看不到。
                                        // 请求摘要不再进会话日志（属于 OTel 观测，2026-12-11）。
                                        onUsage: (usage, meta) =>
                                            this.engineOf(botId)?.recordVisionUsage(usage, modelKey, meta),
                                    },
                                };
                      })(),
                  });
        return tools;
    }

    /** 房间是否给成员配了工具（提示词据此决定说不说） */
    private get hasTools(): boolean {
        return this.cwdNow() !== undefined;
    }

    /**
     * 提醒档位（`workItems-remind.ts`）：开房时读一次（环境变量 → `<home>/workItems-remind.txt`）。
     * 实验要在同一个实例上连跑几档，所以按**房间**读而不是进程启动时读死。
     */
    private get remindMode(): RemindMode {
        this.remindModeCache ??= resolveRemindMode({
            // exactOptionalPropertyTypes：不传就不带这个键
            // oxlint-disable-next-line no-useless-spread
            ...(this.deps.home === undefined ? {} : { home: this.deps.home }),
        });
        return this.remindModeCache;
    }
    private remindModeCache?: RemindMode;

    /**
     * 每个成员**这一轮**是被哪条消息叫醒的（`entity_items.id`）。
     *
     * 用途：`workitem_upsert` 落条目时自动盖「来源」（模型看不到 message id，让它填只会编错）。
     * 为什么按成员分表而不是一个字段：多个 bot 可以同时被不同消息叫醒，一个字段会互相覆盖。
     */
    private readonly turnSources = new Map<string, string>();

    /**
     * B 档的判据：账本是否空 / 上次账本变更之后有没有人发言。
     *
     * 「有人发言」用 items 里最后一条 human 的时间比，而不是维护一个额外的水位 ——
     * 水位要在写路径上记得更新（多一个会忘的地方），而时间比较是幂等的。
     */
    private workItemsRemindStateOf(
        workItems: readonly WorkItemFacts[],
        lastHuman: number,
        catalog?: FlowCatalog,
        workFlowId?: string | null,
        flowCurrent?: string | null,
        approvalMode: ApprovalMode = 'auto',
    ): RemindState {
        const flowStep = flowStepOf(catalog, workFlowId, flowCurrent);
        const empty = workItems.length === 0;
        if (empty && flowStep === undefined) {
            return { empty: true, humanSince: true, waiting: [], openCount: 0 };
        }
        const waiting = workItems
            .filter((item) => item.status === 'done')
            .map((item) => `#${String(item.number ?? 0)}`);
        const openCount = workItems.filter((item) => item.status === 'open').length;
        const lastWorkItemAt = workItems.reduce((max, item) => {
            const at = item.updatedAt ?? 0;
            return at > max ? at : max;
        }, 0);
        return {
            empty,
            humanSince: lastHuman > lastWorkItemAt,
            waiting,
            openCount,
            ...(flowStep === undefined ? {} : { flowStep }),
            approvalMode,
        };
    }

    /**
     * 工具用法说明：**结构化 map**（主题 → 一段）—— 2026-12-16 u20 用户裁。
     *
     * 内容只放工具描述里没有的东西 —— 见 `chatToolsHint()` 头注。
     */
    private toolsHint(botId: string): Record<string, string> {
        const bot = this.botsCache.find((item) => item.id === botId);
        const out = chatToolsHint({
            // dir bot 房（项目页）就是 Work 账本房间（2026-12-28 u80 去聚焦后不再有条件）——按 task 口径给账本提示
            chatType: this.deps.spec.type === 'project' ? 'task' : this.deps.spec.type,
            remindMode: this.remindMode,
            jobsEnabled: this.deps.jobs !== undefined,
            visionAvailable: effectiveVisionModelKeyOf(effectiveModelKeyOf(bot?.modelKey ?? '')) !== undefined,
        });
        // 2026-12-26（第二轮实验 F1）：委派子任务不注入「先看账本再回答 / 每轮从账本里挑活」的 A 档提示
        // （子默认无批无流；子要自己建账本由它决定，不主动推）。
        if (this.isWorkerSession()) delete out['workItems'];
        out['mounts'] =
            '可挂载上下文资源：要挂 skill:<名> 等资源时先 mount_list 看可挂什么，再 mount / unmount；' +
            '挂上的项进 vars.mounts 随增量投递（单条超 64KB / 2000 行会截断）。细则见内置技能 diy-agent-mounts。';
        return out;
    }

    /** 2026-12-14（#73）：成员表删了，人格覆盖也跟着没了 —— 直接用 bot 自己的 */
    private inChat(bot: Bot): Bot {
        return bot;
    }

    /**
     * 路由（唯一实现）：
     *   显式 recipients = 开会；@all = 全员；@名字 = 命中者；没有 @ = 默认应答。
     */
    private route(text: string, participants: Bot[], explicit?: string[]): Bot[] {
        if (explicit !== undefined && explicit.length > 0) {
            return participants.filter((bot) => explicit.includes(bot.id));
        }
        // 提及 chip（`[@12](mention:task:xxx)`）只当引用，**不唤醒对方**（u40）：
        // 先剥掉整段记号再匹配 `@名字`，否则 chip 的显示文本 `@diy` 可能撞上同名 bot。
        const routing = stripMentionLinks(text);
        const names = mentionsOf(routing);
        if (names.includes('all')) return participants;
        // 名字**可以带空格**（2026-12-02 起 bot 名从归属派生：任务名 / 「<工作流> · dev」），
        // 而 `mentionsOf` 只取 @ 后第一段 —— 于是 `@工作流 demo` 会变成 `工作流`，点名落空。
        // 先按完整名字做包含匹配（最长优先），再退回分词口径。
        const whole = participants
            .filter((bot) => bot.name !== '' && routing.includes(`@${bot.name}`))
            .sort((left, right) => right.name.length - left.name.length);
        if (whole.length > 0) return whole;
        const picked = participants.filter((bot) => names.includes(bot.name));
        if (picked.length > 0) return picked;
        const primary = this.bot();
        return primary === undefined ? [] : [primary];
    }

    /** 开一个成员的新回合（唯一分配点） */
    private newTurn(botId: string): Turn {
        this.ensureInit();
        this.turnSeq += 1;
        const now = this.deps.now?.() ?? Date.now();
        const turn: Turn = { turn: this.turnSeq, turnId: `turn-${now.toString(36)}` };
        this.currentTurnOf.set(botId, turn);
        return turn;
    }

    /**
     * 给某个成员取「这一轮的回合」：它自己在跑 = 复用（插话并进当前轮），否则新开一个。
     *
     * 为什么不是房间级的 `busy()`（2026-12-05 真机修）：那样第一个阶段的 bot 在跑时，
     * 发给下一个 bot 的指令会挂到别人的回合上，`turnId` 被两个 session 共用。
     */
    private turnFor(botId: string): Turn {
        const current = this.currentTurnOf.get(botId);
        return current !== undefined && this.busyOf(botId) ? current : this.newTurn(botId);
    }

    private nextOrder(): number {
        this.ensureInit();
        this.order += 1;
        return this.order;
    }

    private ensureInit(): void {
        /*
         * 序号起点（`maxOrderTurnOf` 的两个最大值）已在 `init()` 里异步预取（u11）：
         * 本方法在同步路径（newTurn / nextOrder）上被调，不能再等库。
         */
        this.initialized = true;
    }

    /**
     * 上下文 `works` 节的唯一事实源（2026-12-28 u74 修订）：进行中 Work 的 map（key = Work 号）；
     * 2026-12-28 u80 去聚焦：全部 open Work 平权（没有 focused 标志），不再另开 `workItems` / `work` 单元。
     */
    private worksContextCache: WorksContextSource = { works: [] };
    /** 上下文 provider 是同步的（ContextSession 同步门面）：库读在每次 step / open / preview 前预取 */
    private journalContextCache: readonly JournalEntry[] = [];
    /**
     * worker 房领的 Work（u78）：从租约反查；null = 没领到租约。
     * dir bot 房 / task 房不再有「当前 Work」—— 工具一律显式传 workId（2026-12-28 u80）。
     */
    private workerWorkId: string | null = null;

    /**
     * 解析并校验 Work 级工具**显式传入**的 workId（2026-12-28 u80 去聚焦）：
     *   · task 房 → 只能是本房这个 Work；
     *   · dir bot 房（project）→ 必须存在且属于本项目（可以操作本项目任意 Work）；
     *   · worker 房 → 只能是租约领的 Work。
     * 空 / 不存在 / 越界 → 抛可读错误（模型看到后去 `vars.works` 核对 id）。
     */
    private async workIdOf(input: unknown): Promise<string> {
        const workId = typeof input === 'string' ? input.trim() : '';
        if (workId === '') {
            throw new Error('workId 必填：传 vars.works 条目里的 id（没有默认 Work）', {
                cause: { code: 'work/missing-work-id' },
            });
        }
        if (this.deps.spec.type === 'task') {
            if (workId !== this.id) {
                throw new Error(`workId 不属于当前房间：${workId}（本房的 Work id 是 ${this.id}）`, {
                    cause: { code: 'work/not-found' },
                });
            }
            return workId;
        }
        if (this.deps.spec.type === 'worker') {
            if (this.workerWorkId === null) {
                throw new Error('worker 还没有领到 Work（没有 active 执行者）', {
                    cause: { code: 'worker/no-active' },
                });
            }
            if (workId !== this.workerWorkId) {
                throw new Error(`workId 不是这个 worker 执行的 Work：${workId}（当前执行的是 ${this.workerWorkId}）`, {
                    cause: { code: 'work/not-found' },
                });
            }
            return workId;
        }
        if (this.deps.spec.type === 'project') {
            const work = await this.deps.store.workOf(workId);
            if (work === undefined || work.projectId !== this.id) {
                throw new Error(`Work 不存在或不属于本项目：${workId}（从 vars.works 里取 id）`, {
                    cause: { code: 'work/not-found' },
                });
            }
            return workId;
        }
        return workId;
    }

    private async refreshContextData(): Promise<void> {
        if (this.deps.spec.type === 'project') {
            // dir bot 房：全部进行中（open）Work 自动挂 `vars.works`（无聚焦；归档 Work 整项不在里面）
            await this.refreshWorksContextData();
            // 2026-12-28 u80 去聚焦：没有「当前 Work」可读日志 —— `vars.journal` 汇总各进行中 Work 的最近日志
            this.journalContextCache = await this.recentJournalOfOpenWorks(24);
            return;
        }
        if (this.deps.spec.type === 'worker') {
            // worker 房（u78）：租约是 Work 级 —— 从租约反查它领的 Work，上下文只给这个 Work
            const worker = await this.deps.store.workerBySession(this.id);
            this.workerWorkId = worker?.workId ?? null;
            this.journalContextCache = await this.deps.store.journalOf(worker?.workId ?? this.id, 24);
            if (worker === undefined) {
                this.worksContextCache = { works: [] };
                return;
            }
            await this.refreshWorksContextData();
            return;
        }
        this.journalContextCache = await this.deps.store.journalOf(this.id, 24);
        if (this.deps.spec.type !== 'task') {
            this.worksContextCache = { works: [] };
            return;
        }
        await this.refreshWorksContextData();
    }

    /**
     * `vars.journal` 每条的 writer 显示串（2026-12-31 Work #304 u1）。
     *
     * 判据：自己写的 → 自己的名字；别的 bot 写的 → `他人写（名字）`；
     * 存量（没记 writer）/ 认不出的 → 一律 `他人写` —— **未识别的日志不认领成自己的**，
     * 否则 worker 会把 owner 以前定的决策当成自己的待办。
     */
    private journalWriterLabel(writer: string | undefined): string {
        if (writer === undefined || writer === '') return '他人写';
        if (writer === this.deps.spec.botId) return this.bot()?.name ?? '我';
        if (writer === 'system') return '系统';
        if (writer === 'human' || writer.startsWith('human:')) return '人';
        const other = this.botsCache.find((item) => item.id === writer);
        return other === undefined ? `他人写（${writer}）` : `他人写（${other.name}）`;
    }

    /**
     * dir bot 房 `vars.journal` 的来源（2026-12-28 u80 去聚焦）：没有「当前聚焦 Work」之后，
     * 汇总全部进行中 Work 的最近日志 —— 每个 Work 取最近 `limit` 条，再按 seq 合并取最新 `limit` 条（时间正序）。
     */
    private async recentJournalOfOpenWorks(limit: number): Promise<readonly JournalEntry[]> {
        const ids = this.worksContextCache.works.map((work) => work.id);
        if (ids.length === 0) return [];
        const lists = await Promise.all(ids.map((id) => this.deps.store.journalOf(id, limit)));
        return lists
            .flat()
            .sort((left, right) => left.seq - right.seq)
            .slice(-limit);
    }

    /**
     * 唯一账本上下文 `vars.works` 的刷新（task 房 = 本房那一个 Work；dir bot 房 = 本项目全部 open Work）。
     * 已归档（closed）的 Work 不进；B 档提醒 hint 挂在**各自触发条件的那个 Work** 条目上（不再只挂聚焦项）。
     */
    private async refreshWorksContextData(): Promise<void> {
        const catalog = this.deps.catalog?.();
        const defaultApprovalMode = this.deps.flowSettings?.()?.approvalMode ?? 'auto';
        let works: WorkRecord[] = [];
        if (this.deps.spec.type === 'task') {
            const work = await this.deps.store.workOf(this.id);
            if (work !== undefined) works = [work];
        } else if (this.deps.spec.type === 'project') {
            works = (await this.deps.domainStore.listWorks()).filter(
                (work) => work.projectId === this.id && work.status !== 'closed',
            );
        } else if (this.deps.spec.type === 'worker') {
            // worker 房：只装它领的那个 Work
            if (this.workerWorkId !== null) {
                const work = await this.deps.store.workOf(this.workerWorkId);
                if (work !== undefined) works = [work];
            }
        }
        // project bot 审批挡覆盖（2026-12-30 Work #276）：本会话涉及的项目（project 房 = 自己；task/worker 房 = 该 Work 的项目）
        const projectIds = new Set<string>();
        if (this.deps.spec.type === 'project') projectIds.add(this.id);
        for (const work of works) projectIds.add(work.projectId);
        const projectModes = new Map<string, ApprovalMode | null>();
        for (const projectId of projectIds) {
            projectModes.set(projectId, await this.deps.domainStore.projectApprovalModeOf(projectId));
        }
        const singleProjectId = works[0]?.projectId ?? (this.deps.spec.type === 'project' ? this.id : undefined);
        const projectApprovalMode = singleProjectId === undefined ? null : (projectModes.get(singleProjectId) ?? null);
        const facts: WorkContextFacts[] = await Promise.all(
            works.map(async (work) => {
                const workItems = await this.deps.store.listWorkItems(work.id);
                const flowEvents = await this.deps.store.listFlowEvents(work.id);
                const workSteps = await this.deps.store.listWorkSteps(work.id);
                const approvalMode = resolveApprovalMode({
                    work: work.approvalMode ?? null,
                    projectBot: projectModes.get(work.projectId) ?? null,
                    global: defaultApprovalMode,
                });
                const lastHuman = await this.deps.store.lastHumanChatAt(work.id);
                const remindState = this.workItemsRemindStateOf(
                    workItems,
                    lastHuman,
                    catalog,
                    work.flowId ?? null,
                    work.flowCurrent ?? null,
                    approvalMode,
                );
                // 委派子任务默认无账本 —— 账本空着时不再催它自建 WorkItem 账本
                const hint =
                    this.isWorkerSession() && remindState.empty ? undefined : envelopeHint(this.remindMode, remindState);
                // 工作目录（Work #352 u8）：taskDir（纯派生，不落库）+ brief 摘要 + 目录小清单（只读摘要）。
                // 路径拿不到（:memory: 库）就不出 workDir；目录不存在时 digest 为空（不凭空造目录）。
                const workDir = await this.deps.domainStore.taskDirOf(work.id);
                const digest = workDir === undefined ? {} : workDirDigest(workDir);
                return {
                    id: work.id,
                    number: work.number,
                    title: work.title,
                    status: work.status,
                    updatedAt: work.updatedAt,
                    flowId: work.flowId ?? null,
                    flowCurrent: work.flowCurrent ?? null,
                    approvalMode: work.approvalMode ?? null,
                    ...(workDir === undefined ? {} : { workDir }),
                    ...(digest.brief === undefined ? {} : { brief: digest.brief }),
                    ...(digest.files === undefined ? {} : { files: digest.files }),
                    workItems,
                    flowEvents,
                    ...(workSteps.length === 0 ? {} : { steps: workSteps }),
                    ...(hint === undefined ? {} : { hint }),
                };
            }),
        );
        this.worksContextCache = {
            works: facts,
            ...(catalog === undefined ? {} : { catalog }),
            defaultApprovalMode,
            ...(projectApprovalMode === null ? {} : { projectApprovalMode }),
        };
    }

    private worksContextSource(): WorksContextSource | undefined {
        if (this.deps.spec.type !== 'project' && this.deps.spec.type !== 'task' && this.deps.spec.type !== 'worker') {
            return undefined;
        }
        // worker 房没有租约（没领到 Work）→ 不投这节（不造一份空的冒充）
        if (this.deps.spec.type === 'worker' && this.workerWorkId === null) return undefined;
        return this.worksContextCache;
    }

    /** 是不是 worker 房（执行者会话） */
    private isWorkerSession(): boolean {
        return this.deps.spec.type === 'worker';
    }

    /**
     * ⚠️ **缓存前缀契约（严肃）**：本方法 = 会话级 system 快照的恢复/落盘入口（`context_state`：
     * system 信封 + 变量树 cursor + tools 指纹）。同段必须逐字复用旧 system（重启也不重渲染）；
     * help 段变了才重建；tools 指纹变了 → `syncTools` → 不可控换段（强制 0 轮 + 八维自查）。
     * 改这里 = 改计费（命中/未命中实测 ≈18× 价差）——改前先跑 context-snapshot /
     * context-prefix-stability 及 `context/tests/{snapshot,session}.test.ts`。
     *
     * 某个成员的上下文会话；没有 cwd 的房间不建（与工具同判据）
     */
    private async contextSessionOf(bot: Bot): Promise<ContextSession> {
        const existing = this.contexts.get(bot.id);
        if (existing !== undefined) return existing;
        const cwd = this.cwdNow();
        if (cwd === undefined) throw new Error('contextOf: 房间没有 cwd');
        const journal = this.deps.store.sessionJournal(bot.id);
        const persisted = await journal.loadContextState?.();
        await this.refreshContextData();
        if (persisted?.toolsHash !== undefined) this.knownToolsHash.set(bot.id, persisted.toolsHash);
        if (persisted?.toolsDigest !== undefined) this.knownToolsDigest.set(bot.id, persisted.toolsDigest);
        if (persisted?.resets !== undefined) {
            this.segmentResets.set(bot.id, [...persisted.resets]);
        } else {
            this.segmentResets.set(bot.id, []);
        }
        if (persisted?.requestDigest !== undefined) this.lastRequestDigest.set(bot.id, persisted.requestDigest);
        if (persisted?.sentModelSig !== undefined) this.sentModelSigs.set(bot.id, persisted.sentModelSig);
        const presentation = this.desiredPresentation();
        const ctx = createChatContext({
            spec: this.deps.spec,
            cwd,
            cwdInfo: () => this.cwdInfoNow(),
            presentation,
            ...(persisted === undefined
                ? {}
                : {
                      initialSnapshot: persisted.snapshot,
                      initialSystem: persisted.system,
                      ...(persisted.presentation === undefined ? {} : { initialPresentation: persisted.presentation }),
                      ...(persisted.helpSig === undefined ? {} : { initialHelpSig: persisted.helpSig }),
                      ...(persisted.initialUser === undefined ? {} : { initialUser: persisted.initialUser }),
                  }),
            // 身份（人物名 + 行为指令）→ vars.identity（u28：从 system 顶层搬回模版节，现取）
            identity: () => {
                const current = this.botsCache.find((item) => item.id === bot.id);
                return current === undefined ? undefined : { name: current.name, persona: current.persona };
            },
            // 项目目录 / 专属目录（##213/214）：任务房取自己快照好的 data
            dirs: dirsOfChat({ spec: this.deps.spec }),
            // code API 清单（api 单元）：来自 codeHost 的契约清单（`apiHelpOf(diyApi)`）——
            // 与 run_code 里的 `apiHelp()` 同一份，契约一变自动跟（不写死方法名）
            ...(this.deps.code === undefined ? {} : { apiHelp: () => this.deps.code?.(bot.id)?.apiHelp }),
            ...(this.deps.home === undefined ? {} : { home: this.deps.home }),
            ...(this.deps.skillsRoot === undefined ? {} : { skillsRoot: this.deps.skillsRoot }),
            ...(this.deps.customDirs === undefined ? {} : { customDirs: this.deps.customDirs }),
            mounts: this.mounts,
            journal: () => this.journalContextCache,
            journalWriter: (writer) => this.journalWriterLabel(writer),
            ...(this.deps.spec.type === 'task' || this.deps.spec.type === 'project' || this.deps.spec.type === 'worker'
                ? { works: () => this.worksContextSource() }
                : {}),
            members: () => {
                const bot = this.bot();
                return bot === undefined ? [] : [{ id: bot.id, name: bot.name, key: bot.name, main: true }];
            },
            // 任务上下文扩展（上层贡献者，如委派的 parent / children）
            ...(this.deps.taskExtensions === undefined
                ? {}
                : { taskExtensions: () => this.deps.taskExtensions?.(this.deps.spec.id) }),
            /**
             * 自量：取数在 `TurnEngine`（只有它同时知道「上一步多大」与「本轮花了多少」）。
             *
             * 用 `get()` 延迟到**每步现算**（不是开段时算一次）—— 它是唯一每步都变的单元。
             * 建段那一刻 session 还不存在（本方法由 `sessionOf` 先调），所以 `open()`
             * 拿到的 `self` 天然缺席 ⇒ system 快照里不会冻结一个马上过期的值，
             * 它只会以 user 增量出现。这条不能改成「先建 session 再开段」：那会把一份
             * 上一步的窗口占用写进 system，之后每一步都要发一条增量去纠正它。
             */
            self: () => this.engineOf(bot.id)?.selfValue(),
            // 2026-12-27（u13）：静态段已是普通 provider（改了走 updates，不再换段）
            toolsHint: () => (this.hasTools ? this.toolsHint(bot.id) : undefined),
            systemNote: () => (a2uiModeFromEnv() === 'composer' ? A2UI_COMPOSER_SYSTEM_NOTE : undefined),
        });
        ctx.open();
        this.contexts.set(bot.id, ctx);
        for (const signal of this.pendingContextSignals.splice(0)) ctx.signal(signal);
        if (!this.knownToolsHash.has(bot.id)) {
            this.knownToolsHash.set(bot.id, toolsFingerprintOf(canonicalToolsOf(this.toolsFor(bot.id))));
            // 只在同时缺 hash 时补摘要（新房间）；有旧 hash 没旧摘要（升级前的老盘）= 不知道谁变了，
            // 留给失配时退回裸 `tools-changed`（不把现有工具当成「旧值」去比）
            const digest = toolsDigestOf(canonicalToolsOf(this.toolsFor(bot.id)));
            if (digest !== undefined) this.knownToolsDigest.set(bot.id, digest);
        }
        /*
         * 重启/切策略后的前缀漂移检测（不可控）：
         *   · 呈现策略变了（配置 / 混沌注入切换）→ strategy-changed；
         *   · help 指纹变了 → help-changed。
         * 两者都会让旧前缀不可命中 —— 记下 pending 原因，等 sessionOf 建出引擎
         * 后通过 noteUncontrolledChange 走「自动压缩（0 轮 + 八维自查）+ known reset」。
         */
        if (persisted !== undefined) {
            const prevWire = persisted.snapshot?.tree.wireVersion;
            if (prevWire !== undefined && prevWire !== ctx.snapshot?.tree.wireVersion) {
                // 编码换版（WIRE_ENCODING 变）→ 段首必然重建：登记 known reset，别给预检判成 unexpected
                this.pendingResetKind.set(bot.id, {
                    kind: 'uncontrolled-change',
                    detail: `wire-version-changed（${prevWire} → ${ctx.snapshot?.tree.wireVersion ?? '?'}）`,
                });
            } else if (persisted.presentation !== undefined && persisted.presentation !== ctx.presentation) {
                this.pendingResetKind.set(bot.id, {
                    kind: 'strategy-changed',
                    detail: `${persisted.presentation} → ${ctx.presentation}`,
                });
            }
        }
        await this.persistContextState(bot.id, ctx, false);
        return ctx;
    }

    /** 当前想要用的呈现策略（混沌注入优先；否则配置；缺省 envelope-in-system） */
    private desiredPresentation(): PresentationStrategy {
        return (
            this.deps.contextFaults?.strategy() ?? this.deps.presentationStrategy?.() ?? DEFAULT_PRESENTATION_STRATEGY
        );
    }

    /** 落盘会话级上下文快照（system 信封 + cursor + tools 指纹 + 呈现/换段语义）；`updateToolsHash` = 刚真发过一轮 */
    private persistContextState(botId: string, ctx: ContextSession, updateToolsHash: boolean): Promise<void> {
        const snapshot = ctx.snapshot;
        if (snapshot === null) return Promise.resolve();
        // 策略 all-in-first-user 下 system 为空，但 initialUser 有内容 —— 不应因此跳过落盘
        if (ctx.system === '' && ctx.initialUser === null) return Promise.resolve();
        if (updateToolsHash) {
            this.knownToolsHash.set(
                botId,
                this.engineOf(botId)?.toolsFingerprint() ?? toolsFingerprintOf(canonicalToolsOf(this.toolsFor(botId))),
            );
            const digest = this.engineOf(botId)?.toolsDigest() ?? toolsDigestOf(canonicalToolsOf(this.toolsFor(botId)));
            if (digest !== undefined) this.knownToolsDigest.set(botId, digest);
        }
        const toolsHash = this.knownToolsHash.get(botId);
        const toolsDigest = this.knownToolsDigest.get(botId);
        const resets = this.segmentResets.get(botId) ?? [];
        const requestDigest = this.lastRequestDigest.get(botId);
        const sentModelSig = this.engineOf(botId)?.lastSentModelSigOf() ?? this.sentModelSigs.get(botId);
        if (sentModelSig !== undefined) this.sentModelSigs.set(botId, sentModelSig);
        const saved = this.deps.store.sessionJournal(botId).saveContextState?.({
            system: ctx.system,
            initialUser: ctx.initialUser,
            presentation: ctx.presentation,
            helpSig: ctx.helpSig,
            snapshot,
            ...(toolsHash === undefined ? {} : { toolsHash }),
            ...(toolsDigest === undefined ? {} : { toolsDigest }),
            ...(resets.length === 0 ? {} : { resets: resets.slice(-20) }),
            ...(requestDigest === undefined ? {} : { requestDigest }),
            ...(sentModelSig === undefined ? {} : { sentModelSig }),
        });
        return Promise.resolve(saved);
    }

    /**
     * 发前预检（u10）：真 body 的摘要与上一条比，**意外破坏就抛**（请求不发出）。
     *
     * 放行条件：没有上一条 / 纯追加；或者是已知换段（上一条发出后登记了换段）。
     * 抛了不更新 `lastRequestDigest`（那份 body 确实没发出去）—— 上层换段重建后再发时，
     * 「刚登记的换段」就在白名单里了，于是放行。
     */
    private precheckRequestBody(botId: string, body: string): void {
        const prev = this.lastRequestDigest.get(botId);
        if (prev === undefined) return;
        const digest = digestOfRequestBody(body);
        if (digest === undefined) return;
        const cmp = compareRequestBodyDigest(prev.digest, digest);
        const resetsSincePrev = (this.segmentResets.get(botId) ?? []).filter((r) => r.at > prev.at);
        const verdict = judgeRequestBodyBreak(cmp, { resetsSincePrev });
        if (verdict.kind === 'unexpected') throw new PrefixBreakBlockedError(verdict);
    }

    /**
     * 每请求落一条「整请求摘要」（u9）：把**真发出去的** body 算成规范化摘要，存作这个会话的上一条。
     *
     * 不是发前预检（那是 u10）：这里只负责「留下上一份」，比对在发出去之前用它比。
     * 观测是旁路 —— 解析失败 / 没有上下文会话都只是不记，绝不抛。
     */
    private noteRequestDigest(botId: string, capture: RawRequestCapture): void {
        try {
            const digest = digestOfRequestBody(capture.body);
            if (digest === undefined) return;
            const prev = this.lastRequestDigest.get(botId);
            let verdict: PersistedRequestBodyDigest['verdict'];
            if (prev !== undefined) {
                const cmp = compareRequestBodyDigest(prev.digest, digest);
                // 上一条发出之后登记的换段算「已知换段」；更早的不算（口径与花费归因的时间窗一样）
                const resetsSincePrev = (this.segmentResets.get(botId) ?? []).filter((r) => r.at > prev.at);
                verdict = judgeRequestBodyBreak(cmp, { resetsSincePrev });
            }
            this.lastRequestDigest.set(botId, {
                at: capture.at,
                digest,
                ...(verdict === undefined ? {} : { verdict }),
            });
            // 把判定交给引擎，随本步的 usage 落请求账（u11：花费归因直接读它）
            if (verdict !== undefined) this.engineOf(botId)?.noteRequestVerdict(verdict);
            const ctx = this.contexts.get(botId);
            if (ctx !== undefined) void this.persistContextState(botId, ctx, false);
        } catch {
            /* 观测是旁路：永不抛 */
        }
    }

    /** 换段：压缩 / 不可控变更 / help 变 / 策略切换 / 清零 —— 唯一入口；记得语义（known reset） */
    private async resetContextSegment(
        botId: string,
        reason: { kind: SegmentResetKind; detail?: string } = { kind: 'compact' },
    ): Promise<void> {
        const ctx = this.contexts.get(botId);
        if (ctx === undefined) return;
        await this.refreshContextData();
        ctx.reset();
        ctx.open();
        this.pushSegmentReset(botId, reason);
        await this.persistContextState(botId, ctx, true);
    }

    /** 只记一条换段语义（**不**动 ContextSession）—— 换段已由读侧自己完成时用 */
    private pushSegmentReset(botId: string, reason: { kind: SegmentResetKind; detail?: string }): void {
        const list = this.segmentResets.get(botId) ?? [];
        list.push({
            at: this.deps.now?.() ?? Date.now(),
            kind: reason.kind,
            ...(reason.detail === undefined ? {} : { detail: reason.detail }),
        });
        this.segmentResets.set(botId, list.slice(-20));
    }

    /**
     * 载入时 legacy 升级把「已是信封」的老条目透传（不再包 system:legacy）→ 相对上次请求
     * 字节变了，是一次**已发现的换段**（#141 / #137 判：known-reset `legacy-unwrap`，不是 bug）。
     *
     * 不走 resetContextSegment：那会 ctx.reset()，而字节已经在变，再 reset 雪上加霜。
     * 每次 load 只记一次；resets 里已有 detail='legacy-unwrap' 就不重复加。
     */
    private recordLegacyUnwrapReset(botId: string): void {
        const list = this.segmentResets.get(botId) ?? [];
        if (list.some((r) => r.detail === 'legacy-unwrap')) return;
        this.pushSegmentReset(botId, { kind: 'reset', detail: 'legacy-unwrap' });
        const ctx = this.contexts.get(botId);
        if (ctx !== undefined) void this.persistContextState(botId, ctx, false);
    }

    /** tools 定义指纹变了 → 告诉 session（下一轮轮首自动压缩换段） */
    private syncTools(botId: string, session: TurnEngine, tools: ToolSet | undefined): void {
        session.setTools(tools);
        // 指纹取的是 setTools 规范化后的那份（顺序 = 真发给模型的顺序）
        const current = session.toolsFingerprint();
        const known = this.knownToolsHash.get(botId);
        if (known === undefined) {
            this.knownToolsHash.set(botId, current);
            const digest = session.toolsDigest();
            if (digest !== undefined) this.knownToolsDigest.set(botId, digest);
            return;
        }
        if (known !== current) {
            // 说清楚「哪个工具变了」：2026-12-21 的一天 5 次自动压缩只留了 `tools-changed` 四个字，
            // 事后分不清是 canonicalToolsOf 非确定还是部署换了工具定义（查证是后者）。
            // 没有上次的逐工具摘要（老盘）：不知道谁变了 → 只报 `tools-changed`（不把全部工具报成「新增」）
            const prevDigest = this.knownToolsDigest.get(botId);
            const nextDigest = session.toolsDigest();
            const diff =
                prevDigest === undefined || nextDigest === undefined
                    ? ''
                    : describeToolsDiff(diffToolsDigest(prevDigest, nextDigest));
            const detail = diff === '' ? 'tools-changed' : `tools-changed（${diff}）`;
            const prevPending = this.pendingResetKind.get(botId);
            // 同一段 pending 里重复 syncTools（每轮拿到 session 都对齐一次）不重复拼——判重再拼
            const merged =
                prevPending?.detail === undefined
                    ? detail
                    : prevPending.detail.includes(detail)
                      ? prevPending.detail
                      : `${prevPending.detail} + ${detail}`;
            this.pendingResetKind.set(botId, {
                kind: prevPending?.kind ?? 'uncontrolled-change',
                detail: merged,
            });
            session.noteUncontrolledChange(
                `工具定义变了${diff === '' ? '' : `（${diff}）`}（AI SDK 拼进请求前缀，写不进 user 增量）`,
            );
        }
    }

    /** 把 pendingResetKind（重启/切策略/tools 漂移）的语义交给引擎 → 下一轮轮首自动压缩换段 */
    private applyPendingDrift(botId: string, session: TurnEngine): void {
        const pending = this.pendingResetKind.get(botId);
        if (pending === undefined) return;
        session.noteUncontrolledChange(pending.detail ?? pending.kind, 'bot-runtime');
    }

    /**
     * 运行时故障注入（混沌面板 / 测试）：
     *   · 呈现策略切了 → `ctx.setPresentation` + 记 strategy-changed + 告知引擎（下一轮压缩换段）；
     *   · `contextFaults.take()` → 按剧本记一个 known 换段原因。
     */
    private applyRuntimeFaults(botId: string, session: TurnEngine): void {
        const ctx = this.contexts.get(botId);
        if (ctx !== undefined) {
            const want = this.desiredPresentation();
            if (ctx.presentation !== want) {
                const from = ctx.presentation;
                ctx.setPresentation(want);
                this.pendingResetKind.set(botId, { kind: 'strategy-changed', detail: `${from} → ${want}` });
                session.noteUncontrolledChange(`呈现策略切换：${from} → ${want}`);
            }
        }
        const action = this.deps.contextFaults?.take(botId) ?? null;
        if (action !== null) {
            this.pendingResetKind.set(botId, { kind: action.kind, detail: action.detail });
            session.noteUncontrolledChange(action.detail);
        }
    }

    /** 取/建某个成员的 session；新建时回放公共日志（后加入的成员也能读到此前结论） */
    private async sessionOf(bot: Bot): Promise<TurnEngine> {
        // 外部工具（MCP）后台连接完成前先别定工具集：否则重启后第一次唤醒记下「缺 MCP」的指纹，
        // 连接完成再变「新增 mcp__…」→ 每次更新都 tools-changed + 全清上下文。
        if (this.deps.waitForToolsReady !== undefined) await this.deps.waitForToolsReady();
        let session = this.engineOf(bot.id);
        if (session !== undefined) {
            // 工具不是「构造那一刻的事实」（`run_code` 的 client 晚于 actor 就绪）：
            // 每次取 session 都对齐一次，别让先算出的那份定格
            this.syncTools(bot.id, session, this.toolsFor(bot.id));
            this.applyRuntimeFaults(bot.id, session);
            this.applyPendingDrift(bot.id, session);
            return session;
        }

        const journal = this.deps.store.sessionJournal(bot.id);
        // 唯一真源：`.jsonl` 增量日志（旧 `session_state` / `.json` 已在 openStore 时迁完并退役）。
        const saved = await journal.load();
        if (saved !== undefined) this.turnSeq = Math.max(this.turnSeq, saved.turn);
        const context = this.cwdNow() === undefined ? null : await this.contextSessionOf(bot);
        const tools = this.toolsFor(bot.id);
        session = new TurnEngine({
            stallRetryBackoffMs: BASE_BACKOFF_MS,
            maxRetries: MAX_RETRIES,
            maxSteps: DEFAULT_MAX_STEPS,
            bot,
            pricing: this.deps.pricing,
            providerStrategies: this.deps.providerStrategies,
            // 这份 session 现在服务哪个房间：`(房间, seq)` 才是条目的唯一标识
            chatId: this.id,
            modelKey: bot.modelKey,
            ...(this.sentModelSigs.get(bot.id) === undefined
                ? {}
                : { lastSentModelSig: this.sentModelSigs.get(bot.id) }),
            allocateTurn: () => this.newTurn(bot.id),
            ...(saved === undefined ? {} : { seed: () => saved }),
            journal,
            // 失败轮留 case（`agent.ts` 不再静态引 case-capture，由宿主注入）；写点在这里
            onFailureCase: (captured) => {
                captureCase(modelHome(), captured);
            },
            ...(this.deps.appVersion === undefined ? {} : { appVersion: this.deps.appVersion }),
            // 续跑：同一个 turnId 崩溃前已经花掉的量（journal 里那些 `usage` 记录还在）。
            // 不叠加的话，recover 重投会把结算行 upsert 成「只剩续跑这次」，旧钱只活在 journal 里。
            resumeUsage: (_turnId) => {
                // 按 bot 取：崩溃轮的 turnId 与新轮不同（#904），用 turnId 匹配等于永远取不到
                const spend = this.resumeSpend.get(bot.id);
                // 取走即删：同一 turnId 只会续跑一次；删掉后下一轮若再问到，就说明不是续跑。
                if (spend !== undefined) this.resumeSpend.delete(bot.id);
                return spend;
            },
            ...(this.deps.run === undefined ? {} : { run: this.deps.run }),
            ...(this.deps.compactor === undefined ? {} : { compactor: this.deps.compactor }),
            ...(this.deps.decorateFetch === undefined ? {} : { decorateFetch: this.deps.decorateFetch }),
            // raw 请求体旁路：先记「整请求摘要」（u9，总是记），再交给宿主的 raw 落盘（若有）
            onRawRequest: (capture) => {
                this.noteRequestDigest(bot.id, capture);
                this.deps.onRawRequest?.(capture);
            },
            // 发前预检（u10）：真 body 与上一条摘要比 —— 意外破坏就抛（请求不发出）
            onBeforeRequest: (body) => this.precheckRequestBody(bot.id, body),
            ...(this.deps.budget === undefined ? {} : { budget: this.deps.budget }),
            ...(this.deps.compactSettings === undefined ? {} : { compactSettings: this.deps.compactSettings }),
            ...(this.deps.cacheTtlMsOf === undefined ? {} : { cacheTtlMsOf: this.deps.cacheTtlMsOf }),
            ...(this.deps.cacheTtlFactsOf === undefined ? {} : { cacheTtlFactsOf: this.deps.cacheTtlFactsOf }),
            ...(this.deps.cacheCompactMinTokens === undefined
                ? {}
                : { cacheCompactMinTokens: this.deps.cacheCompactMinTokens }),
            ...(this.deps.windowTokens === undefined ? {} : { windowTokens: this.deps.windowTokens }),
            ...(this.deps.maxSteps === undefined ? {} : { maxSteps: this.deps.maxSteps }),
            ...(this.deps.stopWhen === undefined ? {} : { stopWhen: this.deps.stopWhen }),
            ...(this.deps.toolHardTimeoutMs === undefined
                ? {}
                : { toolHardTimeoutMs: this.deps.toolHardTimeoutMs }),
            ...(tools === undefined ? {} : { tools }),
            ...(context === null
                ? {}
                : {
                      // 用动态取（策略切换 / 换段后 contexts 里的对象 / 策略会变）
                      systemContext: (purpose) => {
                          const ctx = this.contexts.get(bot.id) ?? context;
                          const base = ctx.system;
                          // 只在本真发请求（'request'）时消费一次性注入；估算（compactEstimate / 面板刷新）纯读
                          // —— 否则打开 ContextPanel 就把 undetected-break 吃掉了，下一次真请求啥也看不到。
                          const brk =
                              purpose === 'request' && this.deps.contextFaults?.takeUndetectedBreak(bot.id) === true;
                          return brk ? `${base}\n# chaos: undetected-prefix-break` : base;
                      },
                      initialUserContext: () => (this.contexts.get(bot.id) ?? context).initialUser,
                      takeDelta: async () => {
                          // 上下文 provider 是同步的：先把库读（日志 / 账本）刷新进缓存，再算这一步增量
                          await this.refreshContextData();
                          return (this.contexts.get(bot.id) ?? context).step().user;
                      },
                      commitDelta: async () => {
                          const ctx = this.contexts.get(bot.id) ?? context;
                          ctx.commit();
                          await this.persistContextState(bot.id, ctx, true);
                      },
                      onSegmentReset: async (reason) => {
                          // 先让事件链上排着的 compact 处理跑完（它会把上下文重置 + 记 'compact'），
                          // 再记本次真正的换段原因（uncontrolled-change / strategy-changed / tools-changed）
                          await this.eventChain;
                          const pending = this.pendingResetKind.get(bot.id);
                          this.pendingResetKind.delete(bot.id);
                          // 普通压缩（引擎传 COMPACT_SEGMENT_REASON）：上面的事件链已换完段并登记，不再重置一遍
                          if (pending === undefined && reason === COMPACT_SEGMENT_REASON) return;
                          // 换模型换段（u32）：引擎传 `model-changed：<from> → <to>` —— 记成显性 kind
                          if (pending === undefined && reason.startsWith('model-changed')) {
                              const detail = reason.replace(/^model-changed[：:\s]*/, '');
                              await this.resetContextSegment(bot.id, {
                                  kind: 'model-changed',
                                  ...(detail === '' ? {} : { detail }),
                              });
                              return;
                          }
                          // 没预定原因（如预检未过的 0 轮换段）就把传进来的那句话写成 detail
                          await this.resetContextSegment(
                              bot.id,
                              pending ?? { kind: 'uncontrolled-change', detail: reason },
                          );
                      },
                  }),
            ...(this.readAttachment === undefined ? {} : { readAttachment: this.readAttachment }),
            ...(this.output === undefined ? {} : { chatId: this.id, output: this.output }),
            hasVision: this.hasVision,
            ...(this.attachmentPath === undefined ? {} : { attachmentPath: this.attachmentPath }),
        });
        // #141：载入时 legacy 升级透传了「已是信封」的老条目 ≥1 条 → 记一条 known-reset（legacy-unwrap）
        if (session.legacyUnwrapCount > 0) this.recordLegacyUnwrapReset(bot.id);
        this.syncTools(bot.id, session, tools);
        this.applyRuntimeFaults(bot.id, session);
        this.applyPendingDrift(bot.id, session);
        // 房间订阅 session 的输出：编号、落库、广播都在这一侧
        session.subscribe((event) => this.onSessionEvent(bot, event));

        /*
         * 回放水位：**只认这个房间自己的那个**（2026-12-09）。
         *
         * 以前是单个数字（跨房共用一个），于是 A 房读到 39 之后，B 房的 1~24 全被判成
         * 「已经读过」—— 回放直接跳过，那些条目永远进不了上下文（人说的话就是这么丢的）。
         *
         * 没有快照（后加入的成员 / 老库没有这个房间的记录）→ 从 0 全量回放：
         * 宁可重复也不能少（这条判据从 2026-11-28 起一直是这样）。
         */
        // 老快照的单值水位（房间未知）→ 落到当前房间上（单房间 bot 保持原语义）
        const from = saved?.logSeqs[this.id] ?? saved?.logSeqs[''] ?? 0;
        for (const entry of this.log.since(from)) session.ingest(entry);
        this.session = { key: bot.id, engine: session };
        return session;
    }

    /**
     * session 的唯一出口：序号与持久化都在这里补齐。
     */
    private onSessionEvent(bot: Bot, event: SessionEvent): void {
        /*
         * 心跳：**每一个** session 出口事件都算一次「这个 bot 还在动」（##46）。
         *
         * 放在这里而不是各 case 里，是因为判死的维一要求是「不漏任何一类活动」：
         * 漏一类就是一个新的误判（条目漏了 → 只跑工具的死；turn.start 漏了 →
         * 刚开跑就被判）。单一入口 = 不会漏；来源拆分集中在 `activitySourceOf`。
         */
        const activity = activitySourceOf(event);
        if (activity !== undefined) {
            touchActivity(
                this.id,
                bot.id,
                activity.source,
                activity.detail === undefined ? {} : { detail: activity.detail },
            );
        }
        switch (event.type) {
            case 'item': {
                const order = this.orderOf.get(event.item.id) ?? this.nextOrder();
                this.orderOf.set(event.item.id, order);
                const item: Item = { ...event.item, order };
                // 先记账再广播：ask 工具的执行体在同一个工具调用的**后面**才跑，
                // 那时 `tool-${callId}` → turnId 必须已经在这里了。
                //
                // 这张表**不恢复**（`orderOf` / `persisted` 同样）：它只需要活到本次调用结束，
                // 进程重启后不会有“拿一个上次的工具条目去问 turnId”的路径。
                // 代价是三张只增不减的 Map —— 长跑房间要清账时一起清。
                if (item.type === 'tool') this.turnOfTool.set(item.id, item.turnId);
                this.deps.emit({ kind: 'item', item });
                if ((item.status === 'done' || item.status === 'failed') && !this.persisted.has(item.id)) {
                    this.persisted.add(item.id);
                    // 事件回调是同步的：交给串行链异步落库（顺序与事件一致）
                    this.chainEvent(`条目落库失败 ${item.id}`, () => this.deps.store.appendItem(this.id, item));
                }
                return;
            }
            case 'busy': {
                // 只通知「在跑名单可能变了」；名单本身问 session 要（不再维护副本）
                this.syncRunning();
                return;
            }
            case 'delivery': {
                this.chainEvent(`投递状态落库失败 ${event.messageId}`, async () => {
                    const delivery = await this.deps.store.setDelivery({
                        chatId: this.id,
                        messageId: event.messageId,
                        botId: bot.id,
                        state: event.state,
                        ...(event.note === undefined ? {} : { note: event.note }),
                        // 排队时绑的轮已收尾 → engine 开了新轮并改绑：投递行跟着换，
                        // 否则恢复侧按旧 turnId 对 openTurns / closedTurnId 会把这条当成已跑完
                        ...(event.turn === undefined ? {} : { turn: event.turn.turn, turnId: event.turn.turnId }),
                    });
                    this.deps.emit({ kind: 'delivery', delivery });
                });
                return;
            }
            case 'turn.start':
                this.deps.emit({
                    kind: 'turn.start',
                    botId: bot.id,
                    turnId: event.turn.turnId,
                    startedAt: event.startedAt,
                });
                // 新的一轮 **不** 再把未结提问判过期（2026-12-18 用户：用户发言 / job 等系统消息都不该冲掉未结
                // 提问）；失效只靠用户作答/撤回、agent 自己 ask_cancel / 重问取代、容器关闭。
                // 落一行「这一轮开了、还没收尾」：进程若在这里被杀，磁盘上就留得住这个事实
                // （`completed` / `interrupted` 不产条目，靠 items 是看不出「开始过」的）。
                this.chainEvent(`openTurn 失败 ${event.turn.turnId}`, () =>
                    this.deps.store.openTurn(this.id, {
                        botId: bot.id,
                        turn: event.turn.turn,
                        turnId: event.turn.turnId,
                        at: this.deps.now?.() ?? Date.now(),
                    }),
                );
                return;
            case 'usage':
                // 一步的用量与金额：**只广播、不落库**（持久的那一份已经在 session 侧同步写进 journal）。
                // 广播的作用是「轮次没跑完就能看见花费在涨」——刷新后由结算行 + journal 重放补齐。
                this.deps.emit({
                    kind: 'turn.usage',
                    botId: bot.id,
                    turnId: event.turnId,
                    step: event.step,
                    modelKey: event.modelKey,
                    usage: event.usage,
                    ...(event.cost === undefined ? {} : { cost: event.cost }),
                    running: event.running,
                    ...(event.kind === undefined ? {} : { source: event.kind }),
                });
                return;
            case 'retry':
                // 「第 2/5 次重试 · 上游限流 · 4s 后」——**只广播、不落库**（与 progress 同纪律：
                // 过程不上墙）。成功之后什么都不留；失败时结算行 + 错误卡负责说清发生过什么。
                this.deps.emit({
                    kind: 'retry',
                    botId: bot.id,
                    turnId: event.turnId,
                    ...event.retry,
                });
                return;
            case 'progress':
                // 即时事实只广播、不落库：刷新后它本来也会被新的 tick 重新刷回来（turn 还在跑），
                // 而"卡过"这件事的持久说法在 notice 条目里（end-reason.ts 的 progressNotice）。
                this.deps.emit({
                    kind: 'progress',
                    botId: bot.id,
                    turnId: event.turnId,
                    awaiting: event.awaiting,
                    step: event.step,
                    ...(event.toolStartedAt === undefined ? {} : { toolStartedAt: event.toolStartedAt }),
                    idleMs: event.idleMs,
                    alive: event.alive,
                    stage: event.stage,
                });
                return;
            case 'turn.end': {
                // 事件回调是同步的；后面的落库 / 发结论排进串行链（顺序保持）
                this.chainEvent('turn.end 收尾失败', () => this.finishTurnEvent(bot, event));
                return;
            }
            case 'compact':
                this.chainEvent('compact 换段失败', () => this.handleCompactEvent(bot, event));
                return;
            case 'error':
                this.deps.emit({ kind: 'error', message: event.message });
                return;
        }
    }

    /** `turn.end` 的落库 + 结论文切换（异步夹在事件回调里；顺序：结算 -> 销标记 -> 发结论） */
    private async finishTurnEvent(bot: Bot, event: Extract<SessionEvent, { type: 'turn.end' }>): Promise<void> {
        {
            // 「这一轮是怎么停的」广播给客户端（消息页脚 / 结算行用它）。放在落库/发结论之前：
            // 页脚比快照早到一点没影响，但顺序上它属于这一轮自己的事实。
            //
            // 起止时刻与用量一起带：结算行要写「耗时 + 结束于 + tokens」，而这三个数
            // 只有运行侧知道（前端自己估会与消息头的开始时刻对不上）。
            const { result } = event;
            const turnCalls = result.endReason.toolCalls;
            this.deps.emit({
                kind: 'turn.end',
                botId: bot.id,
                turnId: result.turnId,
                reason: result.endReason,
                ...(result.startedAt === undefined ? {} : { startedAt: result.startedAt }),
                ...(result.endedAt === undefined ? {} : { endedAt: result.endedAt }),
                ...(result.usage === undefined ? {} : { usage: result.usage }),
                ...(result.cost === undefined ? {} : { cost: result.cost }),
                ...(result.pricing === undefined ? {} : { pricing: result.pricing }),
                ...(turnCalls === undefined ? {} : { toolCalls: turnCalls }),
                ...(result.retries === undefined ? {} : { retries: result.retries }),
            });
            // 结算事实**落盘**：`turn.end` 只是广播，刷新后就没了 —— 不存这一行的话
            // 历史轮次底下那条结算行（耗时 / tokens / 步数 / 工具次数）永远画不出来。
            // `endedAt` 理论上一定有（session 在 finally 里补）；真没有就用现在 + 让
            // `startedAt` 缺省 —— 宁可少一个数，不要拿假时刻冒充。
            await this.deps.store.saveSettlement(this.id, {
                botId: bot.id,
                turnId: result.turnId,
                turn: result.turn,
                ...(result.startedAt === undefined ? {} : { startedAt: result.startedAt }),
                endedAt: result.endedAt ?? Date.now(),
                ...(result.usage === undefined ? {} : { usage: result.usage }),
                // 实际用的模型：**无条件下沉**（不跟在 usage / pricing 后面）——
                // 报错与被中断的轮次没有用量，而那些恰好是最该查「它用的什么模型」的
                // （2026-12-05 实测：98 次请求一个模型名都没落库，只能去 grep 日志）。
                ...(result.modelKey === undefined ? {} : { modelKey: result.modelKey }),
                ...(result.cost === undefined ? {} : { cost: result.cost }),
                ...(result.pricing === undefined ? {} : { pricing: result.pricing }),
                ...(result.endReason.toolCalls === undefined ? {} : { toolCalls: result.endReason.toolCalls }),
                ...(result.retries === undefined ? {} : { retries: result.retries }),
                reason: result.endReason,
            });
            // 快照落了才算收尾：销掉「开了没收尾」的标记再发结论
            await this.deps.store.closeTurn(this.id, bot.id);
            // 这一轮带着「中断」事实却跑到收尾了 = 那条事实是重启时的误报（重启后按原 turn 号
            // 续跑，见 reportOpenTurns），而续跑完成不产条目 —— 不撤掉它就是这一轮的最后一条
            // 轮级事实，bot 会被永久显示成「中断」。真中断的轮根本走不到这里（进程已死）。
            // 靠 items_interrupted 部分索引，没误报的轮就是一次空查。
            await this.deps.store.deleteInterruptedFacts(this.id, event.result.turnId, bot.id);
            await this.publishConclusion(bot, event.result);
        }
    }

    /** `compact` 事件：换段（重建 system + cursor）+ 自动压缩结论卡 */
    private async handleCompactEvent(bot: Bot, event: Extract<SessionEvent, { type: 'compact' }>): Promise<void> {
        // 压缩 = 换段：旧 system 快照与新折叠历史不再配套，重建当前全量 system + cursor
        await this.resetContextSegment(bot.id, {
            kind: 'compact',
            detail: `${event.event.origin}${event.event.dropped > 0 ? ` dropped=${String(event.event.dropped)}` : ''}`,
        });
        this.deps.onCompact?.(bot, event.event);
        /*
         * 自动压缩（轮首水位 / 超窗自救）也落一张结论卡 —— 与手动同一条卡（2026-12-12 用户裁）。
         *
         * 以前自动压完只在「执行」面板留一行 span：历史被丢这件事在对话里完全看不见。
         * 手动那条走 compress 工具，它自己会落卡（`appendCompactResult`）——这里只在
         * `origin === 'auto'` 时补，不会重复。`dropped === 0` 的跳过不落卡。
         */
        if (event.event.origin === 'auto' && event.event.dropped > 0) {
            const instruction =
                event.event.summarized !== true
                    ? selfcheckInstruction(event.event.budget.keepTurns, event.event.dropped, this.id, {
                          ...(event.event.position === undefined ? {} : { position: event.event.position }),
                      })
                    : undefined;
            await this.appendCompactResult(
                bot.id,
                event.event,
                event.event.budget.keepTurns,
                { turn: event.event.turn, turnId: event.event.turnId },
                { ...(instruction === undefined ? {} : { instruction }) },
            );
        }
    }

    /**
     * 结论对应的那条 item（`scope: 'trace'`，见 {@link publishConclusion} 的说明）。
     *
     * id 形如 `c-<turnId>-<botId>`：**幂等** —— 同一轮同一个 bot 的结论只会有一条，
     * 崩溃恢复 / 重复发布不会积出两条（存量回填迁移也用同一个构造规则，见
     * `packages/migration` 的 `conclusion-items`）。
     */
    private async conclusionItem(
        bot: Bot,
        name: string,
        result: { turn: number; turnId: string; text: string },
        at: number,
    ): Promise<Item> {
        const seq = (await this.deps.store.seqOf(this.id)) + 1;
        return {
            id: `c-${result.turnId}-${bot.id}`,
            seq,
            order: this.nextOrder(),
            turn: result.turn,
            turnId: result.turnId,
            at,
            status: 'done',
            // **不给 author**：有 author 就等于「这是它说的话」，UI 会把它并进 bot 的回复段
            // （chat-core/timeline.ts 的判据），于是同一段话显示两遍。
            // 归属写在 source 里，读的人仍然知道是谁的结论。
            type: 'chat',
            source: { kind: 'bot', botId: bot.id, label: name },
            scope: 'trace',
            target: { how: 'explicit', recipients: [] },
            data: { text: result.text },
        };
    }

    /**
     * 结论进公共日志，并复制给其他 session —— 不唤醒任何人。
     * 唯一例外：结论里显式 @ 了某个 bot（单人），那是点名。
     */
    private async publishConclusion(
        bot: Bot,
        result: { turn: number; turnId: string; text: string; failed: boolean; endReason: TurnEndReason },
    ): Promise<void> {
        // 只有真正说完的一轮才算"这个 bot 的公开立场"：半句被截断的、失败的、未知停下的话
        // 发进公共日志就是在房间里传播错误信息（判据在 end-reason.ts `publishable`）。
        if (result.failed || result.text === '' || !publishable(result.endReason)) return;

        // 名字取**当前**的（deps.bots 实时读）：传进来的 bot 是 session 建好时的快照，
        // 角色改名后它会一直以旧名署名。
        const name = this.botWithId(bot.id)?.name ?? bot.name;
        /*
         * 结论**同时**落一条 item（2026-12-09，storage-convergence 第 1 步）。
         *
         * 为什么：`room_entries` 要降级成派生视图，而 `say` 能从 entity_items 100% 重建、
         * 结论不能 —— 实测 2096 条里 856 条在 items 里连一个 `msg-*` 段都没有
         * （2026-11-28 之前的老数据），其余也不是逐字相等（续写轮 / 中途插话会把
         * assistant 文本切成多段，拼出来与最终发布那版不同）。
         * 不补这条 item，删表就等于丢这些结论。
         *
         * 为什么 `scope: 'trace'`（只留档）：这条 item 目前**不承担任何投递**
         * —— 别人读结论仍走 room_entries（`session.ingest(entry)`）。
         * 给它 chat / ui 会让界面把同一段话显示两遍（流式各段已经在时间线上了）。
         * 等第 1b 步读端改成「从 items 派生」时，它才转正。
         */
        // 条目与 item 用**同一个时刻**（派生要能逐条对上，见 appendEntry 的说明）
        const at = this.deps.now?.() ?? Date.now();
        await this.deps.store.appendItem(this.id, await this.conclusionItem(bot, name, result, at));

        this.appendEntry(
            {
                kind: 'conclusion',
                botId: bot.id,
                name,
                color: bot.color,
                text: result.text,
                turn: result.turn,
                turnId: result.turnId,
            },
            at,
        );
    }

    /**
     * 后台作业收口：宿主把 `JobDoneEvent` 按归属串路由回来，这里给起它的成员插一条 notice 并叫醒它。
     *
     * 不负责「告诉用户作业结束了」——UI 自己看账本；这里只解决模型的记忆：它起完活就去干别的了，
     * 不叫醒就永远不会去取结果。归属串对不上（已退出的成员）= 丢弃，但**要回报 false**：
     * 账本据此把这条 run 记成「结局无人接」（盘上 `done.json` 里 `notified: false`），
     * 否则它跑完了、谁也不知道，只剩一堆没人认领的产物。
     */
    async notifyJobDone(owner: JobOwner, event: JobDoneEvent): Promise<boolean> {
        const bot = this.botWithId(owner.botId);
        if (bot === undefined) return false;
        const notice: ActivationNotice = {
            text: `[后台作业结束] ${event.text}`,
            itemText: event.text,
            notify: event.notify,
            at: this.deps.now?.() ?? Date.now(),
            source: { kind: 'job', jobId: event.run.id, botId: owner.botId },
            data: { kind: 'job-done', ...(jobNoticeOf(event.notify) === undefined ? {} : { job: jobNoticeOf(event.notify)! }) },
        };
        this.enqueueActivation(bot, notice);
        return true;
    }

    /**
     * 收一条**激活类机器通知**并预约投递（Work #331 u3）：窗口（`notifyBatchMs`）内到达的多条
     * 通知合并成**一轮一条**结构化消息（`notify.kind='batch'` + `sources[]`），而不是 N 条各起一轮。
     *
     * 为什么不再每条一投（事故：5 条旧 job 通知各触发了一整轮）：以前 `notifyJobDone` 直接
     * `newTurn` + `engine.post`，同一拍收口几个作业就开几轮。现在先攒窗口，到点一次性投。
     *
     * 单条通知保持原样（`notify` 仍是 `job-done` 等原形状），不包 `batch`；
     * 多条才包成 `batch`（来源写进 `sources[]`，机器 / 人都能看出是多来源合并）。
     */
    enqueueActivation(bot: Bot, notice: ActivationNotice): void {
        let batch = this.noticeBatches.get(bot.id);
        if (batch === undefined) {
            batch = { entries: [], timer: undefined };
            this.noticeBatches.set(bot.id, batch);
        }
        batch.entries.push(notice);
        if (this.notifyBatchMs <= 0) {
            void this.flushNoticeBatch(bot.id).catch((error: unknown) => {
                chatLog.emit({
                    severityNumber: SeverityNumber.WARN,
                    body: '激活通知批投递失败',
                    attributes: { chatId: this.id, botId: bot.id },
                    exception: error,
                });
            });
            return;
        }
        if (batch.timer !== undefined) return;
        batch.timer = setTimeout(() => {
            void this.flushNoticeBatch(bot.id).catch((error: unknown) => {
                chatLog.emit({
                    severityNumber: SeverityNumber.WARN,
                    body: '激活通知批投递失败',
                    attributes: { chatId: this.id, botId: bot.id },
                    exception: error,
                });
            });
        }, this.notifyBatchMs);
        (batch.timer as { unref?: () => void }).unref?.();
    }

    /** 把某个 bot 攒着的通知批投出去（一条结构化消息 + 一轮） */
    private async flushNoticeBatch(botId: string): Promise<void> {
        const batch = this.noticeBatches.get(botId);
        if (batch === undefined) return;
        this.noticeBatches.delete(botId);
        const entries = batch.entries;
        if (entries.length === 0) return;
        const bot = this.botWithId(botId);
        if (bot === undefined) return;
        const now = this.deps.now?.() ?? Date.now();
        const seq = (await this.deps.store.seqOf(this.id)) + 1;
        // **同一轮**：窗口期内就是同一件「叫醒它一次」的事 —— 多个通知合进同一轮（不再 N 轮）
        const turn = this.turnFor(bot.id);
        const single = entries.length === 1 ? entries[0] : undefined;
        const mergedText =
            single !== undefined
                ? (single.itemText ?? single.text)
                : `[激活通知合并 ${String(entries.length)} 条]\n${entries.map((entry, index) => `${String(index + 1)}. ${entry.itemText ?? entry.text}`).join('\n')}`;
        const sources = entries.map((entry) => ({ kind: entry.notify.kind, text: entry.itemText ?? entry.text, at: entry.at }));
        const batchNotify: NotifyItem =
            single !== undefined
                ? single.notify
                : { kind: 'batch', text: mergedText, count: entries.length, sources };
        const notice: Item = {
            id: `n-${now.toString(36)}-${this.order + 1}`,
            seq,
            order: this.nextOrder(),
            turn: turn.turn,
            turnId: turn.turnId,
            at: now,
            status: 'done',
            type: 'notice',
            // 定向给收通知的那个 bot：只有它读得到，别人不知道这条通知存在
            source: single?.source ?? { kind: 'system', id: 'notify-batch', label: '通知' },
            scope: 'self',
            target: { how: 'explicit', recipients: [bot.id], reason: 'owner' },
            // 结构化事实一并落库：单条保持原形状（如 job-done 画作业卡）；多条合并写 sources[]
            data: {
                text: mergedText,
                kind: single?.data.kind ?? 'notify-batch',
                ...(single?.data.job === undefined ? {} : { job: single.data.job }),
                ...(single === undefined ? { count: entries.length, sources } : {}),
            },
        };
        this.deps.emit({ kind: 'item', item: await this.deps.store.appendItem(this.id, notice) });
        // 投递失败必须出声（2026-11-28 实证）：这里原来是裸 `void`，机器过载（load1=187、
        // 事件循环 lag 18s）时 session 层抛错被吞掉 —— notice 落库了、界面看得见「作业结束」，
        // 但那条通知永远没进到 bot 的那一轮，且**零日志**（用户报的「最后一个 job 没激发 bot」）。
        const engine = await this.sessionOf(bot);
        void engine
            .post({
                messageId: notice.id,
                turn,
                kind: 'system',
                text: single?.text ?? mergedText,
                /*
                 * **a4 的落点**：机器事件进 `notify:` 段（带 run / state / tail 等排障字段），
                 * **不进 chat**。多来源合并时是 `kind: 'batch'` + `sources[]`。
                 */
                notify: batchNotify,
            })
            .catch((e: unknown) => {
                chatLog.emit({
                    severityNumber: SeverityNumber.WARN,
                    body: '激活通知投递失败',
                    attributes: { chatId: this.id, turnId: turn.turnId },
                    exception: e,
                });
            });
    }

    /**
     * 按 item id 还原 step_next 那条 notice 的 `notify` 形状（**旧数据只读兼容**；step_next 已退役）。
     *
     * 首投的 envelope 来自已删的 `scheduleNextTurn` 的 `notify:{kind:'step-next',text,note?}`；
     * 重投走 `recover()` —— 旧库里还挂着 pending 的 step-next 投递仍按原样还原重投。
     */
    private async stepNextNotifyOf(itemId: string): Promise<NotifyItem | undefined> {
        const item = await this.deps.store.itemOf(this.id, itemId);
        if (item?.type !== 'notice' || item.data.kind !== 'step-next') return undefined;
        const note = item.data.note;
        return {
            kind: 'step-next',
            text: item.data.text,
            ...(typeof note === 'string' && note !== '' ? { note } : {}),
        };
    }
}

/**
 * 点「压缩」时发给 bot 的**指令原文** —— 就是那条普通消息的正文，界面点开看到的也是它。
 *
 * 措辞对齐 dsh（deepseek-harness）与 opencode 的压缩提示词（2026-12-01 用户要求），
 * 两边最值得抄的四条：
 *   ① 摘要的目标是「另一个模型能据此接着干」的压缩摘要，不是给人看的报告 → 给固定分节模板；
 *   ② **不摘设置类内容**（AGENTS.md / 环境 / 任务设置）—— 接手者会单独拿到，复述一遍
 *      既浪费上下文又会被后续变化甩在后面（opencode 原话："The next agent receives current
 *      versions of all of these separately."）；
 *   ③ 精确保留路径 / 命令 / 错误串 / 标识符；用户原话与纠正要带下去，已解决的旧问题不重复
 *      （dsh 的 "Capture user feedback...especially corrections" + opencode 的 reconcile 规则）；
 *   ④ 已有旧摘要就**合并**（dsh：preserve still-true, drop stale；opencode：newer history
 *      always takes precedence），不照抄也不无视。
 *
 * 保留我们自己的两条实测结论：不给分节它写不出可接手的东西；不写「只做压缩」它会顺手开工。
 */
/**
 * 压缩指令 → 模型看到的 `notify` 项（`kind: compact`）。
 *
 * 为什不是 chat（a4）：这条指令**不是谁在说话**，是平台要求它做一件维护动作；
 * 与 diy-app / diy-app 旧版同一口径（`notify.kind=compact`，带 source + summary）。
 * `summary` 字段放的是“要它做的事”，与 diy-app 的“已生成的结论”不同 —— 但两种都是
 * “给模型的压缩上下文”，共用一个字段比另开一个只在本仓出现的键好。
 */
function compactNotifyOf(instruction: string): { kind: string; summary: string } {
    return { kind: 'compact', summary: instruction };
}
