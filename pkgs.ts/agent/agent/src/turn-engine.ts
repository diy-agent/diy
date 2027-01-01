// turn-engine.ts —— TurnEngine：一个 bot 的**执行器**（不是会话）。
//
// 名字的事（2026-12-12，u270）：**会话 = 日志**。一个 bot 的会话就是 `bot_messages`
// （`in` / `out` / `note` 的 append-only 流，+ `bot_session_state` 那份派生检查点），
// 想读「它收到 / 说过什么」就去那张表；这个类装的是**跑一轮的过程** —— 队列、串行、
// 压缩策略、用量累加、abort。以前它叫 `BotSession`，于是「会话」既能指日志又能指这台
// 机器，读代码时永远分不清；改名之后问题消失。
//
// 职责（只有这些）：
//   · 串行：同一个引擎同时只跑一个 turn
//   · 两个投递时机：next-step（step 边界插入，用 SDK 的 steering） / next-turn（等这轮结束）
//   · cancel：abort + 队列里没被处理的标 cancelled；steer 失败退回队列（不是失败）
//   · 自己的上下文自己攒：公共条目由房间 ingest 进来，私有过程来自本轮的模型产出
//   · 压缩：交给可替换的 Compactor，**只压自己**
//
// **不发起任何房间级动作**：投影出的条目、投递状态、回合结束、压缩事件都通过
// `subscribe()` 交给房间。房间负责编号、持久化、广播、结论发布。
//
// 不做：路由、持久化、SSE —— 那些属于 BotRuntime。
//
// ⚠️ **缓存前缀契约（严肃，别随手改）**：
//   · 段内（同一段快照）`system` **逐字不变**、历史消息**只允许尾部追加**（不重写、不改旧消息）；
//   · 变的东西（变量 / 账本 / journal…）只能走 user 的 `vars:` 增量（空增量不注入）；
//   · 换段的全部理由只有三个：① 压缩（自动水位 / 超窗 / 手动手册）② help 段变了（重启重建）
//     ③ 不可控前缀变了（tools 定义指纹变）；换段一律为「保留 0 轮 + 八维自查指令」
//     （不可控前缀那条不受 keepTurns 配置影响 —— 旧段缓存已不可命中，留轮次只会旧历史混发）；
//   · 为什么严肃：被折/断一次前缀 = 整段历史按 cache miss 计费（实测 18× 价差，见
//     `.diy/knowledge/dev/context.md#cache-economics`）；
//   · 改动前必读并跑：`pkgs.ts/agent/entity-runtime/tests/context-prefix-stability.test.ts`、
//     `context-snapshot.test.ts`、`pkgs.ts/agent/context/tests/{snapshot,session}.test.ts`。

import type { CompactCostForecast, CompactEstimate, EventOrigin, TurnPricing } from '@diy-agent/protocol';
import type { AttachmentRef } from '@diy-agent/attachment/types';
import { isEnvelopeText, userEnvelope, type NotifyItem } from '@diy-agent/context/envelope';
import { legacyUserPartsOf, renderParts as renderEnvelope } from './user-envelope';
import { experimental_createSteering, type Experimental_Steering, type ModelMessage, type ToolSet } from 'ai';

import { localISOString } from '@diy-agent/time';

import { instructionsOf, runAgent, type RunOptions } from './agent';
import {
    shouldCompact,
    estimateMessagesTokens,
    type CacheTtlFacts,
    type CompactReasonCode,
    type ShouldCompactDecision,
} from './context-guard';
import { contextWithSpan, endChildSpan, startChildSpan, startTurnSpan } from './tracing';
import type { Span } from '@opentelemetry/api';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import { endItems, endReasonOf } from './end-reason';
import { scrubMedia } from './media-scrub';
import { capturePlanOf, fingerprint } from './llm-content';
import type { RawRequestSink } from './raw-capture';
import type { RequestBreakVerdict } from './request-digest';
import { friendlyError } from './errors';
import {
    backoffMsOf,
    canRetry,
    retryCauseOf,
    declinedResendText,
    retryReasonText,
    stallRetryCauseOf,
    type RetryCause,
} from './retry-policy';
import {
    compactInstruction,
    DEFAULT_BUDGET,
    deriveCompactPosition,
    estimateChars,
    estimateTokens,
    compactRelayInstruction,
    continueRelayInstruction,
    createSummaryCompactor,
    retainTokensForTurns,
    selfcheckInstruction,
    simpleCompactor,
    type CompactEvent,
    type CompactPosition,
    type CompactionBudget,
    type CompactionNote,
    type CompactionResult,
    type Compactor,
    type TokenUsage,
    type TranscriptEntry,
} from './compaction';
import { compactBudgetOf, estimateTokensOf, type CompactSettings } from '@diy-agent/compaction';
import type { ModelPricing, ModelRates } from '@diy-agent/llm-provider/cost';
import type { ModelCatalogCost } from '@diy-agent/model-catalog';
import type { ProviderStrategies } from '@diy-agent/llm-provider/strategies';
import { contextWindowOf, effectiveModelKeyOf, maxOutputTokensOf, modelRatesOf } from '@diy-agent/model-runtime';
import { outputBudgetOf } from './output-budget';
import { buildSelfValue, type SelfValue } from './self-value';
import {
    ProgressBroadcast,
    ProgressWatch,
    progressPolicyFromStall,
    type ProgressFact,
    type ProgressPolicy,
} from './progress';
import { DEFAULT_STALL } from './stall-watchdog';
import type { createOutputStore } from './output-store';
import { nextId, Projector, TOOL_STREAM_MAX_CHARS } from './projection';
import { envelopePartsOf, type TimelineEntry } from './timeline-log';
import { messageWithAttachments, type AttachmentPathOf, type AttachmentReader } from './session-images';
import { envelopeOf, renderParts, type EnvelopeParts } from './user-envelope';
import { repairDanglingToolCalls } from './journal-repair';
import type { SessionJournalLike, TurnUsageTotal } from './session-journal';
import type {
    AgentEvent,
    Author,
    Bot,
    DeliveryState,
    Item,
    MessageKind,
    ProgressStage,
    TurnEndReason,
    TurnRetries,
    TurnRetry,
} from './types';

/** 日志句柄：业务包只碰 OTel 接口（装配层装了 provider 才落地：jsonl + 终端行 + OTLP） */
const turnLog = logs.getLogger('agent:turn-engine');

export interface CompactOptions {
    /** 压缩保留最近几轮（0 = 压到头，与 diy1 的 keepRounds 同语义） */
    keepTurns?: number;
    /**
     * 不生成摘要，只折叠（省掉总结那次 LLM 调用）。
     *
     * 从手动压缩的「摘要」开关关时走这条：`compact()` 不调摘要策略，直接用 `simpleCompactor`
     * 算边界并丢弃 —— 与自动压缩的边界判据是同一份，只是不做摘要。
     */
    noSummary?: boolean;
    /** 本次压缩的 id（结论卡 / 账本用它对上号）；缺省自己生成一个 */
    compactId?: string;
    /**
     * 摘要不调 LLM，用这个现成的（bot 自己在这一轮里写的 summary）——
     * compress 工具把模型的 `summary` 参数原样传到这里。
     */
    providedSummary?: string;
    /** 取消信号：只中断摘要那次 LLM 调用，已折叠的边界不生效 */
    signal?: AbortSignal;
}

/** @deprecated 用 DEFAULT_BUDGET；保留导出避免调用方一次改太多 */
export const DEFAULT_COMPACT = DEFAULT_BUDGET;

/**
 * 「发前预检未过」的静默重建上限（**不是重试**）。
 *
 * 预检拦下的请求根本没发出去（fetch 出口抛的）：换段重建后重发不算一次「失败后重试」，
 * 不该占 5 次重试预算、也不该广播 `retry` 事件（界面那行「第 N/5 次重试」只给真重试）。
 * 但仍要限次：重建完还破就别无限转圈，按正常失败收尾。
 */
export const MAX_PREFIX_REBUILDS = 2;

/**
 * 换段的两种调用方约定（`SessionDeps.onSegmentReset(reason)`）：
 *   · 传这个字串 = 普通压缩（bot-runtime 的消息链已换完段并登记，收到它不再重复重置）；
 *   · 其他字串 = 不可控变更的原因（uncontrolled-change 的 detail）。
 */
export const COMPACT_SEGMENT_REASON = 'compact';

/**
 * #348 接力上限：一条接力链（打断 → 压缩轮 → 继续轮 → …）**最多发这么多张接力指令**。
 *
 * 没有上限时的死循环：压缩没真压下来（dropped 0）/ 窗口极小 → 压缩轮或继续轮一开轮又到线 →
 * 再发压缩轮 → 永远循环，每轮都花钱。超了不再发、留一条 notice 让人接手。
 */
export const MAX_COMPACT_RELAY_HOPS = 3;

/** 压缩决策数据 → `diy.compact.data.*` 标量 span 属性（OTel 不收对象） */
function compactDataSpanAttrs(data: Record<string, unknown> | undefined): Record<string, string | number | boolean> {
    const out: Record<string, string | number | boolean> = {};
    if (data === undefined) return out;
    const walk = (prefix: string, value: unknown): void => {
        if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
            out[prefix] = value;
            return;
        }
        if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
            for (const [key, inner] of Object.entries(value as Record<string, unknown>)) walk(`${prefix}.${key}`, inner);
        }
    };
    for (const [key, value] of Object.entries(data)) walk(`diy.compact.data.${key}`, value);
    return out;
}

export interface Turn {
    turn: number;
    turnId: string;
}

export interface TurnResult extends Turn {
    /** 本轮产出的全部文本（房间层据此写"结论"条目） */
    text: string;
    failed: boolean;
    /**
     * 本轮实测用量（整轮各步之和，**计费口径**）。
     *
     * **不是压缩水位**：多步时它随步数线性膨胀（40 步 × 20 万 = 800 万）。压缩判据读的是
     * session 内部的 `lastUsage`（最后一步的 inputTokens，见 `RunOptions.onContextUsage`）。
     *
     * **是本轮的**，不是上一轮的：`lastUsage`（压缩判据用）在失败轮不会被刷新，直接用
     * 它会把这轮的结算行写成上一轮的数字（失败轮最常见的就是拿不到 usage）。
     */
    usage?: TokenUsage;
    /**
     * 本轮花费（USD；模型无价目 ⇒ 缺席，不写 0）。
     *
     * 峰谷按**收尾时刻**归一：一轮可能跨峰谷边界（01:00 UTC 那种整点），按步记账才能
     * 精确到段 —— turn 级取一个时刻，宁可少一点精度也不要多一套账（2026-11-30 裁）。
     */
    cost?: number;
    /**
     * 这一轮按什么价算的（模型身份 + 当时价目 + 峰谷倍率）。
     *
     * 为什么金额之外还要存它：只存一个 `$0.0053`，事后没法回答「这笔是不是按峰价收的 /
     * 用的哪个模型」—— 而用户质疑账目时问的正是这两件。价目可能后天被改，快照才能解释旧账。
     */
    pricing?: TurnPricing;
    /**
     * 这一轮的重试记录（缺省 = 一次也没重试）。
     *
     * 结算行说「重试 2 次」、失败卡把每次的因由摊开；落进 `turn_settlements.retries`，
     * 刷新后还查得到（实时那份走 `retry` 事件，ephemeral）。
     */
    retries?: TurnRetries;
    /** 这一轮的开始时刻（= `turn.start` 广播的那个值，同一个来源） */
    startedAt?: number;
    /**
     * 这一轮**实际生效**的模型键（例 `gh@commandcode/meta/muse-spark-1.3-contributor`）。
     *
     * 为什么不复用 `pricing`：后者要求「拿到 usage + 模型有价目」，报错 / 被中断的轮次
     * 两样都没有 —— 而那些正是最需要看「用的什么模型」的。用户 2026-12-05 因「换了模型
     * 没生效」要求每一轮都能事后对账，所以这个字段无条件记录。
     */
    modelKey?: string;
    /** 这一轮的结束时刻 */
    endedAt?: number;
    /**
     * 这一轮**为什么**结束。`max-tokens` / `tool-mismatch` / `interrupted` 都要能说出来 ——
     * 否则「被截断」和「说完了」在数据里没有区别（就是「执行一半停下」那个 bug）。
     */
    endReason: TurnEndReason;
}

/** session 对外的全部输出（房间订阅它） */
export type SessionEvent =
    /** 投影出的展示条目（order 由房间分配） */
    | { type: 'item'; item: Item }
    /** 投递状态变化 */
    | {
          type: 'delivery';
          messageId: string;
          state: DeliveryState;
          note?: string;
          /**
           * 这一条投递被改绑到的新轮（只在「排队时绑的轮已收尾 → 开新轮」时带，见 `runTurn`）。
           * 宿主据此把投递行的 turn / turn_id 跟着改过来（恢复按 delivery.turnId 对账）。
           */
          turn?: Turn;
      }
    /**
     * 一轮**开始**（房间据此让这个成员的旧提问过期）。
     *
     * 为什么不复用 `busy: true`：一次 busy 期间可以连着跑好几轮（队列分几批），
     * 而"新的一轮"才是世界状态换代的时刻 —— 见 ask.ts 头部的寿命规则。
     */
    | { type: 'turn.start'; turn: Turn; startedAt: number }
    /** 一轮结束（房间据此写结论） */
    | { type: 'turn.end'; result: TurnResult }
    /** 真压了一次 */
    | { type: 'compact'; event: CompactEvent }
    /** 运行失败（条目层面的失败会以 item 形式出现） */
    | { type: 'error'; message: string }
    /**
     * 此刻在等什么、多久没动（ephemeral，房间补上 botId 后当 `progress` 事件广播）。
     * 只给 UI 看「还活着吗」，**不进 items、不进快照** —— 理由见 protocol 里的 `progress`。
     */
    | {
          type: 'progress';
          turnId: string;
          awaiting: string;
          /** 第几步（从 1 开始） */
          step: number;
          /** `awaiting` 是 `tool:<name>` 时：这个工具什么时候开始的 */
          toolStartedAt?: number;
          idleMs: number;
          alive: boolean;
          stage: ProgressStage;
      }
    /** 开始 / 结束一轮（房间据此维护"谁在说话"） */
    | { type: 'busy'; busy: boolean }
    /**
     * 这一轮**正在重试**（ephemeral，实时）。
     *
     * 与 `progress` 同纪律：房间只负责补 botId 后广播，**不落库**。它是「没出错，我马上再来」
     * 的宣告，不是一条历史 —— 成功之后什么痕迹都不该留（失败会落错误条目 + 结算行里的 retries）。
     */
    | { type: 'retry'; turnId: string; retry: TurnRetry }
    /**
     * **一步**的用量与金额（ephemeral，实时）：房间补 botId 后广播给界面。
     *
     * 为什么不落成条目：它是结算行的「进行中版本」，落成条目会和轮末那一行重复；
     * 持久化在 journal 的 `usage` 记录里（那条才是崩溃恢复用的账）。
     */
    | {
          type: 'usage';
          turnId: string;
          /** 本轮内的步序号（0 起） */
          step: number;
          modelKey: string;
          usage: TokenUsage;
          cost?: number;
          /** 到目前为止这一轮累计（界面直接显示它，不用自己再累） */
          running: { usage: TokenUsage; cost?: number; requests: number };
          kind?: 'vision';
      };

export interface SessionStats {
    entries: number;
    /** 当前历史轮次数（transcript 里不同 turn 的个数；压缩后会变小） */
    turns: number;
    chars: number;
    /** 上下文 token 估算（压缩判据的同一口径；真实用量看 usage） */
    tokens: number;
    /** 手工压缩默认保留的轮数（自动压缩按窗口 × 0.16 算，不看它） */
    budget: CompactionBudget;
    /** 当前模型窗口（token）；未知 = undefined（此时自动压缩不触发） */
    windowTokens?: number;
    /** 历史累计丢弃条数 */
    collapsed: number;
    compactions: number;
    lastCompactAt?: number;
    strategy: string;
    /** 当前上下文首条说明里带着的摘要正文（模型此刻看的承接信息）；没有 = 未摘要 */
    summary?: string;
    usage?: TokenUsage;
}

/** 恢复一个 session 的持久化状态 */
export interface SessionSeed {
    entries: TranscriptEntry[];
    /** 已折叠掉的条数（占位说明用） */
    collapsed?: number;
    /** 上一轮结束时的上下文占用（最后一步 inputTokens；压缩判据用，不是计费口径） */
    usage?: TokenUsage;
    /**
     * 已读水位，**按房间分开**（`chatId → 该房读到哪`）。
     *
     * 缺省 / 空 = 老库或首轮，回放从日志开头补（宁可重复也不能少）。
     * 老快照只有一个数字 `logSeq` 的，加载侧会把它落到「这份快照写完时的那个房间」——
     * 见 `session-journal` 的兼容读法。
     */
    logSeqs?: Readonly<Record<string, number>>;
}

export interface SessionDeps {
    bot: Bot;
    /** 算价器（实例注入；组合根 `builtinModelPricing()` / 自建一份 —— 不再有全局策略表） */
    pricing: ModelPricing;
    /** provider 策略表（实例注入；组合根 `builtinProviderStrategies()` / 自建一份） */
    providerStrategies: ProviderStrategies;
    /** 房间显式选过的模型键（空串 = 没选，实际用哪个由 `effectiveModelKey` 回退） */
    modelKey: string;
    /** 上次真正发出请求的有效模型身份（重启恢复；判「换模型换段」用）。不传 = 未知（不算切换） */
    lastSentModelSig?: string;
    /** 房间分配的回合号（唯一来源；session 自己不开新回合） */
    allocateTurn: () => Turn | Promise<Turn>;
    /** 从持久化恢复（重启 / 后加入） */
    seed?: () => SessionSeed;
    /**
     * 续跑时「同一个 turnId 之前已经花掉的量」（崩溃前那一段）。
     *
     * 崩溃后的 recover 会带着原 turnId 重投这一轮，而 journal 里那一段 `usage` 记录还在 ——
     * 那些钱已经真花掉了，必须叠进这一轮的结算行与实时累计，否则续跑一次就少算一次
     * （2026-12-08 记为 pitfall：结算行被 upsert 覆盖，旧钱只剩在 journal 里）。
     * 返回 undefined = 这一轮没有前账（正常的新一轮）。
     */
    resumeUsage?: (turnId: string) => TurnUsageTotal | undefined;
    /**
     * 增量日志：轮内每条即追加，轮末写检查点。
     *
     * 不给 = 纯内存（单元测试 / 无数据根宿主）；生产与房间测试都从 Store 注入。
     */
    journal?: SessionJournalLike;
    /** 当前运行的 app 版本（落请求账时带上；花费分析按版本收敛 bug 提示，2026-12-19 用户） */
    appVersion?: string;
    /** 便于测试注入；默认用 runAgent（真实模型） */
    run?: (input: RunOptions) => AsyncIterable<AgentEvent>;
    /**
     * 压缩策略（**摘要路径**用）；缺省 `createSummaryCompactor`。
     * 注意：默认压缩**不摘要**（`compact()` 默认走 `simpleCompactor`），只有显式要摘要
     * （`noSummary: false` / 给了 `providedSummary`）才用这份。
     */
    compactor?: Compactor;
    /**
     * 包在最底层 fetch 外面的装饰器（缺省不装）。
     *
     * 只为 dev 的故障注入存在（见 `agent.ts` 的 `RunOptions.decorateFetch`）：
     * 房间把它从宿主一路透传下来，产品路径永远是 undefined。
     */
    decorateFetch?: (next: typeof globalThis.fetch) => typeof globalThis.fetch;
    budget?: CompactOptions;
    /**
     * 覆盖模型窗口（token）。缺省按 modelKey 去模型目录查；测试注入用 ——
     * 不注入就无法让「窗口水位」在单测里成立。
     */
    windowTokens?: number;
    /**
     * 压缩配置（`compact.yaml`；Work #334）：`ceilingRatio` / `foldToRatio` 一对比例 +
     * 折叠与截断配置。**thunk**（不是值）：系统配置改完要立刻生效，不必等房间 / 会话重建。
     */
    compactSettings?: () => CompactSettings;
    /** 模型 prompt cache TTL 估计（ms，宿主注入：按 provider 表；不传 = 不触发缓存过期压缩） */
    cacheTtlMsOf?: (modelKey: string) => number | undefined;
    /** 缓存 TTL 估计事实（#321 u3：含来源 / 历史 f(gap) / 桶命中率，用于 cache-hit-drop 与压缩卡数据） */
    cacheTtlFactsOf?: (modelKey: string) => CacheTtlFacts | undefined;
    /** 缓存过期触发的最少上下文 token（缺省 100k） */
    cacheCompactMinTokens?: number;
    /** 房间装配的工具（不传 = 内置 get_time） */
    tools?: ToolSet;
    /** 所有工具的统一硬超时（毫秒，Work #330 u1）；不传 = 不装（见 RunOptions.toolHardTimeoutMs） */
    toolHardTimeoutMs?: number;
    /** 工具用法说明：结构化 map（主题 → 一段）或单串（包成 general）—— 见 RunOptions.toolsHint */
    toolsHint?: RunOptions['toolsHint'];
    /** 额外停止条件（装配方注入；原样透传给 runAgent —— 何时算本轮收尾由工具方定，引擎不认工具） */
    stopWhen?: RunOptions['stopWhen'];
    /** 失败轮留 case（宿主注入；原样透传给 runAgent，见 `RunOptions.onFailureCase`） */
    onFailureCase?: RunOptions['onFailureCase'];
    /** 上下文信封的 YAML 片段（`help:` + `vars:`，由 ContextSession 渲染）；整份 system 拼成一份合法 YAML */
    /**
     * 系统上下文（含 help / vars 信封）。传函数时**每次用都重算**（换段后 system 会变）。
     *
     * `purpose` 区分「这条是估算还是真发请求」：估算（`compactEstimate` / 面板刷新）**不得**
     * 有副作用 —— 混沌注入的 `takeUndetectedBreak` 只能在真请求路径（'request'）消费，
     * 否则打开面板就把它吃掉了（2026-12-19 用户 report / review 必修 #2）。
     */
    systemContext?: string | ((purpose: 'estimate' | 'request') => string);
    /**
     * 呈现策略要求的**段首首条 user 消息**（如 `help-in-system` / `all-in-first-user`）；
     * null = 没有（缺省策略）。它不进 transcript，每次请求现读；段内不变、换段才变。
     */
    initialUserContext?: () => string | null;
    /** 可选的情境说明（自由文本）→ system YAML 的顶层 `context:` 块标量（如迁移态说明） */
    systemNote?: string;
    /** 每次模型请求的原始请求体（u49）：交给宿主落 raw 日志；不传 = 不记 */
    onRawRequest?: RawRequestSink;
    /** 发前预检（u10）：fetch 出口拿真 body，抛错 = 不发送；不传 = 不预检 */
    onBeforeRequest?: (body: string) => void;
    /** 每步的变量增量（由房间的 ContextSession 提供；与触发时机无关） */
    takeDelta?: () => string | Promise<string>;
    /** 该步成功收尾后推进快照 */
    commitDelta?: () => void | Promise<void>;
    /** 压缩 / 不可控变更后换段：宿主重建 system 快照与新 cursor（下一条请求生效） */
    onSegmentReset?: (reason: string) => void | Promise<void>;
    /** 本轮输出上限（缺省按 modelKey 推，见 providers.ts `maxOutputTokensOf`） */
    maxOutputTokens?: number;
    /** 步数上限（缺省 `DEFAULT_MAX_STEPS`；到顶按 `max-steps` 收尾，不算失败） */
    maxSteps: number;
    /** 卡死看门狗的阈值（缺省 = `progressPolicyFromStall(DEFAULT_STALL)`）；测试可调小 */
    progressPolicy?: Partial<ProgressPolicy>;
    /** 看门狗判定间隔（缺省 5000ms）；测试可调小 */
    progressTickMs?: number;
    /**
     * 重试的**首次**退避（缺省 `BASE_BACKOFF_MS` = 2s，每次翻倍，单次封顶 30s）；
     * 测试传 0 跳过等待。
     *
     * 名字留着 `stallRetryBackoffMs`：它历史上只管首包停摆，现在三类重试共用一套退避
     * （见 `retry-policy.ts`）—— 改名要动一堆测试，收益只是好听。
     */
    stallRetryBackoffMs: number;
    /**
     * 一轮最多重试几次（缺省 `MAX_RETRIES` = 5）。测试用小数字验「用尽」那条路。
     *
     * 为什么不叫 `maxAttempts`：它**不含**第一次尝试 —— `5` 的意思就是用户说的「重试 5 次」。
     */
    maxRetries: number;
    /**
     * 把附件 ref 读成字节（宿主注入：diy 读 `<home>/blobs`，测试用内存表）。
     *
     * 不传 = 附件不送进模型，只在正文后补一行「附图未送达」—— 没注入就静默丢图比不送更糟。
     */
    readAttachment?: AttachmentReader;
    /**
     * 当前模型是否**有可用视觉模型**（全局 visionModel，或当前模型 image-capable）。
     *
     * 不传 = false：没有视觉能力时不诱导模型调用 read_image、也不声称看过图。
     * 判据在 chat：`effectiveVisionModelKeyOf(modelKey) !== undefined`。
     */
    hasVision?: (modelKey: string) => boolean;
    /** ref → 本地绝对路径（用户附件描述里给 read_image 用）；不传 = 只描述、不给路径 */
    attachmentPath?: AttachmentPathOf;
    /**
     * 这份 session 现在服务的是**哪个房间**。
     *
     * 两个用途：
     *   · 工具输出外置按房间分目录（与 `output` 成对，只给一个不起作用）；
     *   · **公共条目来源**：一个 bot 只有一条 session，但它会同时挂在多个房间里，
     *     而房间条目的 `seq` 是**各房自己的**序号（都从 1 开始）。所以「这条我读过没有」
     *     必须按 `(房间, 序号)` 这一对回答 —— 只比 seq 会让别的房间的同号条目把这条顶掉
     *     （2026-12-09：人说的话整句不进 prompt）。
     */
    chatId: string;
    /** 工具输出外置存储（房间按 `home` 造一个；测试 / 无数据根时不给） */
    output?: ReturnType<typeof createOutputStore>;
}

interface QueueItem {
    messageId: string;
    /** 正文（裸文本；由 `prompt` 包成信封里 chat 项的 text） */
    text: string;
    /**
     * 这条消息 → 模型看到的**那份 user 信封**（已定稿的字节）。
     *
     * 为什么在入队时就定稿、而不是组装 prompt 时现拼：`post()` 的调用方（房间）
     * 知道「这句话是谁说的」（author / origin / notify），而队列只会在轮首被消费 ——
     * 到那时再回头查 author，查到的可能是**改过名的**成员（信封是事实，不该被事后改写）。
     */
    prompt?: string;
    /**
     * 同一份信封的**结构化形态**（附件说明要追加到正文里时用它重建）。
     * 与 `prompt` 二选一：只给 `notify` 时 `prompt` 就够了。
     */
    parts?: EnvelopeParts;
    /** 本条消息带的附件（已落 blobs 的 ref）；本轮组装 prompt 时展开成 image part */
    attachments?: readonly AttachmentRef[];
    /** 谁发的：`human` 能并进当前轮就并，`system` 永远等下一轮 */
    kind: MessageKind;
    /** 容器分配的轮次（同一条用户消息的所有 bot 共享） */
    turn?: Turn;
    /** 这条消息在房间日志里的条目：steering 没送到时兜底 ingest，避免丢掉 */
    entry?: TimelineEntry;
    /** 已经在上下文里（崩溃恢复的日志回放）：本轮不再追加一条 user 消息 */
    alreadyInContext?: boolean;
    resolve: () => void;
}

export class TurnEngine {
    private readonly queue: QueueItem[] = [];
    private readonly listeners = new Set<(event: SessionEvent) => void>();
    /** 自己的原生对话（本轮之前的全部内容） */
    private transcript: TranscriptEntry[];
    /** 已 ingest、还没并进 transcript 的公共条目（运行中到达的要排在本轮产出之后） */
    private pending: TranscriptEntry[] = [];
    /**
     * 正在跑的这一轮里的产出（供「下一次请求预估」拼消息用）：`produced` 是数组引用，
     * `onStepTranscript`/`userEntries` 往里 push 时这里能实时看到。`null` = 空闲。
     */
    private liveTurn: { userEntries: TranscriptEntry[]; produced: TranscriptEntry[] } | null = null;
    private running = false;
    /** `pump` 因异常提前退出后，自动重试消费 `queue` 的次数（见 `reschedulePump`） */
    private pumpRetries = 0;
    /**
     * 本轮的身份（turnId + 开始时刻）。`null` = 没在跑。
     *
     * 房间原先自己存一份 `turnStarts: Map<botId, …>` —— 那是这份事实的副本，
     * 于是「谁在跑、跑了多久」有两个真源，谁都可能晚一拍。现在只留这一份，房间问它要。
     *
     * **它只回答「这一刻在不在跑」**；「这一轮叫什么」的权威是 `BotRuntime.currentTurnOf`
     * （发号的地方），「进程死了哪一轮没收尾」的兜底是 `turns.ended_at IS NULL`（只有构造与
     * 续跑读）。三者分工见 `.diy/knowledge/chat/state.md`。
     */
    private activeTurn: { turnId: string; startedAt: number } | null = null;
    /** 上一模型请求的**结束**时刻（缓存过期触发的 idle 起点；成功请求后更新，Work #321 起不用起始时刻） */
    private lastRequestEndedAt: number | undefined;
    /**
     * 上一轮轮内看到的触发提示（轮内不真压，只打 pending 标记；轮首 `shouldCompact` 统一判定并消费）。
     * Work #321：轮内真压会让本轮后续请求把换段登记越过 → 下一轮预检判 unexpected。
     */
    private pendingTurnTrigger: { kind: 'watermark' | 'cache-expired'; at: number } | null = null;
    /**
     * #348 接力：轮内水位打断 → 「压缩轮」（找回记忆口径，回一句就收尾）→ 「继续轮」（接着被打断的那轮干）。
     * `compress` = 已发压缩轮指令、等它结束；`continue` = 已发继续轮指令、等它结束（结束后清）。
     * `hops` = 这条链已经发过的接力指令张数（上限 `MAX_COMPACT_RELAY_HOPS`）。
     */
    private compactRelay: {
        phase: 'compress' | 'continue';
        originText: string;
        originTurn: number;
        steps: number;
        hops: number;
    } | null = null;
    /**
     * 本轮的进展账本（`ProgressWatch`）：存着不只为了 tick 自己用 ——
     * **新订阅的房间流 / 首屏快照要问它「此刻在干什么」**，否则只能等到下一次事实变化
     * （实测：新开页面拿不到当前值，退化成「本轮跑了 ≥180s 就报疑似卡住」，2026-12-13）。
     */
    private liveProgress: { turnId: string; watch: ProgressWatch } | null = null;
    /** 当前轮的投影器（工具输出流式追加用；轮首建、轮末清） */
    private liveProjector: Projector | null = null;
    private steering: Experimental_Steering | null = null;
    private abort: AbortController | null = null;
    /** 已被压缩掉的早期消息条数 */
    private collapsed = 0;
    /** 压缩事件（最近 N 条，调试用） */
    private readonly events: CompactEvent[] = [];
    /** 上一轮**结束时的上下文占用**（最后一步 inputTokens）：给策略做真实 token 判据 */
    private lastUsage: TokenUsage | undefined;
    /** **本轮**实测用量（各步之和，计费口径）：结算行（tokens）只用它，与本轮生命周期同起同落 */
    private turnUsage: TokenUsage | undefined;
    /**
     * 本轮**每一步**的用量与**当场**算出的金额（请求级明细）。
     *
     * 与 `turnUsage` 的关系：后者是整轮求和（`onUsage` 只给这个，且失败轮拿不到），
     * 这里才是唯一事实 —— 每步一产生就 push + 落 journal（同步 append），
     * 于是进程中途死掉、或这轮以失败收尾，已花掉的 token / 金额都不会丢。
     */
    private stepUsages: Array<{ modelKey: string; usage: TokenUsage; cost?: number; pricing?: TurnPricing }> = [];
    /** 本轮 vision 子请求（read_image）：不进上下文水位，但进结算/花费；模型可能不同于主模型 */
    private visionCalls: Array<{ modelKey: string; usage: TokenUsage; cost?: number }> = [];
    /**
     * 本轮「崩溃前已经花掉的量」（续跑才有）：`totalTurnUsage` / `turnCosts` / `usageRunning`
     * 都从它起步 —— 一个来源，三处不会各算各的（否则结算行比实时累计少一截）。
     */
    private resumedUsage: TurnUsageTotal | undefined;
    /** 最近一次运行的轮次号（手动压缩时用它，不额外消耗轮次） */
    private turnNow = 0;
    /** 当前使用的模型：房间改模型时要能推下来（构造时的 deps.modelKey 只是初值） */
    private modelKey: string;
    /**
     * **上次真正发出请求**的有效模型身份（u32：有效模型键 + 推理强度）。开轮时跟当前比：变了 → `model-changed` 换段。
     * 只在请求预检通过（即将发出）时更新；没发过 / 并回原身份 → 不算切换。
     */
    private lastSentModelSig: string | undefined;
    /** 不可控前缀（tools）变了：下一轮开跑前先自动压缩换段 */
    private uncontrolledReason: string | null = null;
    /** 记下不可控原因的那个模块（结算行 source；`instructions` / `turn-engine` / `bot-runtime`） */
    private uncontrolledSource: string | null = null;
    /** 上一条真请求的整请求摘要预检判定（BotRuntime 交来）；随下一条 usage 落请求账（u11） */
    private pendingRequestVerdict: RequestBreakVerdict | undefined;
    /**
     * 本进程内已经 `turn.end` 收尾的轮（turnId）。
     *
     * 用途只有一个：`runTurn` 拿到「排队时预分配的轮」时判它是不是已经跑完了 ——
     * 跑完的轮不能拿同一个 turnId 再开一次（结算行 / journal.closedTurnId 都按
     * 「一轮一个 turnId」记账；复用会让 `openTurns` / `interruptedByChat` 看不到正在跑的这一轮）。
     */
    private readonly endedTurnIds = new Set<string>();
    /**
     * 构造时 legacy 升级里「content 已是信封 → 直接透传」的条目数（#141）。
     * >0 = 本次 load 相对上次请求的字节变了（把包错的 legacy 信封还原回去）→
     * BotRuntime 记一条 known-reset `legacy-unwrap`（已发现换段），不算「我们破坏缓存」。
     */
    readonly legacyUnwrapCount: number = 0;

    /**
     * 自己读到哪一条公共日志了（重启回放从它往后补）。
     *
     * 为什么存在 session 而不是由房间给：房间的 `log.lastSeq` 含「已经 append 到公共日志、
     * 但这一侧还没读」的条目 —— 典型现场是「用户发言已落库、下一轮刚起跑时压了一次，
     * 于是顺手落了快照」，快照水位跳过这轮正在处理的输入，重启回放跳过它 ⇒ 那句话在
     * 库里、在界面上都在，只有模型看不见（2026-11-23 的真事故）。
     *
     * 推进点只有三个，全部对应「真的读过了」：
     *   · steering 送达（SDK 已经把它插进在跑的那轮）
     *   · drainPending（已 ingest 的公共条目并进 transcript）
     *   · 本轮 userEntries 入账（本轮 prompt 已经直接带上了它）
     * 还在队列里等着的消息**不算** —— 重启后要靠回放把它补回来。
     */
    /**
     * 已读水位：**按房间分开记**（`chatId → 该房读到哪`）。
     *
     * 为什么要分房：`seq` 是房间自己的计数器，一个数记不下「三个房各读到哪」。
     * 以前是单个数字，于是 A 房读到 39 之后，B 房的 1~24 全被判成「已经读过」——
     * 回放直接跳过，那些条目永远进不了上下文。
     */
    private readonly logSeqs = new Map<string, number>();

    constructor(private readonly deps: SessionDeps) {
        // 工具顺序统一规范化：AI SDK 按对象键序序列化 tools，插入顺序不同就会破缓存前缀
        // （2026-12-20 #1166 拆分 chat-tools/work-tools 后 work 工具被拼到末尾 → 132k 全价未命中）。
        this.deps.tools = canonicalToolsOf(deps.tools);
        const seed = deps.seed?.();
        /*
         * 老条目**读时升级成信封**（u222 c1）：信封之前写进 transcript 的 user 消息是裸文本，
         * 直接拼进请求就和信封混排了。这里不回写磁盘（1.2G 会话文件、不可逆），
         * 只在载入时换成等价的信封 —— 判据见 `legacyUserPartsOf`。
         */
        let legacyUnwrapCount = 0;
        this.transcript = (seed?.entries ?? []).map((entry) => {
            // `verbatim` = content 已是最终给模型的字节（每步注入的 vars 增量块）：
            // 不套 chat 信封 —— 套上变成 `from: system:legacy` 包住原文，重放时模型读到的就变了。
            if (entry.message.role !== 'user' || entry.envelope !== undefined || entry.verbatim === true) return entry;
            const content = entry.message.content;
            const text = typeof content === 'string' ? content : '';
            if (text.trim() === '') return entry;
            /*
             * content **已经是信封**（早期写点没落 `envelope` 字段：压缩说明条 / 自查指令 note、
             * SDK 追加的 steering 用户消息）—— 直接透传，不能再包一层 `chat: from system:legacy`。
             * 2026-12-19 真事故：重启 re-load 后这两类消息被 legacy 升级重包 → 前缀第 1/19 条变 →
             * 392k 全价重算。整份历史只要是信封（首行顶层键 in ENVELOPE_TOP_KEYS）就不动它。
             * 透传 = 相对上次请求的字节变了（#141 / #137 判：known-reset legacy-unwrap，不是 bug）。
             */
            if (isEnvelopeText(text)) {
                legacyUnwrapCount += 1;
                return entry;
            }
            const parts = legacyUserPartsOf(text);
            return { ...entry, message: { ...entry.message, content: renderEnvelope(parts) }, envelope: parts };
        });
        this.legacyUnwrapCount = legacyUnwrapCount;
        this.collapsed = seed?.collapsed ?? 0;
        this.lastUsage = seed?.usage;
        for (const [chat, seq] of Object.entries(seed?.logSeqs ?? {})) {
            // 空键 = 老快照的那个单值水位（房间未知）→ 落到**当前房间**上。
            // 单房间的 bot（绝大多数）由此完全保持原语义；多房间的 bot 各房按各房的算。
            this.logSeqs.set(chat === '' ? deps.chatId : chat, seq);
        }
        this.modelKey = deps.modelKey;
        this.lastSentModelSig = deps.lastSentModelSig;
    }

    /**
     * `pump()` 正在跑（**只管这一刻**，不管队列里还有没有）。
     *
     * 名字曾经叫 `busy`，于是读端分不清它和 `hasWork` —— 判「这条消息并进当前轮还是新开一轮」
     * 时用错就多开一轮（2026-12-05 真机事故）。现在叫 `pumping`：它只说「引擎转起来了」，
     * 「还有没有活」问 `hasWork`，对外的快照统一走 `BotRuntime.snapshotOf()`。
     */
    get pumping(): boolean {
        return this.running;
    }

    /**
     * 这个成员手上还有没有活：「正在跑」**或**「队列里还有没被消费的」。
     *
     * 与 `pumping` 的区别（2026-12-05）：`pumping` 只看 `running`，而 `running` 是 `pump()`
     * 里才置位的 —— `post()` 之后到 pump 起来之间那一瞬是 `false`。房间拿它判
     * 「这条消息该并进当前轮还是新开一轮」，用 `pumping` 会在那个缝里多开一个轮。
     */
    get hasWork(): boolean {
        return this.running || this.queue.length > 0;
    }

    /** 本轮的 turnId 与开始时刻（没在跑就是 undefined）—— 房间的快照直接读这个 */
    get currentTurn(): { turnId: string; startedAt: number } | undefined {
        return this.activeTurn ?? undefined;
    }

    /**
     * 此刻这一轮「在干什么」（第几步 / 在等什么 / 等了多久 / 档位）。
     *
     * 给**新订阅的房间流与首屏快照**用：`progress` 事件只在事实变化时发，
     * 迟到的订阅者（刚开页 / 重连）光等事件会一直以为「没有进展」。
     */
    currentProgress(): { turnId: string; fact: ProgressFact; stage: ProgressStage } | undefined {
        const live = this.liveProgress;
        if (live === null) return undefined;
        const fact = live.watch.fact();
        const stage = live.watch.stage();
        return fact === undefined || stage === undefined ? undefined : { turnId: live.turnId, fact, stage };
    }

    /**
     * 工具吐了一块输出（节流已在上游 `throttleToolOutput` 做过）：给进度账本喂一次心跳。
     *
     * 没有它，一个 12 分钟一直在吐字的命令在 `progress` 里就是「很久没动」——
     * 界面只能说「bash 在跑 12m」，看不出它到底还在不在动（2026-12-13）。
     * 带 `toolCallId`：同一步两个同名工具并发时各认各的，不会把心跳标到另一根上。
     */
    noteToolOutput(info: { tool: string; toolCallId?: string }): void {
        const live = this.liveProgress;
        if (live === null) return;
        live.watch.beat(`tool:${info.tool}`, 'tool-output', info.toolCallId);
    }

    /**
     * 工具吐出一块输出正文（u10）：拼进运行中工具条目的 `data.result`，立即作为 item 事件送给界面。
     *
     * 只在流式（status: streaming）条目上追加；工具完成时 Projector 用完整结果覆盖它。
     * 没有活跃轮次 / 没有 toolCallId（老调用方）就忽略 —— 不能记到别的条目上。
     */
    appendToolOutput(info: { tool: string; toolCallId?: string; chunk: string }): void {
        const projector = this.liveProjector;
        if (projector === null || info.toolCallId === undefined || info.chunk === '') return;
        const item = projector.appendToolOutput(info.toolCallId, info.chunk);
        if (item !== undefined) this.emitItem(item);
    }

    /** 房间换模型：下一轮生效（已建好的 session 不会重建） */
    /**
     * 换掉工具集。
     *
     * 为什么需要：工具里有一部分是**宿主能力**，它可能比 session 晚就绪 ——
     * `run_code` 依赖的进程内 RPC client 在建完 handlers 之后才有。session 通常在
     * `BotRuntime` 构造时就建好（上下文 / 统计不等第一条消息），那一刻拿到的工具集
     * 可能是「降级版」。留着这个入口让房间在每轮取 session 时对齐一次。
     */
    setTools(tools: ToolSet | undefined): void {
        this.deps.tools = canonicalToolsOf(tools);
    }

    /**
     * 不可控前缀变化（如 tools 定义变了）：AI SDK 自己拼 tools 定义，我们无法把它写进 user 增量。
     * 记下原因，下一轮开跑前自动压缩换段（重建 system 快照 + 清旧 cursor）。
     *
     * 多个原因（同一次重启里 help 变了又一 tools 变了）**并列不丢**：后到的与已记的不同就拼上（
     * 重复调用按同一句判重）—— 否则第一句会默默盖掉第二句（2026-12-21 u14 审查）。
     */
    noteUncontrolledChange(reason: string, source = 'bot-runtime'): void {
        if (reason === '') return;
        if (this.uncontrolledReason === null) {
            this.uncontrolledReason = reason;
            this.uncontrolledSource = source;
            return;
        }
        if (!this.uncontrolledReason.includes(reason)) this.uncontrolledReason = `${this.uncontrolledReason} + ${reason}`;
    }

    /** 发前预检 / 摘要比对的判定（BotRuntime 每次真请求后交来）：随下一条 usage 落请求账（u11） */
    noteRequestVerdict(verdict: RequestBreakVerdict): void {
        this.pendingRequestVerdict = verdict;
    }

    /** 当前这份（上次 setTools 进来的）工具定义的指纹 —— 宿主据此保存「真发过的 tools」 */
    toolsFingerprint(): string {
        return toolsFingerprintOf(this.deps.tools);
    }

    /** 逐工具摘要（工具名 → 定义指纹）：失配时算 diff，说清楚「哪个工具变了」（诊断用） */
    toolsDigest(): Record<string, string> | undefined {
        return toolsDigestOf(this.deps.tools);
    }

    /** 每次请求读一次（压缩 / 换段后 ContextSession.system 会变）；`purpose='estimate'` = 纯读不消费 */
    private systemContextOf(purpose: 'estimate' | 'request'): string | undefined {
        const ctx = this.deps.systemContext;
        if (ctx === undefined) return undefined;
        const text = typeof ctx === 'function' ? ctx(purpose) : ctx;
        return text === '' ? undefined : text;
    }

    /** 呈现策略的段首首条 user 消息（不进 transcript；空串 = 没有） */
    private initialUserOf(): string | null {
        const text = this.deps.initialUserContext?.() ?? null;
        return text === null || text === '' ? null : text;
    }

    setModelKey(modelKey: string): void {
        this.modelKey = modelKey;
    }

    /** 实际生效的模型键（房间没定 → 数据根 defaultModel）；面板按它算窗口 */
    effectiveModelKey(): string {
        return effectiveModelKeyOf(this.modelKey);
    }

    /** 有效模型身份 = 有效模型键 + 推理强度（u32：两者任一变了都算换模型） */
    private effectiveModelSig(effort: string | undefined = this.deps.bot.reasoningEffort): string {
        const trimmed = effort?.trim() ?? '';
        const key = this.effectiveModelKey();
        return trimmed === '' ? key : `${key} (effort=${trimmed})`;
    }

    /** 上次真正发出请求的有效模型身份（宿主落盘用；没发过 = undefined） */
    lastSentModelSigOf(): string | undefined {
        return this.lastSentModelSig;
    }

    /**
     * 压缩前从 transcript 抽「最近上下文」摘要（u33）：最后一条用户消息（chat 原话）+ 最后一条
     * bot 结论，各截 800 字 —— 写进自查指令，压缩后即使不调 history.* 也先知道刚才在干什么。
     * 跳过压缩占位说明 / 变量增量这类非发言条。
     */
    private recallDigestText(): string | undefined {
        const MAX = 800;
        const clip = (text: string): string => {
            const one = text.replace(/\s+/g, ' ').trim();
            return one.length <= MAX ? one : `${one.slice(0, MAX)}…`;
        };
        const textOf = (message: ModelMessage): string => {
            const content = (message as { content?: unknown }).content;
            if (typeof content === 'string') return content;
            if (!Array.isArray(content)) return '';
            const parts: string[] = [];
            for (const part of content) {
                const rec = part as { type?: string; text?: string };
                if (rec?.type === 'text' && typeof rec.text === 'string') parts.push(rec.text);
            }
            return parts.join('\n');
        };
        /** 用户消息可能是信封 JSON：抽 chat 段原话；纯变量增量 / 非信封 → 不当发言 */
        const userTextOf = (text: string): string => {
            const trimmed = text.trim();
            if (!trimmed.startsWith('{')) return text;
            try {
                const obj = JSON.parse(trimmed) as { chat?: Array<{ text?: unknown }> };
                if (Array.isArray(obj.chat)) {
                    return obj.chat
                        .map((c) => (typeof c?.text === 'string' ? c.text : ''))
                        .filter((t) => t !== '')
                        .join('\n');
                }
                return '';
            } catch {
                return text;
            }
        };
        let lastUser: string | undefined;
        let lastAssistant: string | undefined;
        for (const entry of this.transcript) {
            if (entry.origin === 'note') continue;
            const text = textOf(entry.message);
            if (text.trim() === '') continue;
            if (entry.message.role === 'user') {
                const u = userTextOf(text).trim();
                if (u !== '') lastUser = u;
            } else if (entry.message.role === 'assistant') {
                const a = text.trim();
                if (a !== '') lastAssistant = a;
            }
        }
        const lines: string[] = [];
        if (lastUser !== undefined) lines.push(`- 最后一条用户消息：${clip(lastUser)}`);
        if (lastAssistant !== undefined) lines.push(`- 最后一条 bot 结论：${clip(lastAssistant)}`);
        return lines.length === 0 ? undefined : lines.join('\n');
    }

    /**
     * 房间改名：bot 跟着姓容器的名字（专属 bot 与容器 1:1）。
     *
     * session 持有的是**构造时的 bot 快照**：不同步的话，改名后它说的话仍署名旧名、
     * system prompt 里也还在自称旧名（用户报的「任务改名后 bot name 没变」）。
     * 已在跑的这一轮不改（instructions 已经发出去了），从下一轮 / 下一条 item 生效。
     */
    setBotName(name: string): void {
        this.deps.bot = { ...this.deps.bot, name };
    }

    /**
     * 角色改了（名字 / 人格 / 模型）：session 持有的是**构造时的快照**，不推下去就一直是旧的。
     *
     * 与 `setBotName` 的区别：那个只换显示名（容器改名的旧语义），这个换整个人格。
     * 已在跑的这一轮不改（instructions 已经发出去了），从下一轮 / 下一条 item 生效。
     */
    setIdentity(next: Bot): void {
        this.deps.bot = { ...next };
        this.modelKey = next.modelKey;
    }

    /** 房间订阅 session 的全部输出 */
    subscribe(listener: (event: SessionEvent) => void): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }

    private emit(event: SessionEvent): void {
        for (const listener of this.listeners) {
            try {
                listener(event);
            } catch {
                // 订阅者的异常不能打断会话
            }
        }
    }

    /** 当前上下文快照（调试 / 测试用）：已并入的 + 待并入的 */
    context(): readonly ModelMessage[] {
        return [...this.transcript, ...this.pending].map((entry) => entry.message);
    }

    /**
     * 预估「下一次请求」的消息列表（只读、无副作用；不发送、不提交 cursor、不落盘）：
     *   · 空闲 ⇒ 下一轮首步：已入账的 transcript + 待并入 pending + 队列里还没消费的消息；
     *   · 运行中 ⇒ 当前轮下一步：transcript + 本轮已发出/已产出的条目（含已落 transcript 的增量）；
     * 末尾按 `prepareStep` 的口径接上 `deltaText`（非空时）。
     *
     * 与真发出去的那份共用同一批组装函数（去重 / 悬空 tool-call 修复 / 附件说明），
     * 所以「预估」与「实际」不会各拼一套。
     */
    async previewNextMessages(options: { deltaText?: string; draftText?: string } = {}): Promise<ModelMessage[]> {
        const initialUser = this.initialUserOf();
        const initialEntries: TranscriptEntry[] =
            initialUser === null ? [] : [{ message: { role: 'user', content: initialUser }, origin: 'note' }];
        const base =
            this.liveTurn !== null
                ? dropRetriedUserDuplicates([
                      ...initialEntries,
                      ...this.transcript,
                      ...this.liveTurn.userEntries,
                      ...this.liveTurn.produced,
                  ])
                : dropRetriedUserDuplicates([
                      ...initialEntries,
                      ...this.transcript,
                      ...this.pending,
                      ...this.userEntriesOf(this.queue),
                  ]);
        const repaired = repairDanglingToolCalls(base);
        const hasVision = this.deps.hasVision?.(this.modelKey) ?? false;
        const messages = await Promise.all(
            repaired.map((entry) =>
                messageWithAttachments(entry, {
                    hasVision,
                    ...(this.deps.attachmentPath === undefined ? {} : { pathOf: this.deps.attachmentPath }),
                }),
            ),
        );
        // 顺序与真发一致：输入框草稿（若发送 = 队列里的 user 消息）在下一步变量增量之前
        const draftText = options.draftText ?? '';
        const draftMessage: ModelMessage = { role: 'user', content: draftText };
        const withDraft = draftText === '' ? messages : [...messages, draftMessage];
        const deltaText = options.deltaText ?? '';
        if (deltaText === '') return withDraft;
        const deltaMessage: ModelMessage = { role: 'user', content: deltaText };
        return [...withDraft, deltaMessage];
    }

    /** 队列项 → 本轮用户条目（真发与预估共用一份；堆物消息先在入队时定稿信封） */
    private userEntriesOf(items: readonly QueueItem[]): TranscriptEntry[] {
        return items
            .filter((item) => item.alreadyInContext !== true)
            .map((item) => ({
                message: { role: 'user', content: item.prompt ?? item.text },
                origin: 'public',
                ...(item.parts === undefined ? {} : { envelope: item.parts }),
                ...(item.turn === undefined ? {} : { turn: item.turn.turn }),
                ...(item.entry === undefined ? {} : { seq: item.entry.seq }),
                // 房间跟着走（2026-12-09）：`seq` 是各房自己的计数，只存数字没法区分来源
                ...(item.entry === undefined ? {} : { chat: this.deps.chatId }),
                ...(item.attachments === undefined ? {} : { attachments: item.attachments }),
            }));
    }

    /**
     * 记一次 vision 子请求的 usage（read_image 内部 generateText 回传）。
     *
     * 它**不进上下文水位**（图片不在主 transcript 里），但必须进本轮结算/花费：
     * 否则界面上的 tokens / 金额只算主请求，读图那次调用完全不可见。
     */
    async recordVisionUsage(
        usage: TokenUsage,
        modelKey: string = this.effectiveModelKey(),
        meta?: { durationMs?: number; finishReason?: string; startedAt?: number },
    ): Promise<void> {
        const key = effectiveModelKeyOf(modelKey);
        const priced = this.turnCostOf(usage, Date.now(), key);
        const active = this.activeTurn;
        // 本请求的预检判定在入口就消费掉：轮外丢弃、轮内随这条 usage 落账（u11）
        const prefixVerdict = this.pendingRequestVerdict;
        this.pendingRequestVerdict = undefined;
        // 轮外（没有归属的轮）：只记在内存里给下一轮的结算求和，**不落盘也不广播** ——
        // 没有 turnId 的事件到不了任何一条轮次下，硬发一个空 turnId 只会在界面状态里
        // 造出一条无主的轮（`\u0000<botId>` 键），永远不消失。
        if (active === null) {
            this.visionCalls.push({
                modelKey: key,
                usage,
                ...(priced?.cost === undefined ? {} : { cost: priced.cost }),
            });
            return;
        }
        this.visionCalls.push({ modelKey: key, usage, ...(priced?.cost === undefined ? {} : { cost: priced.cost }) });
        // 视觉子请求也是真花钱的一次请求：照主请求的规矩落 journal + 实时广播，
        // 否则「读图那次」在崩溃恢复与轮中显示里都不存在（只在轮末结算行里露面）。
        await this.deps.journal?.usage({
            turn: this.turnNow,
            turnId: active.turnId,
            step: this.stepUsages.length,
            modelKey: key,
            usage,
            kind: 'vision',
            ...(priced?.cost === undefined ? {} : { cost: priced.cost }),
            // 耗时 / 收尾原因：执行 / debug 表的「总耗时」「结束」列（2026-12-19 用户：看图请求没有耗时？）
            ...(meta?.durationMs === undefined ? {} : { durationMs: meta.durationMs }),
            ...(meta?.startedAt === undefined ? {} : { startedAt: meta.startedAt }),
            ...(meta?.finishReason === undefined ? {} : { finishReason: meta.finishReason, status: 'ok' as const }),
            ...(this.deps.appVersion === undefined ? {} : { appVersion: this.deps.appVersion }),
            ...(prefixVerdict === undefined ? {} : { prefixVerdict }),
        });
        this.emit({
            type: 'usage',
            turnId: active.turnId,
            step: this.stepUsages.length,
            modelKey: key,
            usage,
            kind: 'vision',
            ...(priced?.cost === undefined ? {} : { cost: priced.cost }),
            running: this.usageRunning(),
        });
    }

    /**
     * 本轮到现在为止的累计（主请求各步 + 视觉子请求）：界面实时显示与 journal 求和同一口径。
     *
     * 金额必须把 vision 也算上 —— 否则 tokens 含读图、金额不含，两个数说的不是同一件事
     * （轮末 `turnCosts()` 会把 vision 加回来，于是「进行中比结算少一截」，看着像金额回退）。
     */
    private usageRunning(): { usage: TokenUsage; cost?: number; requests: number } {
        // 续跑时从崩溃前那一段起步：界面上的数字不该在续跑开始那一刻「跌回 0」
        let usage: TokenUsage = this.resumedUsage?.usage ?? { inputTokens: 0, outputTokens: 0 };
        let cost: number | undefined = this.resumedUsage?.cost;
        let requests = this.resumedUsage?.requests ?? 0;
        for (const step of this.stepUsages) {
            usage = addTokenUsage(usage, step.usage) ?? usage;
            if (step.cost !== undefined) cost = (cost ?? 0) + step.cost;
            requests += 1;
        }
        for (const call of this.visionCalls) {
            usage = addTokenUsage(usage, call.usage) ?? usage;
            if (call.cost !== undefined) cost = (cost ?? 0) + call.cost;
            requests += 1;
        }
        return { usage, ...(cost === undefined ? {} : { cost }), requests };
    }

    /** 主请求 + vision 子请求的总 usage；两边都没有 = undefined */
    private totalTurnUsage(): TokenUsage | undefined {
        // 优先用**请求级明细**求和：它是每步当场落盘的那份（失败轮、崩溃恢复都靠它），
        // `turnUsage`（onUsage 的整轮值）只在没有明细时兜底（老路径 / 直接喂 onUsage 的测试）。
        // 续跑的轮从「崩溃前已花」起步（`resumedUsage`）—— 那些 token 真花过，不能不算。
        let total: TokenUsage | undefined = this.resumedUsage?.usage;
        for (const step of this.stepUsages) total = addTokenUsage(total, step.usage);
        if (total === undefined) total = this.turnUsage;
        for (const call of this.visionCalls) total = addTokenUsage(total, call.usage);
        return total;
    }

    /** 主请求 + 各 vision 子请求分别按各自模型的价目结算；金额相加 */
    private turnCosts(endedAt: number): { pricing?: TurnPricing; cost?: number } {
        // 有**请求级明细**时只做求和：金额在每步那一刻就按**当时的价目**算好并落盘了，
        // 这里重算一遍会拿到「现在」的价 —— 与 journal 里写下的账打架。
        if (this.stepUsages.length > 0) {
            // 主请求：直接用每步落盘前算好的金额（与 journal 里写的账一致）
            const mainCosts = this.stepUsages
                .map((step) => step.cost)
                .filter((cost): cost is number => cost !== undefined);
            const mainPricing = this.stepUsages.find((step) => step.pricing !== undefined)?.pricing;
            // 崩溃前那一段的金额（已按当时价目算好并落盘）
            const resumedCost = this.resumedUsage?.cost;
            // vision：它们不在 `stepUsages` 里（不进上下文），但钱要算。
            // 注意不能「主请求无价目就直接返回 {}」—— 那样会把 vision 那部分也吞掉。
            const vision = this.visionCalls
                .map((call) => this.turnCostOf(call.usage, endedAt, call.modelKey))
                .filter((item): item is NonNullable<typeof item> => item !== undefined);
            const costs = [
                ...mainCosts,
                ...vision.map((item) => item.cost).filter((cost): cost is number => cost !== undefined),
                ...(resumedCost === undefined ? [] : [resumedCost]),
            ];
            const pricing = mainPricing ?? vision[0]?.pricing;
            return {
                ...(pricing === undefined
                    ? {}
                    : {
                          pricing: {
                              ...pricing,
                              ...(vision.length === 0 ? {} : { vision: vision.map((item) => item.pricing) }),
                          },
                      }),
                ...(costs.length === 0 ? {} : { cost: costs.reduce((sum, cost) => sum + cost, 0) }),
            };
        }
        const main = this.turnCostOf(this.turnUsage, endedAt, this.effectiveModelKey());
        const vision = this.visionCalls
            .map((call) => this.turnCostOf(call.usage, endedAt, call.modelKey))
            .filter((item): item is NonNullable<typeof item> => item !== undefined);
        if (main === undefined && vision.length === 0 && this.resumedUsage?.cost === undefined) return {};
        const pricing = main?.pricing ?? vision[0]?.pricing;
        const costs = [main?.cost, ...vision.map((item) => item.cost), this.resumedUsage?.cost].filter(
            (cost): cost is number => cost !== undefined,
        );
        return {
            ...(pricing === undefined
                ? {}
                : {
                      pricing: {
                          ...pricing,
                          ...(vision.length === 0 ? {} : { vision: vision.map((item) => item.pricing) }),
                      },
                  }),
            ...(costs.length === 0 ? {} : { cost: costs.reduce((sum, cost) => sum + cost, 0) }),
        };
    }

    /**
     * 自量（上下文变量 `self` 的值）：窗口占用 / 上一步消耗 / 本轮累计。
     *
     * **取数就在这一层**：只有 session 同时知道「上一步多大」（`lastUsage`，来自
     * `onContextUsage`，是**最后一步**而不是多步之和）与「本轮花了多少」（`stepUsages`
     * + `resumedUsage`，与结算行同一口径）。放到宿主侧去凑，三个数会各算一套。
     *
     * 返回 `undefined` = 一条数都给不出（新进程、一步还没跑过）⇒ 整节缺席。
     * 缺的子项也缺席：`window` 要窗口上限、`turn.cost` 要价目表 —— **不补 0**。
     */
    selfValue(): SelfValue | undefined {
        // 「上一步」取**本轮最近一步的完整用量**（`stepUsages` 带缓存桶），退到 `lastUsage`
        // （`onContextUsage` 给的最后一步，跨轮 / 跨重启还有）——
        // 前者能算命中率，后者只能算窗口占用。两个都没有 = 新进程首步 ⇒ 缺席。
        const lastStep = this.stepUsages.at(-1);
        const last = lastStep?.usage ?? this.lastUsage;
        const running = this.usageRunning();
        return buildSelfValue({
            last: last === undefined ? null : last,
            contextLimit: this.windowTokensOf() ?? null,
            turnSteps: this.stepUsages.length + (this.resumedUsage?.requests ?? 0),
            turnCost: running.cost ?? null,
            // 无价目的步数：`stepUsages` 里没算的钱不算进 cost，但得说清是「部分和」
            turnUnpriced: this.stepUsages.filter((step) => step.cost === undefined).length,
        });
    }

    stats(): SessionStats {
        // 待并入的公共条目也算"当前上下文"，否则长时间没跑的 bot 看起来是空的
        const entries = [...this.transcript, ...this.pending];
        const summary = this.currentSummary();
        const windowTokens = this.windowTokensOf();
        // 「当前历史轮次数」= transcript/pending 里出现过的不同 turn（note 没 turn，不计）
        const turns = new Set(entries.flatMap((entry) => (entry.turn === undefined ? [] : [entry.turn]))).size;
        return {
            entries: entries.length,
            turns,
            chars: estimateChars(entries),
            tokens: estimateTokens(entries),
            budget: this.budgetWith({}),
            ...(windowTokens === undefined ? {} : { windowTokens }),
            collapsed: this.collapsed,
            compactions: this.events.length,
            ...(this.events.at(-1) === undefined ? {} : { lastCompactAt: this.events.at(-1)!.at }),
            strategy: this.compactor.name,
            ...(summary === undefined ? {} : { summary }),
            ...(this.lastUsage === undefined ? {} : { usage: this.lastUsage }),
        };
    }

    /** 上下文首条说明里的摘要正文（压缩之后模型实际看到的承接信息） */
    private currentSummary(): string | undefined {
        const head = this.transcript[0];
        if (head?.origin !== 'note') return undefined;
        // 新条目从结构里取（说明条本身是信封，剥不了 YAML 前缀）；
        // 老快照只有正文 —— 退回旧的前缀剪法，兼容已落盘的会话。
        if (head.summary !== undefined) return head.summary.trim() === '' ? undefined : head.summary;
        const content = head.message.content;
        const text = typeof content === 'string' ? content : '';
        const body = text.replace(COLLAPSED_PREFIX, '').trim();
        return body === '' ? undefined : body;
    }

    compactions(): readonly CompactEvent[] {
        return this.events;
    }

    /**
     * 压缩成本预估（面板显示用，**零副作用**）。
     *
     * 2026-12-17 用户口径（修订）：摘要的独立 tab 保留，但**核算时不单独显示摘要消耗** ——
     * 预估分两段（`compress` / `after`，另保留 `noCompress` 供对比）：
     *   · `compress`：压缩成本 —— 执行当前选项这一下的花费：
     *       - 找回记忆（不摘要）：折叠本身不调 LLM（$0），但压完会立刻叫醒 bot 做自查
     *         （一整个多步轮）—— 保留轮次（缓存已失效 → 全价）+ 自查多步预估值
     *         （按生产日志案例估，见 `SELFCHECK_SAMPLE_*`）；
     *       - 摘要：先叫醒 bot 写检查点（旧全上下文 + 指令），调 compress 落盘后同一轮还要收尾回复
     *         （折叠下轮生效 ⇒ 这一笔仍是旧全上下文 + 摘要/工具结果）—— 共 2 次全上下文请求；
     *   · `after`：压缩后下一请求的输入（固定开销 + 折叠说明/摘要 + 保留区；两档成本 = `nextTokens`）。
     *   · `noCompress`：不压缩，下一请求 = 固定开销 + 当前全部上下文。
     * 各场景都给 tokens + 两档成本（缓存全命中 cacheRead 价 / 缓存全过期 input 全价，**含峰谷倍率**）。
     * 缓存 TTL 不可预测（实测同一次压缩两笔请求可 0% / 99.3% 命中）—— 给区间，不给单点。
     * `fixedTokens` 走 `instructionsOf` 与 runAgent 同一份 system 拼法 + 工具声明估算（以前没算它，
     * 保留 0 轮时把金额算成 $0）。全是估算（仅输入，不含输出），不是 provider 账单。
     */
    compactEstimate(options: { keepTurns?: number; summarize?: boolean } = {}): CompactEstimate {
        const keepTurns = options.keepTurns ?? this.budgetWith({}).keepTurns;
        const summarize = options.summarize === true;
        const tokens = estimateTokens(this.transcript);
        const retainedTokens = Math.min(tokens, retainTokensForTurns(this.transcript, keepTurns));
        const foldTokens = Math.max(0, tokens - retainedTokens);
        // 固定开销：system 与 runAgent 同一份拼法 + 工具声明（每请求都带）
        // → 纯读（'estimate'）：估算时许不能消费一次性混沌注入（如 undetected-break）
        const systemContext = this.systemContextOf('estimate');
        const systemText = instructionsOf({
            ...(systemContext === undefined ? {} : { systemContext }),
            ...(this.deps.systemNote === undefined ? {} : { systemNote: this.deps.systemNote }),
            ...(this.deps.toolsHint === undefined ? {} : { toolsHint: this.deps.toolsHint }),
        });
        const fixedTokens =
            estimateMessagesTokens([{ role: 'system', content: systemText }]) + estimateToolsTokens(this.deps.tools);
        const noteTokens = estimateTokensOf(collapsedNoteHead(this.collapsed));
        const compressedContextTokens = fixedTokens + retainedTokens + noteTokens;

        // 不压缩：下一请求带当前全部上下文
        const noCompressTokens = fixedTokens + tokens;
        let compressTokens: number;
        let nextTokens: number;
        if (summarize) {
            // 第 1 次：叫醒 bot 写检查点（旧全上下文 + 摘要指令）
            const promptTokens = fixedTokens + tokens + estimateTokensOf(compactInstruction(keepTurns));
            // 第 2 次：同轮收尾回复（折叠下轮生效 ⇒ 依旧是旧上下文 + 摘要/工具结果）
            const wrapUpTokens = promptTokens + SUMMARY_DRAFT_TOKENS + COMPACT_WRAP_UP_TOKENS;
            compressTokens = promptTokens + wrapUpTokens;
            // 压缩后的下一请求：保留区 + 折叠说明（含摘要正文）
            nextTokens = compressedContextTokens + SUMMARY_DRAFT_TOKENS;
        } else {
            // 找回记忆：折叠本身不调 LLM，但压完立刻叫醒 bot 自查（多步轮）——
            // 保留轮次（缓存失效） + 自查多步预估值（日志案例，见下方 SELFCHECK_SAMPLE_*）
            const instructionTokens = estimateTokensOf(selfcheckInstruction(keepTurns, 0, 'manual', this.deps.chatId));
            nextTokens = compressedContextTokens + instructionTokens;
            compressTokens = retainedTokens + SELFCHECK_SAMPLE_INPUT_TOKENS;
        }

        // 房间没定模型时实际用的是数据根的 defaultModel —— 价目也按「真正会用到的那个模型」查
        const rates = modelRatesOf(effectiveModelKeyOf(this.modelKey));
        const at = new Date();
        const costOfTokens = (inputTokens: number, cacheRead: boolean): number | undefined => {
            if (rates?.cost === undefined) return undefined;
            const usage = cacheRead
                ? { inputTokens, cacheReadTokens: inputTokens, outputTokens: 0 }
                : { inputTokens, outputTokens: 0 };
            return this.deps.pricing.costOf(rates.cost, usage, {
                providerId: rates.providerId,
                modelId: rates.modelId,
                at,
            });
        };
        const forecastOf = (inputTokens: number): CompactCostForecast => {
            const cached = costOfTokens(inputTokens, true);
            const uncached = costOfTokens(inputTokens, false);
            return {
                tokens: inputTokens,
                ...(cached === undefined ? {} : { cached }),
                ...(uncached === undefined ? {} : { uncached }),
            };
        };

        const costOfUsage = (
            inputTokens: number,
            cacheReadTokens: number,
            outputTokens: number,
        ): number | undefined => {
            if (rates?.cost === undefined) return undefined;
            return this.deps.pricing.costOf(
                rates.cost,
                { inputTokens, cacheReadTokens, outputTokens },
                { providerId: rates.providerId, modelId: rates.modelId, at },
            );
        };

        // 压缩成本 / 压缩后成本：
        //   · 找回记忆：压缩成本 = 保留轮次（前缀变了 → 缓存失效，按全价）+ 自查多步预估值
        //     （生产日志案例：turn-mxr5xzfx 6 步合计输入 196,481 tok，其中 cacheRead 168,704 /
        //      非缓存 27,777、输出 1,963；turn-mxrilmq2 4 步 189,225 tok，cacheRead 162,048 /
        //      输出 2,649）；有缓存档按案例的真实 token 构成算（不是全命中）。
        //     压缩后成本 = 下一请求（= nextTokens 两档）。
        //   · 摘要：压缩成本 = 2 次全上下文请求；压缩后成本 = 下一请求（nextTokens 两档）。
        let compress: CompactCostForecast;
        let after: CompactCostForecast;
        if (summarize) {
            compress = forecastOf(compressTokens);
            after = forecastOf(nextTokens);
        } else {
            const sampleHit = costOfUsage(
                SELFCHECK_SAMPLE_INPUT_TOKENS,
                SELFCHECK_SAMPLE_CACHE_READ_TOKENS,
                SELFCHECK_SAMPLE_OUTPUT_TOKENS,
            );
            const retainedMiss = costOfTokens(retainedTokens, false);
            const cached = retainedMiss === undefined || sampleHit === undefined ? undefined : retainedMiss + sampleHit;
            const uncached = costOfUsage(compressTokens, 0, SELFCHECK_SAMPLE_OUTPUT_TOKENS);
            compress = {
                tokens: compressTokens,
                ...(cached === undefined ? {} : { cached }),
                ...(uncached === undefined ? {} : { uncached }),
            };
            after = forecastOf(nextTokens);
        }
        return {
            tokens,
            retainedTokens,
            foldTokens,
            fixedTokens,
            noCompress: forecastOf(noCompressTokens),
            compress,
            after,
            nextTokens,
        };
    }

    /** 持久化快照（房间在每轮结束 / 压缩后落盘） */
    snapshot(): {
        turn: number;
        collapsed: number;
        entries: TranscriptEntry[];
        logSeqs: Record<string, number>;
        usage?: TokenUsage;
    } {
        return {
            turn: this.turnNow,
            collapsed: this.collapsed,
            entries: [...this.transcript],
            logSeqs: Object.fromEntries(this.logSeqs),
            ...(this.lastUsage === undefined ? {} : { usage: this.lastUsage }),
        };
    }

    /** 把某个房间的水位推到至少 seq（按房单调；0 / 缺省什么都不做） */
    private bumpLogSeq(chat: string | undefined, seq: number | undefined): void {
        if (chat === undefined || seq === undefined) return;
        if (seq <= (this.logSeqs.get(chat) ?? 0)) return;
        this.logSeqs.set(chat, seq);
    }

    /**
     * 这条公共条目是不是已经在自己上下文里了。
     *
     * **按 `(房间, 序号)` 精确查 transcript / pending**，不能只看水位：老库里那批水位是旧语义
     * （房间 lastSeq）写的，它可能已经越过一条其实没读过的消息 —— 只看水位就和旧写法一样丢。
     *
     * 为什么必须带房间（2026-12-09）：`seq` 是房间自己的计数（各房都从 1 开始），
     * 一个 bot 同时挂多个房时，只比数字会把别的房间的同号条目当成本条 ⇒ 这条不投。
     */
    private hasInContext(chat: string | undefined, seq: number | undefined): boolean {
        if (seq === undefined) return false;
        /*
         * 老条目**没有 `chat`**（这个字段 2026-12-09 才加）：它们不属于任何房间的序号空间，
         * 所以不参与匹配 —— 宁可重启后重复一回，也不能让它们把某个房的真消息顶掉
         * （这正是本次事故的形态）。重复由回放水位兜住，见 `session-journal` 的 `logSeqs` 兼容读法。
         */
        const same = (entry: TranscriptEntry): boolean => entry.seq === seq && (entry.chat ?? entry.room) === chat;
        if (this.pending.some(same)) return true;
        return this.transcript.some(same);
    }

    /** 房间公共条目 → 自己这一侧的一条消息；不触发任何运行 */
    ingest(entry: TimelineEntry): void {
        const parts = envelopePartsOf(entry, this.deps.bot.id);
        if (parts === null) return;
        this.pending.push({
            message: { role: 'user', content: renderParts(parts) },
            // **结构跟着走**：带附件的条目在组装请求时要把附件说明并进 chat 正文
            //（`session-images`），没有它就只能接在 YAML 后面 —— 整份不再是合法 YAML。
            envelope: parts,
            origin: 'public',
            seq: entry.seq,
            // 房间跟着条目走：`seq` 只有和房间一起才唯一（2026-12-09 seq 撞号）
            chat: this.deps.chatId,
            ...(entry.turn === undefined ? {} : { turn: entry.turn }),
            // 附件跟着走：ref 小（几百字节），落快照不心疼；字节等发请求时再读
            ...(entry.kind === 'say' && entry.attachments !== undefined && entry.attachments.length > 0
                ? { attachments: entry.attachments }
                : {}),
        });
    }

    /** 压一次（只影响自己，不触发运行）；进度事件不再有 —— 状态机已随压缩 bot 化拆除（##58） */
    async forceCompact(options: CompactOptions = {}): Promise<CompactEvent | null> {
        // 运行中不拦：transcript 只在一轮**结束时**才 push（本轮产出还在 pending 里，
        // 不参与这次压缩），所以压完不丢东西 —— 回归 `regressions.test.ts::F` 就守这条。
        // 真正要防的是**同一成员并发压两次**：现在压缩在 bot 自己那一轮里由工具串行执行，
        // 天然不会并发（手动受理 RPC 只发消息、不压）。
        const budget = this.budgetWith(options);
        const now = Date.now();
        return this.compact({
            force: true,
            origin: 'manual',
            reasonCode: 'manual',
            turn: this.turnNow,
            turnId: `force-${now.toString(36)}`,
            budget,
            compactId: options.compactId ?? `c-${now.toString(36)}`,
            ...(options.providedSummary === undefined ? {} : { providedSummary: options.providedSummary }),
            // 两态都要透传：`false` = 显式要摘要（面板上把开关打开）。
            // 以前只在 true 时才传，于是 `noSummary: false` 被启成「没传」⇒ 走默认 ——
            // 默认改成「不摘要」之后，那条路就再也切不回摘要了（2026-12-09）。
            ...(options.noSummary === undefined ? {} : { noSummary: options.noSummary }),
            ...(options.signal === undefined ? {} : { signal: options.signal }),
        });
    }

    /**
     * 「清零」：把上下文**彻底截断**（transcript 清空、一条不留，**不写**「已折叠」说明）——
     * 不摘要、不发自查指令、不叫醒 bot（2026-12-16 用户：有些对话不需要上下文）。
     *
     * 与 `forceCompact` 的区别：那是「折叠 + 留说明/摘要/自查」，这是「当没发生过」：
     *   · transcript 清空，`collapsed` / `lastUsage` 归零（下一轮从零开始算）；
     *   · 立刻落空快照（checkpoint）—— 重启后不会把旧历史恢复回来；
     *   · 水位（logSeqs）**不动**：房间里的旧消息不会重新灌进上下文，之后的新消息照常进。
     *
     * @returns 被清掉的条目数（0 = 本来就是空的，什么都没做）
     */
    async resetContext(): Promise<number> {
        const dropped = this.transcript.length;
        if (dropped === 0) return 0;
        this.transcript = [];
        this.collapsed = 0;
        this.lastUsage = undefined;
        await this.deps.journal?.step({
            turn: this.turnNow,
            turnId: `reset-${Date.now().toString(36)}`,
            step: 'context-reset',
            text: `上下文清零：丢弃 ${dropped} 条`,
        });
        // 保留上一轮的 `closedTurnId`：清零不是「一轮收尾」—— 丢了它，恢复侧会把
        // 「已跑完但投递还停在 pending」的那句当成没跑过重发（见 bot-runtime.recover 的 H4）。
        const closedTurnId = (await this.deps.journal?.load())?.closedTurnId;
        await this.deps.journal?.commit({
            ...this.snapshot(),
            ...(closedTurnId === undefined ? {} : { closedTurnId }),
        });
        return dropped;
    }

    /** 投一条消息；返回的 promise 在它所属 turn 结束时 resolve */
    post(input: {
        messageId: string;
        text: string;
        /**
         * 这句话**是谁说的** → 信封的 `chat[].from`（`human:<名>` / `agent:<名>`）。
         *
         * 不给（或给了非 human/bot/system）就按 `kind` 兜底：`system` = `agent:system`、
         * 其余当人。兜底只在测试 / 无房间身份的一性次调用上发生 —— 生产路径由房间给。
         */
        author?: Author;
        /**
         * 这条投递其实是一件**机器事件**（job-done / compact / 账本变更）：
         * 给它就只产 `notify:` 段，**不进 chat**（见 user-envelope.ts 头注）。
         */
        notify?: NotifyItem;
        /** 这条从别的房间转过来的：chat 项带 `chat`，模型才知道属于哪边 */
        origin?: EventOrigin | undefined;
        kind?: MessageKind;
        turn?: Turn;
        entry?: TimelineEntry;
        /**
         * 这条消息已经在自己的上下文里了：置 true 时不再把它作为本轮 prompt 的 user 消息追加一次。
         *
         * 不给就**自己看**（序号在 pending 里 / 已进 transcript）—— 崩溃恢复那条路原先由
         * 房间无条件传 true（“公共日志回放时已经读到了”），可水位一旦越过它回放根本不会带它，
         * 这一句就把它从 prompt 里抹掉了：消息凭空消失（见 hasInContext）。
         */
        alreadyInContext?: boolean;
    }): Promise<void> {
        const kind = input.kind ?? 'human';
        const alreadyInContext = input.alreadyInContext ?? this.hasInContext(this.deps.chatId, input.entry?.seq);
        const { promise, resolve } = withResolve();
        /*
         * 信封的**结构来源**：有公共条目就以条目为准。
         *
         * 为什么不全靠调用方传参：一条消息有三条投递路径 —— 首投、崩溃重投、非收件人 ingest
         * —— 只有「条目」是三路共用的事实。直接从条目取，三条路径就不可能再分叉
         * （上一版重投只从条目捞了 author，于是 `chat[].chat` / notify 在重启后全丢）。
         */
        const parts =
            (input.entry === undefined ? null : envelopePartsOf(input.entry, this.deps.bot.id)) ??
            envelopeOf({
                text: input.text,
                author: input.author ?? {
                    id: kind === 'system' ? 'agent:system' : 'human',
                    name: kind === 'system' ? 'system' : 'human',
                    color: '',
                    role: kind === 'system' ? 'system' : 'human',
                },
                notify: input.notify,
                origin: input.origin,
            });
        const prompt = renderParts(parts);
        // 附件从条目自己取：`say` 与「崩溃恢复重投」两条路都不用改调用点
        const attachments =
            input.entry?.kind === 'say' && input.entry.attachments !== undefined && input.entry.attachments.length > 0
                ? input.entry.attachments
                : undefined;

        // 正在跑且是人的话：直接交给 SDK，在下一个 step 边界插入。
        //
        // **但带附件的不能走 steer**：`steer()` 只能插文本，图会在这一轮里凭空消失
        // （既没进 transcript、也没进 SDK 的上下文，要等重启回放才回来）。
        // 降成入队 —— 下一轮带着图一起跑，代价是晚一点回答，换来的是图不丢。
        if (this.running && kind === 'human' && this.steering !== null && attachments === undefined) {
            this.emit({ type: 'delivery', messageId: input.messageId, state: 'working' });
            // 插话没成功（含 steer 自己抛错）的兜底：**退回队列，等下一轮**（状态图里的
            // `working --requeue--> pending`）。
            //
            // 2026-11-28 之前的写法是「只有 keepOnCancel 才顺延，否则丢弃 + done+failed」，
            // 而 keepOnCancel 只在 `cancel({keepQueue:true})` 时为真 —— UI 根本没有任何入口
            // 传那个参数，所以「顺延」那条分支是死代码，**所有 steer 失败都在丢消息**。
            // 一条消息只尝试一次 steer（退回队列后由 pump 当普通消息取走），不会死循环。
            const fallback = (): void => {
                this.queue.push({
                    messageId: input.messageId,
                    text: input.text,
                    prompt,
                    parts,
                    kind,
                    turn: input.turn,
                    entry: input.entry,
                    alreadyInContext,
                    resolve,
                });
                this.emit({ type: 'delivery', messageId: input.messageId, state: 'pending' });
                // 这条路径只在 runTurn 退出之后才可能走到，pump 已经停了：
                // 不叫一次 pump 的话消息会一直停在 pending（要等用户再发一条才动）
                void this.pump();
            };
            void this.steering
                // 插进本轮的是**信封**（与队列那条同字节）：模型在同一个地方读到同一种形状
                .steer(prompt, { id: input.messageId })
                .then((outcome) => {
                    if (outcome.type === 'delivered') {
                        // 注意**不推水位**：它插进的是 SDK 在跑的那轮上下文，没进 transcript、
                        // 也不在任何快照里 —— 此刻推水位，重启后回放就不会补它，模型下一次
                        // 只看到自己的回复而看不到这条插话。宁可重启后重复一回，也不能少。
                        this.emit({ type: 'delivery', messageId: input.messageId, state: 'delivered' });
                        return;
                    }
                    fallback();
                })
                .catch(() => fallback());
            this.pendingResolvers.push(resolve);
            return promise;
        }

        this.queue.push({
            messageId: input.messageId,
            text: input.text,
            prompt,
            parts,
            ...(attachments === undefined ? {} : { attachments }),
            kind,
            turn: input.turn,
            entry: input.entry,
            alreadyInContext,
            resolve,
        });
        void this.pump();
        return promise;
    }

    /** 发一条 item 事件（入口只有一个，投影 / 工具回填等多处都走它） */
    private emitItem(item: Item): void {
        this.emit({ type: 'item', item });
    }

    /**
     * 停止当前这一轮。
     *
     * 队列里还没被处理的消息**标 `cancelled` 并 resolve**（用户 2026-11-28：取消不是失败，
     * 也不该让它永远停在 pending/working）。以前这里只是 `item.resolve()` —— 状态没人写，
     * 那些投递就永久挂在 `working`，UI 上表现为房间一直有东西在跑。
     *
     * `keepQueue` 那个参数已删（2026-11-28）：UI 从来没有入口传它，恒为 false，
     * 留着只会让「顺延下一轮」看起来像个可选项，实际是死代码。
     */
    cancel(): void {
        const rest = this.queue.splice(0, this.queue.length);
        for (const item of rest) {
            this.emit({ type: 'delivery', messageId: item.messageId, state: 'cancelled' });
            item.resolve();
        }
        this.abort?.abort();
    }

    /**
     * 走 steer 那一路的 post() 的 resolve，等**它所属的这一轮**收尾时统一叫醒。
     *
     * 以前这份清单在 `pump()` 的 finally 里清 —— 那是「整个队列跑完」而不是「这一轮跑完」：
     * 插话成功之后队列里又来了新消息时，这条 promise 要挂到所有后续轮次都跑完才 resolve。
     * 生产看不出来（server 是 `void actor.say()` 受理即返），但 `await chat.say()` 的调用方
     * （测试、将来的 CLI）会挂住。改到 `runTurn` 的 finally，语义就是注释里写的那个。
     */
    private pendingResolvers: Array<() => void> = [];

    private get compactor(): Compactor {
        return (
            this.deps.compactor ??
            createSummaryCompactor({
                modelKey: () => this.modelKey,
                sessionId: this.deps.bot.id,
                providerStrategies: this.deps.providerStrategies,
            })
        );
    }

    private budgetWith(options: CompactOptions): CompactionBudget {
        return {
            keepTurns: options.keepTurns ?? this.deps.budget?.keepTurns ?? DEFAULT_BUDGET.keepTurns,
        };
    }

    /**
     * 当前模型的上下文窗口（token）。
     *
     * 自动压缩的**唯一输入**：水位、保留量、空转判据全由它派生（判据在 `@diy-agent/compaction`）。
     * 未知 = 自动压缩不触发 —— 猜一个窗口的代价是「要么永不压、要么一压到底」。
     */
    private windowTokensOf(): number | undefined {
        // 按「真正会用的模型」查：房间没单独定模型时实际用的是数据根 defaultModel
        // （按空串查会得到 undefined → 面板显示「窗口未知」、自动压缩也不触发）
        return this.deps.windowTokens ?? contextWindowOf(effectiveModelKeyOf(this.modelKey));
    }

    /**
     * 这一轮花了多少钱（USD）。
     *
     * 价目走模型目录（`modelRatesOf`），算钱走 `@diy-agent/llm-provider/cost`（含峰谷倍率）——
     * 两处都不在这里实现，本函数只负责把「模型键 + 用量 + 时刻」三样接上。
     *
     * 拿不到（模型不在目录 / 没配价目 / 本轮没报 usage）⇒ `undefined`，**不写 0**：
     * 0 是「免费」，缺席是「不知道」，界面上一个显示 $0.0000、一个显示「—」。
     */
    private turnCostOf(
        usage: TokenUsage | undefined,
        at: number,
        modelKey: string,
    ): { pricing: TurnPricing; cost?: number } | undefined {
        if (usage === undefined) return undefined;
        const rates = modelRatesOf(modelKey);
        if (rates === undefined) return undefined;
        const when = new Date(at);
        const multiplier = this.deps.pricing.multiplierOf(
            { providerId: rates.providerId, modelId: rates.modelId },
            when,
        );
        return {
            // 快照只说「按什么价算的」，金额单独给（同一件事存两份就有两个会漂的真相）
            pricing: {
                providerId: rates.providerId,
                modelId: rates.modelId,
                multiplier: {
                    factor: multiplier.factor,
                    ...(multiplier.label === undefined ? {} : { label: multiplier.label }),
                },
                // 快照只存**参与这次算价的四档**：tiers / audio / reasoning 还没接进计价，
                // 存进每条轮次只会让快照无谓变大，还会让人以为当时按它们算过
                ...(rates.cost === undefined ? {} : { rates: basicRatesOf(rates.cost) }),
            },
            ...(rates.cost === undefined
                ? {}
                : {
                      cost: this.deps.pricing.costOf(rates.cost, usage, {
                          providerId: rates.providerId,
                          modelId: rates.modelId,
                          at: when,
                      }),
                  }),
        };
    }

    private async pump(): Promise<void> {
        if (this.running) return;
        this.running = true;
        this.emit({ type: 'busy', busy: true });
        try {
            while (this.queue.length > 0) {
                /*
                 * 按**预分配的轮次**分桶（2026-12-19 裁）：不同 turnId 的队列项不并进同一轮。
                 * 以前把整个 queue 一把 splice 走，`runTurn` 取 `items[0].turn`，后面的
                 * 预分配 turn（loop 的下一轮 / step_next / 作业通知）被吞掉 —— turnId 对不上，
                 * 报告被拒、loop 悬空。没预分配 turn 的普通消息照旧并进这一批。
                 */
                const firstTurnId = this.queue[0]?.turn?.turnId;
                let take = 1;
                while (take < this.queue.length) {
                    const next = this.queue[take]!;
                    if (next.turn !== undefined && next.turn.turnId !== firstTurnId) break;
                    take += 1;
                }
                const items = this.queue.splice(0, take);
                // **取走即算 working**：不等 `runTurn` 里压缩/读附件那一串跑完。
                // 否则中间那段（`busy` 已 true、投递还是 `pending`）UI 会写
                // 「在跑却在排队」（2026-11-26 报的就是这个形状）。
                for (const item of items) this.emit({ type: 'delivery', messageId: item.messageId, state: 'working' });
                await this.runTurn(items);
            }
        } finally {
            this.running = false;
            this.steering = null;
            this.emit({ type: 'busy', busy: false });
            this.reschedulePump();
        }
    }

    /**
     * `pump` 的 while 正常退出时 `queue` 必为空（循环条件），所以**还剩消息就一定是异常路径**。
     *
     * 2026-11-28 实证：job 结束通知在 queue 里躺了 65 分钟没人消费 —— 界面显示「作业结束」，
     * bot 什么都没收到，而全日志 error 级 0 条（异常被 `void this.pump()` 吞了）。
     * 这里重新起一轮；连试 3 次还不行就出声停下 —— 静默重试等于把问题藏得更深。
     */
    private reschedulePump(): void {
        if (this.queue.length === 0) {
            this.pumpRetries = 0;
            return;
        }
        if (this.pumpRetries >= 3) {
            turnLog.emit({
                severityNumber: SeverityNumber.WARN,
                body: '队列连续多次没消费掉，停止自动重试',
                attributes: { botId: this.deps.bot.id, retries: this.pumpRetries, queued: this.queue.length },
            });
            return;
        }
        this.pumpRetries += 1;
        // setTimeout 而非 microtask：持续抛错时也得让事件循环喘口气，否则会热循环
        setTimeout(() => void this.pump(), 100);
    }

    private async runTurn(items: QueueItem[]): Promise<void> {
        const assigned = items[0]?.turn;
        /*
         * 排队时预分配的轮若**已经收尾**（上一批跑完 / 报错 `turn.end` 之后队列里还留着绑在它
         * 上面的消息），不能沿用：`openTurn` 的 UPSERT 不清 `ended_at`，同一个 turnId 再跑会造出
         * 「磁盘上已收尾、实际还在跑」的轮 —— openTurns / interruptedByChat 都看不见它，
         * 重启后恢复清单漏列、recover 按 closedTurnId 把投递标 delivered 不续跑（2026-12-29 报）。
         * 与 #904「续跑开新轮」同一口径：这里开新轮，并把这一批的投递也跟着改绑。
         */
        const stale = assigned !== undefined && this.endedTurnIds.has(assigned.turnId);
        const turn = assigned !== undefined && !stale ? assigned : await this.deps.allocateTurn();
        if (stale && assigned !== undefined) {
            for (const item of items) {
                if (item.turn?.turnId !== assigned.turnId) continue;
                item.turn = turn;
                // 先改投递行再开轮（事件按序落库）：恢复侧按 delivery.turnId 对 openTurns / closedTurnId
                this.emit({ type: 'delivery', messageId: item.messageId, state: 'working', turn });
            }
        }
        // 一轮 = 一条 trace（`diy.turn`）：日志的 trace_id / 将来的子 span（step / 工具）都挂在它下面。
        //
        // **不用 `await withTurnSpan(...)` 那种包装**：`runTurn` 的收尾时序被用例钉死
        // （`busy()` 何时变 false、delivered 何时到），多包一层 async 就多一个微任务、
        // 收尾晚一拍 —— 实测挂 6 个用例。这里只 startSpan + `context.with`（不改 promise 身份），
        // end 放进 `runTurnBody` 已有的 finally。
        const span = startTurnSpan({
            turnId: turn.turnId,
            botId: this.deps.bot.id,
            // 显示名给 `gen_ai.agent.name`：页面上按 agent 分组时能认人（缺省退回 id）
            botName: this.deps.bot.name,
            ...(this.deps.chatId === undefined ? {} : { chatId: this.deps.chatId }),
            modelKey: this.modelKey,
        });
        // `context.with` 原样返回 body 的 promise（Noop / AsyncLocalStorage 两个实现都是），
        // 不在返回链上加 `.finally` —— 那会多一个微任务，收尾就晚一拍。
        // span.end() 放在 body 自己那个 finally 的**最后一行**（同步执行，紧接着 item.resolve()）。
        return contextWithSpan(span, () => this.runTurnBody(items, turn, span));
    }

    /** `runTurn` 的本体（拆出来只为把「开 trace」放在最外层；错误处理 / 收尾都在这里） */
    private async runTurnBody(items: QueueItem[], turn: Turn, span: Span): Promise<void> {
        this.turnNow = turn.turn;
        // 这一轮的起止时刻：**一个来源**（广播、turn.end、界面消息头 / 结算行全从这里来）。
        // 不让客户端各自 `Date.now()`：跨刷新、跨 surface 的两个数字必须说的是同一件事。
        const startedAt = Date.now();
        this.activeTurn = { turnId: turn.turnId, startedAt };
        this.turnUsage = undefined;
        this.stepUsages = [];
        this.visionCalls = [];
        // 续跑的轮：拿「同 turnId 已经花掉的量」作底。**必须在 journal.begin() 之前取** ——
        // 写完新一条 turn.start 后，重放看到的就是新的一段了（旧的那段只能靠 turnId 相同拼回来，
        // 但拿它的时机越早越不容易被别的写入干扰）。
        this.resumedUsage = this.deps.resumeUsage?.(turn.turnId);
        // 先广播"这一轮开始了"（未结提问**不因新轮过期** —— 2026-12-18 用户）
        this.emit({ type: 'turn.start', turn, startedAt });
        // 日志先留一笔「这轮开了」：之后进程死掉，读侧才知道这一轮没闭合（要补工具结局）。
        await this.deps.journal?.begin({ turn: turn.turn, turnId: turn.turnId });
        // 错误条目带上本轮实际用的模型：403 / 无订阅这类失败，事后只能从 log 里翻
        const projector = new Projector(this.authorOf(), turn.turn, {
            streamOutputMaxChars: TOOL_STREAM_MAX_CHARS,
            modelKey: this.modelKey,
            ...(this.deps.chatId === undefined ? {} : { chatId: this.deps.chatId }),
            ...(this.deps.output === undefined ? {} : { output: this.deps.output }),
        });
        this.liveProjector = projector;
        const abort = new AbortController();
        this.abort = abort;

        // ── 看门狗 ──
        // 下面那个 for-await **只有 SDK 肯退出时**才会走到 finally：网关连上了不吐字节、
        // 流中途静默时，收尾判据（endReasonOf / endItems / turn.end）永远没机会跑 ——
        // 用户看到的是「一直转圈」，而且关掉重开照样转（卡在调用里的人没人管）。
        //
        // **本层只说不杀**（2026-11-25 裁）：模型流的中止权归 agent 层的 StallWatchdog
        //（它是「读流的人」，事实质量高一档）；这里负责「让人早点看见」 ——
        // 按它的斩杀线派生提示档，另管它看不见的三样（工具 / compact / 整轮墙钟）。
        const progressPolicy: ProgressPolicy = {
            ...progressPolicyFromStall(DEFAULT_STALL),
            ...this.deps.progressPolicy,
        };
        const watch = new ProgressWatch({ policy: progressPolicy });
        watch.start(turn.turnId);
        this.liveProgress = { turnId: turn.turnId, watch };
        // `progress` 事件的节流器（只在事实变了时发，见 progress.ts 的 ProgressBroadcast）
        const broadcast = new ProgressBroadcast(progressPolicy);
        /**
         * StallWatchdog 中止时的事实（在等谁 / 空了多久），从 `run.failed.stall` 取。
         *
         * 为什么不在本层算：中止那一刻本层的 `pending` 已经被 `run.failed` 清空了（收尾不再判），
         * 现取只剩 undefined —— 真事实反而丢了。让杀它的那一层把事实带过来。
         */
        let stallFact: { awaiting: string; idleMs: number } | undefined;
        const watchdog = setInterval(() => {
            if (abort.signal.aborted) return;
            // **只广播事实，不落条目**（用户 2026-11-24：「过程不该进历史」）。
            // 这条 `progress` 事件是 ephemeral 的：刷新即失 —— 合理，下一秒 tick 又会把它
            // 刷回来（轮次还在跑）。以前这里还多一步：把「该提醒了」翻成一条 notice 写进
            // 永久时间线，于是“61 秒还没吐第一个字”“压缩已经 5 分钟没回”一天天堆着；
            // 现在这些只活在这一刻的档位里（`stage`），真出事由 endItems 给一条结论。
            const fact = watch.fact();
            const stage = fact === undefined ? null : broadcast.shouldSend(fact, Date.now());
            if (fact !== undefined && stage !== null) {
                this.emit({
                    type: 'progress',
                    turnId: turn.turnId,
                    awaiting: fact.awaiting,
                    step: fact.step,
                    ...(fact.toolStartedAt === undefined ? {} : { toolStartedAt: fact.toolStartedAt }),
                    idleMs: fact.idleMs,
                    alive: fact.alive,
                    stage,
                });
            }
        }, this.deps.progressTickMs ?? 5_000);
        // 别拖住进程退出（worktree 里跑测试时不至于挂住）
        (watchdog as { unref?: () => void }).unref?.();

        // 开跑前先把已到的公共条目并进来，再按自己的预算压一次（压不压只看自己）
        await this.drainPending();
        watch.enter('compact');
        /**
         * 不可控前缀变了（tools 定义被 AI SDK 自己拼进请求体，写不进 user 增量）：
         * 先记一笔，再**强制自动压缩换段**——旧段前缀不可能再命中，旧历史也只能靠压完的
         * 折叠说明 + 新 system 快照找回；换段后宿主会重建 system 与新 cursor。
         */
        const uncontrolled = this.uncontrolledReason;
        const uncontrolledSource = this.uncontrolledSource;
        if (uncontrolled !== null) {
            this.uncontrolledReason = null;
            this.uncontrolledSource = null;
            await this.deps.journal?.step({
                turn: turn.turn,
                turnId: turn.turnId,
                step: 'uncontrolled-change',
                text: uncontrolled,
            });
        }
        /*
         * 换模型（有效模型键变了）也是「旧段前缀不可能再命中」的一类（2026-12-25 批 17 / u32）：
         * 与不可控变更同一条路 —— **强制 0 轮压缩换段**，但原因 / source 显性标 `model-changed`。
         *
         * 判据 = **上次真发**的有效模型键 vs 现在的有效键：
         *   · 没发过（新会话 / 重启后尚无请求）→ 不算切换；
         *   · 未发前 A→B→A 并回去 → 有效键没变 → 不算切换；
         *   · 轮内切模型的场景不在这里（首个新模型请求由发前预检兑底，见 request-digest）。
         */
        const modelNow = this.effectiveModelSig();
        const modelChangedDetail =
            this.lastSentModelSig !== undefined && this.lastSentModelSig !== modelNow
                ? `model-changed：${this.lastSentModelSig} → ${modelNow}`
                : null;
        if (modelChangedDetail !== null) {
            await this.deps.journal?.step({
                turn: turn.turn,
                turnId: turn.turnId,
                step: 'model-changed',
                text: modelChangedDetail,
            });
        }
        const forceReason =
            uncontrolled !== null && modelChangedDetail !== null
                ? `${uncontrolled} + ${modelChangedDetail}`
                : (uncontrolled ?? modelChangedDetail);
        const forceSource =
            uncontrolled !== null
                ? (uncontrolledSource ?? 'bot-runtime')
                : modelChangedDetail !== null
                  ? 'model-changed'
                  : null;
        const cacheFacts = this.deps.cacheTtlFactsOf?.(this.modelKey);
        const cacheTtlMs = cacheFacts?.ttlMs ?? this.deps.cacheTtlMsOf?.(this.modelKey);
        const gapMs = this.lastRequestEndedAt === undefined ? undefined : Date.now() - this.lastRequestEndedAt;
        const cacheHitMissProb = cacheFacts !== undefined && gapMs !== undefined ? cacheFacts.missProbAt(gapMs) : undefined;
        const cacheBucketHitRate =
            cacheFacts !== undefined && gapMs !== undefined ? cacheFacts.bucketHitRateAt(gapMs) : undefined;
        const usedTokens = Math.max(this.lastUsage?.inputTokens ?? 0, estimateTokens(this.transcript));
        const cacheUsedTokens = Math.max(
            this.lastUsage?.inputTokens ?? 0,
            estimateTokens([...this.transcript, ...this.pending]),
        );
        /*
         * 轮首自动压缩的统一判定（Work #321）：水位 / 缓存过期走同一条 `shouldCompact`。
         * 轮内只打 pending（`pendingTurnTrigger`），真决定都在这里、每轮至多一次。
         * 消费掉 pending：本轮轮首判过了，下一轮重新看事实（水位 / idle）。
         */
        const pendingTrigger = this.pendingTurnTrigger?.kind;
        this.pendingTurnTrigger = null;
        const rawWindow = this.windowTokensOf();
        const budgetWindow =
            rawWindow === undefined
                ? undefined
                : compactBudgetOf(rawWindow, maxOutputTokensOf(this.modelKey, this.deps.maxOutputTokens));
        const compactSettings = this.deps.compactSettings?.();
        const decision: ShouldCompactDecision =
            forceReason !== null
                ? { trigger: null, reasonCode: null, data: {} }
                : shouldCompact({
                      usedTokens,
                      windowTokens: budgetWindow ?? null,
                      ...(compactSettings === undefined ? {} : { ceilingRatio: compactSettings.ceilingRatio }),
                      ...(gapMs === undefined ? {} : { idleMs: gapMs }),
                      ...(cacheTtlMs === undefined ? {} : { cacheTtlMs }),
                      ...(cacheFacts === undefined
                          ? {}
                          : {
                                cacheTtlSource: cacheFacts.source,
                                cacheProvider: cacheFacts.provider,
                                cacheProviderTtl: {
                                    estimated: cacheFacts.estimated,
                                    observations: cacheFacts.observations,
                                    incidents: cacheFacts.incidents,
                                    fallbackMs: cacheFacts.fallbackMs,
                                    lowerMs: cacheFacts.lowerMs,
                                },
                                cacheHitTarget: cacheFacts.targetFailRate,
                            }),
                      ...(cacheHitMissProb === undefined ? {} : { cacheHitMissProb }),
                      ...(cacheBucketHitRate === undefined ? {} : { cacheBucketHitRate }),
                      cacheTokens: cacheUsedTokens,
                      ...(this.deps.cacheCompactMinTokens === undefined
                          ? {}
                          : { cacheMinTokens: this.deps.cacheCompactMinTokens }),
                      ...(pendingTrigger === undefined ? {} : { pending: pendingTrigger }),
                  });
        const autoTrigger = decision.trigger;
        /** 本轮真的压掉了多少（轮首自动压缩 / 超窗自救，成功一次就累加）—— #348 接力判「压缩轮没真压就别继续」 */
        let droppedThisTurn = 0;
        try {
            /*
             * 不可控前缀变了 / 换模型 ⇒ 旧段整段作废：**强制保留 0 轮**（不看配置的 keepTurns）。
             * 原段前缀已不可命中，留最近 N 轮也救不回缓存，只会让旧历史与新 system 混着发；
             * 自查指令也按同一口径（0 轮）给模型。
             *
             * 没走到 forceReason 时，自动压缩只看统一判定 `shouldCompact`（水位 / cache-ttl），
             * 不触发就不调 `compact()`（以前每轮都调、靠 compactor 自己早退）。
             */
            const forcedKeepTurns = forceReason === null ? undefined : 0;
            const shouldAuto = forceReason !== null || autoTrigger !== null;
            // 压缩前先把最近上下文抽出来（u33）—— 压缩后照样进自查指令
            const recallDigest = this.recallDigestText();
            const autoReason =
                forceReason !== null
                    ? forceReason
                    : autoTrigger === 'context-watermark'
                      ? '轮首水位到触发线'
                      : autoTrigger === 'cache-ttl'
                        ? decision.data.ttlSource === 'fallback'
                            ? '缓存 TTL 兜底到点（无历史数据，空闲 ≥ 兜底）'
                            : '缓存 TTL 估计到点（空闲 ≥ 估计）'
                        : autoTrigger === 'cache-hit-drop'
                          ? '缓存命中率降幅到边缘（期望 miss 概率 ≥ 阈值）'
                          : '轮首水位到触发线';
            const autoReasonCode: CompactReasonCode | undefined =
                forceReason !== null ? 'forced-uncontrolled' : (decision.reasonCode ?? undefined);
            const autoSource =
                forceReason !== null
                    ? (forceSource ?? 'bot-runtime')
                    : autoTrigger === 'context-watermark'
                      ? 'turn-engine'
                      : 'cache-state';
            const compacted = shouldAuto
                ? await this.compact({
                      turn: turn.turn,
                      turnId: turn.turnId,
                      origin: 'auto',
                      // 为什么压 / 哪个模块干的（自动压缩卡上要显示；2026-12-19 用户）
                      reason: autoReason,
                      source: autoSource,
                      ...(autoReasonCode === undefined ? {} : { reasonCode: autoReasonCode }),
                      ...(Object.keys(decision.data).length === 0 ? {} : { data: decision.data }),
                      // 统一判定已经决定「要压」⇒ 跳过 compactor 自己的触发线早退（force）；
                      // pending watermark 时估算值可能仍低于水位线（轮内折叠只是视图），不 force 会被静默跳过。
                      ...(forcedKeepTurns === undefined
                          ? { force: true }
                          : { force: true, budget: this.budgetWith({ keepTurns: forcedKeepTurns }) }),
                  })
                : null;
            // 轮首压过就重置 idle 起点：同一轮 step 0 不得再命中一次 cache-expired（防同轮重复压缩）
            if (compacted !== null) {
                this.lastRequestEndedAt = undefined;
                droppedThisTurn += compacted.dropped;
            }
            // 压缩 = 换段：必须**等换段落地**（重建 system + 登记 known-reset）再发请求。
            // 以前只有 uncontrolled 才 await，轮首自动压缩靠异步事件链登记，和紧接着的发前预检
            // 赛跑输了就被误判成 unexpected（2026-12-22 用户报「每次发消息黄色 1/5 一闪而过」）。
            if (uncontrolled !== null) await this.deps.onSegmentReset?.(uncontrolled);
            else if (modelChangedDetail !== null) await this.deps.onSegmentReset?.(modelChangedDetail);
            else if (compacted !== null) await this.deps.onSegmentReset?.(COMPACT_SEGMENT_REASON);
            /*
             * 自动压缩压完要**和手动一样**让 bot 把状态找回来（2026-12-09 用户：
             * 「自动压缩也需要达到手工压缩的 0 轮不摘要的效果」）。
             *
             * 手动那条是「压完发一条自查指令、单独叫醒一轮」；自动压缩时这一轮本来就要跑，
             * 所以把同一份指令钉进 transcript（`appendSelfcheckNote`）—— 模型先按八维把状态找回来，
             * 再答这一轮的话；而且它**下一轮还在**（以前只插进当轮请求 → 下一轮少一条、前缀断）。
             */
            if (compacted !== null && compacted.summarized !== true && compacted.dropped > 0) {
                await this.applyCompactNotes([
                    {
                        kind: 'selfcheck',
                        content: selfcheckInstruction(
                            forcedKeepTurns ?? this.budgetWith({}).keepTurns,
                            compacted.dropped,
                            'auto',
                            this.deps.chatId,
                            {
                                ...(compacted.position === undefined ? {} : { position: compacted.position }),
                                ...(recallDigest === undefined ? {} : { digest: recallDigest }),
                            },
                        ),
                    },
                ]);
            }
        } finally {
            watch.settle('compact');
        }

        // 本轮要处理的用户消息直接作为 prompt 的一部分（不出现在别处，避免重复记账）。
        //
        // `content` 用**入队时定稿的信封**（`item.prompt`）：块里存的就是模型真正看到的那份字节。
        // 没给（老队列 / 兜底路径）才退回裸文本 —— 那也就等于「这条没有发言人信息」。
        const userEntries: TranscriptEntry[] = this.userEntriesOf(items);
        // 用户消息先落盘：模型一次都没回就崩，这轮也不是「凭空开始」的。
        await this.deps.journal?.append(userEntries);
        // 展开附件：transcript 里只有 ref，**这里**才读字节换成 ai-sdk 的 file part。
        // 无附件的条目原样返回（不建数组），常规路径不多付一分钱。
        // 本模型收不收图：不收就只留一句说明（塞 image part 会被上游 400）。
        // 每轮算一次（模型可能刚被换过），代价与 maxOutputTokensOf 同一量级。
        const hasVision = this.deps.hasVision?.(this.modelKey) ?? false;
        // 注意：投递状态的 `working` 由上面 `post()` 那一侧发（main 上已合并过去），这里不再重发一遍

        const produced: TranscriptEntry[] = [];
        // 预估下一步请求时看这几份引用（produced 会被 push 原地变）
        this.liveTurn = { userEntries, produced };
        let text = '';
        let failed = false;
        /** 运行给的失败原文（`run.failed.message`）：错误条目要把它说出来，别把话丢了 */
        let failureMessage: string | undefined;
        /** `run.failed` 的原文已经被 Projector 落成错误条目了 —— 收尾时别再抄一遍 */
        let errorReported = false;
        /**
         * 收尾事实：来自 agent 的 `run.finished`。**没收到就不算完成** ——
         * `finished=false` 会被判成 `unknown` 并按错误处理（见 end-reason.ts）。
         */
        let finished = false;
        let finishReason: string | undefined;
        let steps = 0;
        let toolCalls = 0;
        /** 轮内水位到线把本轮打断了（#348，来自 run.finished.watermarkInterrupt） */
        let watermarkInterrupt = false;
        /** 运行时实际发出去的上限（`run.finished` 带回；没带回就用开跑前算的） */
        let reportedBudget: number | undefined;
        /** 运行时实际生效的步数上限（同上；对账用） */
        let reportedStepCap: number | undefined;
        const windowTokens = this.windowTokensOf();
        /**
         * 输出上限按**窗口剩余**算，不照抄模型的 `limit.output`。
         *
         * 2026-12-01 实证：deepseek-v4.1-flash 的 limit.output = 384000、窗口 1048576，
         * 会话到 664947 token 时请求仍写 `max_tokens: 384000` ⇒ 上游 400「combined input and
         * output 超上限」。压缩判据只量输入，所以「没到压缩线」与「输入+输出超窗」能同时成立。
         */
        const outputBudget = outputBudgetOf({
            limitOutput: maxOutputTokensOf(this.modelKey, this.deps.maxOutputTokens),
            ...(windowTokens === undefined ? {} : { windowTokens }),
            // 本轮用户消息此刻在 `items` 里（既不在 transcript、也不在 pending：drainPending
            // 只并「已 ingest 的公共条目」，当前这条要等轮末才进 transcript）。只量 transcript
            // 会把「粘贴进来的一大段」漏掉，`max_tokens` 照旧按整份 limit.output 发。
            inputTokens: estimateTokens([...this.transcript, ...this.pending, ...userEntries]),
        });
        const maxOutputTokens = outputBudget.maxOutputTokens;
        const maxSteps = this.deps.maxSteps;
        /**
         * 重试预算与记录 —— **一套**，不分原因各算一份（2026-12-06 用户裁）。
         *
         * 以前是三个独立的 if：transport 2 次、stall 2 次、overflow 1 次，各带各的常量。
         * 合并的理由见 `retry-policy.ts` 的文件头：人只需要记住一个数，界面也只有一种
         * 「重试中」。判据（能不能重试）仍然只在 `retry-policy.ts` 里，这里只做计数与广播。
         *
         * `retryLog` 记每一次（落进 `turn.end` 的 `retries`）：结算行说「重试 2 次」、
         * 失败卡把每次的原因列出来 —— 两处读的是同一份数据。
         */
        const maxRetries = this.deps.maxRetries;
        /** 已经重试过几次（**不含**第一次尝试） */
        let retriesUsed = 0;
        /** 发前预检未过的静默重建次数（不占重试预算、不广播 retry 事件） */
        let prefixRebuilds = 0;
        const retryLog: TurnRetry[] = [];
        /** 上一次退避等了多少（测试里用 0 跳过真等；生产按 `MAX_BACKOFF_MS` 封顶） */
        const backoffBaseMs = this.deps.stallRetryBackoffMs;
        /** 本轮会不会再有下一次重试（收尾时写 `exhausted`：让界面知道要不要引导人点重试） */
        let retryExhausted = false;
        /** 这次重试是为了什么（`overflow` 要压缩，其余只退避） */
        let retryCause: RetryCause | undefined;
        /**
         * 记账 + 广播一次重试。
         *
         * 顺序刻意是「先广播再等」：界面上那句「第 2/5 次 · 4s 后」的倒计时从广播那一刻起跳，
         * 人看到的等待与实际等待是同一段时间。反过来（等完再报）会让人先看到 4 秒空白。
         */
        const noteRetry = (decision: { cause: RetryCause; code: string }, delayMs: number, at: number): void => {
            retriesUsed += 1;
            const retry: TurnRetry = {
                attempt: retriesUsed,
                max: maxRetries,
                code: decision.code,
                reason: retryReasonText(decision.cause),
                delayMs,
                at,
            };
            retryLog.push(retry);
            // 过程事实（ephemeral）：房间补 botId 后广播，不落库（见 SessionEvent 的 `retry`）
            this.emit({ type: 'retry', turnId: turn.turnId, retry });
        };
        try {
            const run = this.deps.run ?? runAgent;
            while (true) {
                /** 本次尝试有没有往外交过东西（文本 / 推理 / 工具结果）：首包停摆重试的安全性就靠它 */
                let attemptEmitted = false;
                /** 本可重发但没重发（已产出）时的失败文案；`undefined` = 用上游原话 */
                let declinedResend: string | undefined;
                // 本次尝试的上下文：**从当前 transcript + 本轮已发生的产出重建**。
                //
                // 第一次尝试的文本 / 工具结果已经广播过、也落库了：重试不把它们撤回去，
                // 而是让模型**接着看**（下一轮的 prompt 里它们就是已发生的事实）。
                // 若清空重跑，时间线上会出现同一段话两遍、且白烧一遍推理。
                /**
                 * 发请求前补一次悬空 tool-call（**第二道防线**，2026-12-08）。
                 *
                 * 第一道在 `journal-repair::repairDanglingToolCalls`（load 时全量扫）。但如果
                 * 悬空调用是在**同一次进程存活期间**产生的（工具执行中抛错 / 被 abort，而
                 * `onStepTranscript` 没来得及带上结果），journal 那条路要等下次重启才生效 ——
                 * 这一轮就已经发不出去了：`convertToLanguageModelPrompt` 抛
                 * `AI_MissingToolResultsError`，而它**不是上游的错、也不是可重试的错**，
                 * 于是每一轮都白挂一次。
                 *
                 * 为什么在这里而不是在 agent 里：只有这一层同时看得见「本轮已产出的条目」
                 * 与「上轮回来的 transcript」，而且 AI SDK 要的形状是 ModelMessage。
                 * 补出来的结果只进这一次请求（`produced` / transcript 不动），
                 * 它说的是实话：「结局未知」，不假装成功。
                 */
                /**
                 * 刚自动压完的那一轮：把自查指令作为一条 `notify.compact` 信封插在本轮用户消息**之前**。
                 * 它是平台要求（不是谁在说话），与手动那条同一个文案函数。
                 */
                // 呈现策略的段首首条 user 消息（缺省策略下 null → 不产生）：每次请求放在最前
                const initialUserNow = this.initialUserOf();
                const initialEntries: TranscriptEntry[] =
                    initialUserNow === null
                        ? []
                        : [{ message: { role: 'user', content: initialUserNow }, origin: 'note' }];
                const pendingMessages = dropRetriedUserDuplicates([
                    ...initialEntries,
                    ...this.transcript,
                    ...userEntries,
                    ...produced,
                ]);
                const repairedMessages = repairDanglingToolCalls(pendingMessages);
                const messages: ModelMessage[] = await Promise.all(
                    repairedMessages.map((entry) =>
                        messageWithAttachments(entry, {
                            hasVision,
                            ...(this.deps.attachmentPath === undefined ? {} : { pathOf: this.deps.attachmentPath }),
                        }),
                    ),
                );
                if (repairedMessages.length !== pendingMessages.length) {
                    await this.deps.journal?.step({
                        turn: turn.turn,
                        turnId: turn.turnId,
                        step: 'dangling-tool-call',
                        text: `发请求前补了 ${String(repairedMessages.length - pendingMessages.length)} 条「结局未知」的工具结果（否则 AI SDK 会拒绝拼请求）。`,
                    });
                }
                const steering = experimental_createSteering();
                this.steering = steering;
                // 只回退**结局**（失败事实 / 收尾原因）；产出、文本、步数、工具次数是**本轮已经发生的**，
                // 累加才是真的（重试后 steps 会把两次加在一起，撞步数上限也会更早到顶 —— 那是对的）。
                failed = false;
                failureMessage = undefined;
                errorReported = false;
                finished = false;
                finishReason = undefined;
                let retry = false;
                /** 这次重试前要等多久（预检重建 / 超窗 = 0；不依赖 retryLog，静默重建没有条目） */
                let retryWaitMs = 0;
                const systemContextNow = this.systemContextOf('request');
                // 推理强度（u32：和模型键一起构成有效模型身份；本轮所有步骤共用这一份）
                const effortNow = this.deps.bot.reasoningEffort?.trim() ?? '';
                for await (const event of run({
                    bot: this.deps.bot,
                    pricing: this.deps.pricing,
                    providerStrategies: this.deps.providerStrategies,
                    modelKey: this.modelKey,
                    ...(effortNow === '' ? {} : { reasoningEffort: effortNow }),
                    // 每步读一次：切模型后当前轮的下一次 LLM 请求就生效（不等下一轮）
                    // 兼记「最近一次请求准备用的有效模型身份」—— 下次开轮拿它判「换模型换段」（u32）
                    getModelKey: () => {
                        this.lastSentModelSig = this.effectiveModelSig(effortNow);
                        return this.modelKey;
                    },
                    messages,
                    turnId: turn.turnId,
                    // provider 的会话亲和键 = **bot**（不是轮次）：同一实体跨轮复用同一会话，
                    // 网关侧的提示词缓存才留得住。opencode 那些网关缺这个 id 直接 400。
                    sessionId: this.deps.bot.id,
                    signal: abort.signal,
                    steering,
                    maxOutputTokens,
                    maxSteps,
                    ...(this.deps.toolHardTimeoutMs === undefined
                        ? {}
                        : { toolHardTimeoutMs: this.deps.toolHardTimeoutMs }),
                    ...(this.deps.tools === undefined ? {} : { tools: this.deps.tools }),
                    ...(this.deps.toolsHint === undefined ? {} : { toolsHint: this.deps.toolsHint }),
                    ...(this.deps.stopWhen === undefined ? {} : { stopWhen: this.deps.stopWhen }),
                    ...(this.deps.onFailureCase === undefined ? {} : { onFailureCase: this.deps.onFailureCase }),
                    ...(systemContextNow === undefined ? {} : { systemContext: systemContextNow }),
                    ...(this.deps.systemNote === undefined ? {} : { systemNote: this.deps.systemNote }),
                    ...(this.deps.takeDelta === undefined ? {} : { takeDelta: this.deps.takeDelta }),
                    ...(windowTokens === undefined ? {} : { windowTokens }),
                    ...(this.deps.compactSettings === undefined ? {} : { getCompactSettings: this.deps.compactSettings }),
                    ...(this.deps.cacheTtlMsOf === undefined ? {} : { cacheTtlMsOf: this.deps.cacheTtlMsOf }),
                    ...(this.lastRequestEndedAt === undefined
                        ? {}
                        : { initialLastRequestEndedAt: this.lastRequestEndedAt }),
                    ...(this.deps.cacheCompactMinTokens === undefined
                        ? {}
                        : { cacheCompactMinTokens: this.deps.cacheCompactMinTokens }),
                    /*
                     * 轮内首次超线 / 缓存过期：**只打 pending 标记，不真压**（Work #321，2026-12-31）。
                     * 以前轮内真压会让本轮后续请求把换段登记越过（后续请求仍用旧快照发），下一轮预检判
                     * unexpected → 兜底再删一次历史。现在真压只在下一轮轮首由 `shouldCompact` 统一判；
                     * 轮内到线直接打断本轮（#348，agent 层 `watermarkInterrupt`）—— 不再折视图。
                     */
                    onWatermark: async (kind) => {
                        this.pendingTurnTrigger = { kind, at: Date.now() };
                    },
                    ...(this.deps.commitDelta === undefined ? {} : { commitDelta: this.deps.commitDelta }),
                    ...(this.deps.decorateFetch === undefined ? {} : { decorateFetch: this.deps.decorateFetch }),
                    ...(this.deps.onRawRequest === undefined ? {} : { onRawRequest: this.deps.onRawRequest }),
                    ...(this.deps.onBeforeRequest === undefined ? {} : { onBeforeRequest: this.deps.onBeforeRequest }),
                    onToolStart: async (call) => {
                        await this.deps.journal?.toolStart({
                            turn: turn.turn,
                            toolCallId: call.toolCallId,
                            toolName: call.toolName,
                            input: call.input,
                        });
                    },
                    onStepTranscript: async (added, info) => {
                        // transcript 会进快照落 db：媒体字节在模型那侧已经用过了，这里只留说明
                        const entries: TranscriptEntry[] = added.map((message) => ({
                            message: scrubMedia(message),
                            origin: 'self',
                            turn: turn.turn,
                            // 每步注入的 vars 增量块：原字节重放，载入时不要当老消息升级成信封；
                            // 同一步由 SDK 追加的 steering 用户消息本身已是信封（renderParts 产出）
                            // —— 它们也要标 verbatim，否则重启后 legacy 升级会把它们再包一层 system:legacy。
                            ...(message === info?.contextDelta ||
                            (message.role === 'user' &&
                                typeof message.content === 'string' &&
                                isEnvelopeText(message.content))
                                ? { verbatim: true }
                                : {}),
                        }));
                        produced.push(...entries);
                        // 每步一落盘：这是「中途崩溃不丢」的关键 —— 不等轮末快照。
                        await this.deps.journal?.append(entries);
                    },
                    // 每步的用量与金额：**当场**算钱、当场落 journal、当场广播。
                    // 三件事都在这里发生，所以「进程被杀」「以失败收尾」都带不走已经花掉的那部分。
                    onStepUsage: async (info) => {
                        // idle 起点用请求**结束**时刻（#321）：请求本身耗掉的时长不算缓存空闲
                        this.lastRequestEndedAt = info.endedAt ?? Date.now();
                        const modelKey = effectiveModelKeyOf(info.modelKey);
                        const usage: TokenUsage = info.usage;
                        const priced = this.turnCostOf(usage, Date.now(), modelKey);
                        this.stepUsages.push({
                            modelKey,
                            usage,
                            ...(priced?.cost === undefined ? {} : { cost: priced.cost }),
                            ...(priced?.pricing === undefined ? {} : { pricing: priced.pricing }),
                        });
                        // 本步真发的那一次请求的预检判定（有就落，没就不写）
                        const prefixVerdict = this.pendingRequestVerdict;
                        this.pendingRequestVerdict = undefined;
                        await this.deps.journal?.usage({
                            turn: turn.turn,
                            turnId: turn.turnId,
                            step: info.step,
                            modelKey,
                            usage,
                            ...(priced?.cost === undefined ? {} : { cost: priced.cost }),
                            ...(info.durationMs === undefined ? {} : { durationMs: info.durationMs }),
                            ...(info.startedAt === undefined ? {} : { startedAt: info.startedAt }),
                            ...(info.status === undefined ? {} : { status: info.status }),
                            ...(info.finishReason === undefined ? {} : { finishReason: info.finishReason }),
                            ...(this.deps.appVersion === undefined ? {} : { appVersion: this.deps.appVersion }),
                            ...(prefixVerdict === undefined ? {} : { prefixVerdict }),
                        });
                        this.emit({
                            type: 'usage',
                            turnId: turn.turnId,
                            step: info.step,
                            modelKey,
                            usage,
                            ...(priced?.cost === undefined ? {} : { cost: priced.cost }),
                            running: this.usageRunning(),
                        });
                    },
                    onUsage: (usage) => {
                        // 结算 / 计费口径：整轮各步之和（兜底：明细不在时结算行拿它用）
                        this.turnUsage = usage;
                    },
                    onContextUsage: (usage) => {
                        // 压缩水位口径：最后一步的上下文占用（不是整轮之和）
                        this.lastUsage = usage;
                    },
                })) {
                    /**
                     * 一次失败 → 要不要再来一次。**判据只有 `retry-policy.ts` 那一份**。
                     *
                     * 三件事按顺序判，任一成立就重试（预算与记录共用一套）：
                     *   ① 停摆：本次模型调用一个字都没吐（`emittedInCall === false`）—— 重发安全；
                     *   ② 失败事实可重试（网络 / 429 / 408 / 5xx）且本次尝试还没交过东西；
                     *   ③ 上下文超窗：压一段历史再发（它本身就是「交过东西」的例外 —— 请求被拒了，
                     *      没有产出，所以不看 `attemptEmitted`）。
                     *
                     * **不认识的一律不重试**（`facts.retryable === false`）：401/403、`app/unknown`、
                     * 模型不在套餐里 —— 那些重试一百次也不会成功，只是白等 62 秒再报同一个错。
                     */
                    if (event.type === 'run.failed') {
                        // 判据来源排优先级：停摆事实（它知道是哪个 await）→ 超窗标志（agent 层认出的
                        // 明确信号）→ `facts` 那一份（网络 / 429 / 5xx）→ 老的 `transport` 布尔（兼容）。
                        // 前三者都是 agent 层给的**事实**，这里不自己看错误文案。
                        const decision =
                            (event.prefixBreak === true
                                ? ({ cause: 'prefix', code: 'prefix/break' } as const)
                                : undefined) ??
                            stallRetryCauseOf(event.stall) ??
                            (event.overflow === true
                                ? ({ cause: 'overflow', code: 'context/overflow' } as const)
                                : undefined) ??
                            retryCauseOf(event.facts) ??
                            (event.transport === true && !attemptEmitted
                                ? ({ cause: 'network', code: 'network/unknown' } as const)
                                : undefined);
                        // 安全性：只有「本次尝试一个字都没发出去」才重发（超窗 / 预检拦截除外 —— 请求
                        // 根本没被上游处理，没有产出可重复；此前步骤的产出已在 transcript 里，重发只是
                        // 接着看它，不会跑两遍）。已经吐过字还重发，时间线上会出现同一段话两遍。
                        const safeToResend =
                            decision === undefined ||
                            decision.cause === 'overflow' ||
                            decision.cause === 'prefix' ||
                            !attemptEmitted;
                        // prefix/break = 预检拦下、请求根本没发出去：内部换段重建，不占 5 次重试预算
                        // （单独一份上限，重建完还破就别无限转圈）
                        let canGo =
                            decision !== undefined &&
                            safeToResend &&
                            (decision.cause === 'prefix'
                                ? prefixRebuilds < MAX_PREFIX_REBUILDS
                                : canRetry(retriesUsed, maxRetries));
                        if (canGo && decision?.cause === 'overflow') {
                            /**
                             * 超窗：**先压再决定**。压不动（上下文一点没变小）就不重试 ——
                             * 再发还是同一个超窗，连发 5 次只会白烧 5 次摘要调用，而人看到的
                             * 却是「它在努力」。这种情况走下面的正常失败路径（错误条目 + 结算）。
                             *
                             * 为什么判据看 token 而不是 `dropped`：折叠一条早期条目、再补一条压缩说明，
                             * 条目数变了而 token 预估可能一点没降 —— 那正是「压了也没用」。
                             */
                            watch.enter('compact');
                            let compressed: CompactEvent | null;
                            const recallDigest = this.recallDigestText();
                            try {
                                compressed = await this.compact({
                                    turn: turn.turn,
                                    turnId: turn.turnId,
                                    force: true,
                                    origin: 'auto',
                                    reason: '上下文超窗（provider 拒绝：context/overflow）',
                                    reasonCode: 'prefix-overflow',
                                    source: 'turn-engine',
                                });
                            } finally {
                                watch.settle('compact');
                            }
                            canGo = compressed !== null && compressed.after.tokens < compressed.before.tokens;
                            if (compressed !== null) droppedThisTurn += compressed.dropped;
                            // 换段重建要先落地（登记 known-reset）再重发
                            if (compressed !== null) await this.deps.onSegmentReset?.(COMPACT_SEGMENT_REASON);
                            if (compressed !== null && compressed.summarized !== true && compressed.dropped > 0) {
                                await this.applyCompactNotes([
                                    {
                                        kind: 'selfcheck',
                                        content: selfcheckInstruction(
                                            this.budgetWith({}).keepTurns,
                                            compressed.dropped,
                                            'auto',
                                            this.deps.chatId,
                                            {
                                                ...(compressed.position === undefined
                                                    ? {}
                                                    : { position: compressed.position }),
                                                ...(recallDigest === undefined ? {} : { digest: recallDigest }),
                                            },
                                        ),
                                    },
                                ]);
                            }
                        }
                        if (canGo && decision?.cause === 'prefix') {
                            /*
                             * 发前预检未过（u10）：这份请求字节**根本没发出去**（fetch 出口拦的），
                             * 没有产出要重放；旧前缀已破 ⇒ 只换段（白名单）+ 重建重发，**不删消息**。
                             *
                             * Work #321（2026-12-31）：以前这里会做 0 轮强制压缩删历史（"兜底"），
                             * 结果把「我们自己轮内压缩造成的换段时序错位」又删了一遍历史（turn 199 整轮被删）。
                             * 预检拦截本身就是「意外前缀变化」的信号，换段重建足以让下一次请求通过；
                             * 删除历史是破坏性的、且治不了根因。重建预算耗尽就走正常失败路径报错，不静默删。
                             */
                            await this.deps.journal?.step({
                                turn: turn.turn,
                                turnId: turn.turnId,
                                step: 'prefix-break',
                                text: event.message,
                            });
                            // 记换段：预检白名单看「上一条发出后登记的换段」—— 不记会再被拦一次
                            await this.deps.onSegmentReset?.(event.message);
                        }
                        if (canGo && decision !== undefined) {
                            retryCause = decision.cause;
                            if (decision.cause === 'prefix') {
                                // 预检拦截 = 请求根本没发出去：静默换段重建后重发，**不广播 retry 事件、
                                // 不占重试预算**（2026-12-22 用户报黄色「1/5」一闪而过就是这里被当成重试）。
                                prefixRebuilds += 1;
                                retryWaitMs = 0;
                            } else {
                                // 超窗不等：重发前不需要退避（不是上游的错）
                                retryWaitMs =
                                    decision.cause === 'overflow'
                                        ? 0
                                        : backoffMsOf(retriesUsed + 1, backoffBaseMs);
                                noteRetry(decision, retryWaitMs, Date.now());
                            }
                            // 失败原文仍由 Projector 落成条目，但**这一条**要扣住 ——
                            // 一轮马上要重跑，人现在看到「本轮失败」是假的。
                            retry = true;
                            break;
                        }
                        // 到这里 = 不会再重试：预算用尽 / 这一类不可重试 / 压不动 / 安全边界不满足
                        retryExhausted = true;
                        retryCause = decision?.cause;
                        /*
                         * 文案要跟着判据改口（2026-12-13）：`friendlyError()` 对传输失败写的是
                         * 「会重发一次」，可它不知道这一圈有没有产出。跑过工具之后再重发会把那些
                         * 工具重跑一遍 ⇒ 安全边界挡住了，人却在页面上被告知「会重发」。
                         */
                        if (
                            decision !== undefined &&
                            decision.cause !== 'overflow' &&
                            decision.cause !== 'prefix' &&
                            attemptEmitted
                        ) {
                            declinedResend = declinedResendText(decision.cause);
                        }
                    }
                    watch.apply(event);
                    if (event.type === 'run.failed') {
                        failed = true;
                        // 失败也要把「已经跑完几步」接住：过去只有 `run.finished` 带 steps，
                        // 于是失败/停摆的结算里恒为 0（2026-12-13：26 次工具 + steps:0）。
                        steps = event.steps ?? steps;
                        failureMessage = declinedResend ?? event.message;
                        // agent 层看门狗杀的这一轮：把「在等谁 / 空了多久」拿过来（中止的事实只有它知道，
                        // 见上面 `stallFact` 的注释）。有这个就是 `stalled`，不是一般失败。
                        if (event.stall !== undefined) {
                            // 带工具名（`tool:bash`）= 文案说「bash 在跑时」而不是「等模型回话时」：
                            // 明明卡在工具上却报成上游，只会把人往网关那边引（`awaitText` 认这个前缀）。
                            const toolName = event.stall.toolName;
                            stallFact = {
                                awaiting:
                                    event.stall.phase === 'tool'
                                        ? toolName === undefined || toolName === ''
                                            ? 'tool'
                                            : `tool:${toolName}`
                                        : 'model-stream',
                                idleMs: event.stall.waitedMs,
                            };
                        }
                    }
                    if (event.type === 'run.finished') {
                        finished = true;
                        finishReason = event.finishReason;
                        steps = event.steps;
                        if (event.watermarkInterrupt === true) watermarkInterrupt = true;
                        // 事实上限以**运行时实际发出去的**为准（`run.finished` 带回来的那个）：
                        // session 在开跑前算的是"打算发多少"，两者不一致时（换模型 / 网关改写）
                        // 对账要信实际值，否则页脚会报一个没发生过的数字。
                        if (typeof event.maxOutputTokens === 'number') reportedBudget = event.maxOutputTokens;
                        if (typeof event.maxSteps === 'number') reportedStepCap = event.maxSteps;
                    }
                    if (event.type === 'tool.started') {
                        toolCalls += 1;
                        attemptEmitted = true;
                    }
                    if (event.type === 'text.delta') {
                        text += event.delta;
                        attemptEmitted = true;
                    }
                    // 推理也算「交过东西」：它已经流进 UI 了，重发会让同一段思考出现两遍
                    if (event.type === 'reasoning.delta') attemptEmitted = true;
                    for (const item of projector.apply(event, Date.now())) {
                        // 失败原文已经由 Projector 落成条目了（`run.failed` 那条）：
                        // 记下来，免得下面 `endItems` 再补一条一模一样的错误
                        if (item.type === 'error') errorReported = true;
                        this.emitItem(item);
                    }
                }
                if (!retry) break;
                // 重试前的那段等待：**超窗不等**（压完立刻重发），其余按退避
                // （等待时长已经在 `noteRetry` 里广播给界面了，这里只是真等）。
                if (retryWaitMs > 0) {
                    await sleepUnlessAborted(retryWaitMs, abort.signal);
                }
                // 重试不继承「上一把停摆」的事实：否则重试成功后这一轮还会被报成 `stalled`
                stallFact = undefined;
                // 超窗的压缩已经在判定那一刻做完了（见上面「先压再决定」）——
                // 这里不再压一遍：那会把刚压好的上下文再压一次，白烧一次摘要调用。
                // 过程事件（`scope: trace`）：**只留档、不上时间线**（2026-11-30 裁）。
                // 人看的那份在 `retry` 事件里（轮次底行实时那一行），这里留档是给排障用的。
                const last = retryLog[retryLog.length - 1];
                await this.deps.journal?.step({
                    turn: turn.turn,
                    turnId: turn.turnId,
                    step:
                        retryCause === 'overflow'
                            ? 'context-overflow'
                            : retryCause === 'prefix'
                              ? 'prefix-break'
                              : retryCause === 'stall'
                                ? 'stall-retry'
                                : 'retry',
                    text:
                        retryCause === 'prefix'
                            ? '缓存前缀预检未过：换段重建后重发（静默，不计重试）。'
                            : last === undefined
                              ? '重新发起这一轮'
                              : `${last.reason}：已重新发起（第 ${String(last.attempt)}/${String(last.max)} 次）。`,
                });
            }
        } catch (error) {
            failed = true;
            failureMessage = friendlyError(error);
            this.emit({ type: 'error', message: failureMessage });
        } finally {
            clearInterval(watchdog);
            // 本轮真正发生过的内容（含自己的 tool / reasoning）原样入账
            this.transcript.push(...userEntries, ...produced);
            // 到这一步本轮输入才**真的进了 transcript**（= 会被写进快照）。水位只能跟到这里：
            // 在起跑前就推的话，“开了跑没过久崩”这种情形下快照里没它、水位又越过了它 ⇒ 回放不再补，
            // 那句话就只剩在库里和界面上。
            for (const item of items) this.bumpLogSeq(this.deps.chatId, item.entry?.seq);
            // 跑的过程中到达的公共条目：排在本轮产出之后，下一轮才被读到
            await this.drainPending();

            // 轮末检查点：整份快照原子重写（同时清掉「未闭合轮」标记）。
            // 放在 drainPending 之后，水位 / entries 都是最终值。
            // `closedTurnId` 让恢复侧知道「这一轮已经跑完」：若 delivery 还停在
            // delivering（崩在 commit 与 delivery done 之间），recover 直接标 done，不重投。
            await this.deps.journal?.commit({ ...this.snapshot(), closedTurnId: turn.turnId });

            // 还在 streaming 的条目（典型：ask 挂着时被取消 → 工具拿到「未回答」返回、
            // 模型正常收尾 → 走不到 run.failed）在这里一次性收尾，否则 UI 一直转圈。
            for (const item of projector.finalize(Date.now())) this.emitItem(item);

            // 为什么结束：判定只在 end-reason.ts（session / 房间 / 测试 / lab 页共用一份）。
            const verdict = endReasonOf({
                failed,
                aborted: abort.signal.aborted,
                // 谁按的停：人按的（cancel）与看门狗杀的要分开 —— 后者是事实，不是故障。
                // 看门狗的 stallFact 放后面：它优先（它自己开跑 abort，session 信号没被 abort）
                ...(abort.signal.aborted ? { abortedBy: 'human' as const } : {}),
                ...(stallFact === undefined ? {} : { abortedBy: 'deadline' as const, stall: stallFact }),
                finished,
                interruptedByWatermark: watermarkInterrupt,
                ...(finishReason === undefined ? {} : { finishReason }),
                steps,
                textLength: text.length,
                toolCalls,
                maxOutputTokens: reportedBudget ?? maxOutputTokens,
                maxSteps: reportedStepCap ?? maxSteps,
            });
            // 工具次数放进结算事实（`endReasonOf` 只判「为什么停」，不记次数）：
            // 结算行要写「N 次工具」，而它只能从运行侧数得到。
            const endReason: TurnEndReason = {
                ...(toolCalls === 0 ? verdict : { ...verdict, toolCalls }),
                // 被打断那一轮的「原轮首消息」带给继续轮（#348）
                ...(watermarkInterrupt && verdict.type === 'context-watermark'
                    ? { triggerText: (items[0]?.text ?? '').trim().slice(0, 500) }
                    : {}),
            };

            // 「怎么停的」必须说出来，否则数据里和正常收尾一模一样：
            // 截断 / 过滤 / 工具悬空 → notice；未知 / 失败 → 错误条目（未知按错误处理）。
            for (const item of endItems(
                endReason,
                {
                    turn: turn.turn,
                    turnId: turn.turnId,
                    ...(failureMessage === undefined ? {} : { failureMessage }),
                    // 结局归属：一轮里 @all 的各 bot 共享 turnId，只看 turnId 会张冠李戴
                    botId: this.deps.bot.id,
                },
                { errorAlreadyReported: errorReported },
            )) {
                this.emitItem(item);
            }

            // 失败 / 未知**也给** turn.end：房间据此落 session 快照（不给的话这一段对话就丢了）。
            // 「能不能当结论发出去」由 chat.publishConclusion 看 publishable() 拦。
            const endedAt = Date.now();
            const totalUsage = this.totalTurnUsage();
            const priced = this.turnCosts(endedAt);
            this.emit({
                type: 'turn.end',
                result: {
                    turn: turn.turn,
                    turnId: turn.turnId,
                    text: text.trim(),
                    failed: endReason.type === 'error' || endReason.type === 'unknown',
                    endReason,
                    startedAt,
                    endedAt,
                    // **实际生效**的模型键 —— 必须走 `effectiveModelKey()`，不能直接写 `this.modelKey`：
                    // 后者常是空串（房间没单独选模型 = 跟随数据根的 defaultModel），
                    // 而真正在跑的模型是回退之后那个（实测：写成 this.modelKey 会发现整列都是空）。
                    // 每步可能被 `getModelKey` 换模型，所以取收尾那一刻的值。
                    modelKey: this.effectiveModelKey(),
                    ...(totalUsage === undefined ? {} : { usage: totalUsage }),
                    ...(priced.pricing === undefined ? {} : { pricing: priced.pricing }),
                    ...(priced.cost === undefined ? {} : { cost: priced.cost }),
                    // 重试记录（没有就不带）：结算行说「重试 2 次」、失败卡列每次的原因。
                    // `exhausted` 让界面知道「它自己不会再试了」→ 该把「重试」按钮给人。
                    ...(retryLog.length === 0
                        ? {}
                        : {
                              retries: {
                                  used: retryLog.length,
                                  max: maxRetries,
                                  exhausted: retryExhausted,
                                  items: retryLog,
                              },
                          }),
                },
            });

            // #348 接力：轮内水位打断 → 压缩轮 → 继续轮（压缩口径同轮首/手工，区别只在触发形式）
            this.advanceCompactRelay({
                watermarkInterrupt: watermarkInterrupt && endReason.type === 'context-watermark',
                turn: turn.turn,
                turnId: turn.turnId,
                steps,
                originText: (items[0]?.text ?? '').trim().slice(0, 500),
                dropped: droppedThisTurn,
                endType: endReason.type,
            });
            // 这一轮已经消费了这些消息 ⇒ 投递成功；跑失败是 bot 的问题（会有 error 条目），
            // 不该在用户消息上标"未送达"（那是传输层的事）。
            for (const item of items) this.emit({ type: 'delivery', messageId: item.messageId, state: 'delivered' });
            for (const item of items) item.resolve();
            // 这一轮到此收尾：之后再从队列里拿到绑在它上面的消息，只能开新轮（见 runTurn）
            this.endedTurnIds.add(turn.turnId);
            this.steering = null;
            this.abort = null;
            this.activeTurn = null;
            this.liveTurn = null;
            this.liveProgress = null;
            this.liveProjector = null;
            // 插话的 post() 到这一轮收尾才算处理完（不是“整个队列清空”）
            const steerResolvers = this.pendingResolvers.splice(0, this.pendingResolvers.length);
            for (const resolve of steerResolvers) resolve();
            /**
             * 这一轮的 **input / output** 写给观测后端（Langfuse 的基线要求之一：
             * trace 级 input/output 决定 trace 列表里读不读得懂）。
             *
             * 输入 = 这一轮被唤醒的那些人话（`items`），输出 = bot 这一轮吐出来的正文。
             * 不写全部函数参数（skill 的提醒：那是噪音 + 泄敏）。正文捕获**永远开**
             * （u47：本地要能看全文）；真不许出本机的那一份由导出侧剔（`server/content-policy.ts`）。
             */
            // 捕获永远开（u47）：本地要能看全文；外送要不要带正文由导出侧剔
            const capturePlan = capturePlanOf();
            if (capturePlan.enabled) {
                const input = items
                    .map((item) => item.text)
                    .filter((each) => each.trim() !== '')
                    .join('\n\n');
                // 单值上限与正文同一口径（span 属性有字节预算，超了 FileSpanExporter 会整块丢）
                const clip = (raw: string): string =>
                    raw.length <= capturePlan.maxChars
                        ? raw
                        : `${raw.slice(0, capturePlan.maxChars)}…(+${String(raw.length - capturePlan.maxChars)} chars)`;
                if (input !== '') span.setAttribute('langfuse.trace.input', clip(input));
                if (text !== '') span.setAttribute('langfuse.trace.output', clip(text));
            }
            // 整轮的 span 在这里关（同一个 finally，异常路径也走到）：**最后一行**，
            // 后面不能再加东西 —— 之后的日志/子操作就不属于这一轮了。
            span.end();
        }
    }

    /**
     * #348 接力：轮内水位打断 → 压缩轮 → 继续轮。
     *
     * 只做「发下一条系统消息」（post → 新开一轮）：
     *   · 打断（watermarkInterrupt）⇒ 记下原轮首消息，发**压缩轮**指令（轮首 shouldCompact 会压）→ phase=compress
     *   · 压缩轮结束（completed 且真压了）⇒ 发**继续轮**指令（极简：被打断 + 原轮首消息 + 自己查 + 接着做完）→ phase=continue
     *   · 继续轮结束 ⇒ 清掉接力
     *
     * 两条刹车（防「没压下来 → 又到线 → 再压一轮」无限循环烧钱）：
     *   · 一条链最多发 `MAX_COMPACT_RELAY_HOPS` 张接力指令（压缩轮 / 继续轮都算）—— 超了不再 post，留 notice 让人接手；
     *   · 压缩轮没真压（`dropped === 0`）或没跑完（非 completed）⇒ 不再发继续轮，留 notice。
     */
    private advanceCompactRelay(input: {
        watermarkInterrupt: boolean;
        turn: number;
        turnId: string;
        steps: number;
        originText: string;
        /** 本轮真实压掉了多少（轮首 / 超窗自救累加） */
        dropped: number;
        /** 本轮的结局类型（压缩轮必须是 completed 才算接力成功） */
        endType: TurnEndReason['type'];
    }): void {
        if (input.watermarkInterrupt) {
            const prev = this.compactRelay;
            const hops = (prev?.hops ?? 0) + 1;
            if (hops > MAX_COMPACT_RELAY_HOPS) {
                this.compactRelay = null;
                this.emitRelayStopNotice({
                    turn: input.turn,
                    turnId: input.turnId,
                    text: `上下文水位自动接力停下：连续 ${String(MAX_COMPACT_RELAY_HOPS)} 次接力后仍然到线 —— 请说「继续」或手动压缩后再试`,
                });
                return;
            }
            // 链上已有「原轮首消息」就沿用（压缩轮自己又被水位打断时，不要把它的指令当成原轮首）
            this.compactRelay = {
                phase: 'compress',
                originText: prev !== null ? prev.originText : input.originText,
                originTurn: prev !== null ? prev.originTurn : input.turn,
                steps: prev !== null ? prev.steps : input.steps,
                hops,
            };
            void this.post({
                messageId: `auto-compress-${String(input.turn)}-${String(Date.now())}`,
                text: compactRelayInstruction({
                    interruptedTurn: this.compactRelay.originTurn,
                    steps: this.compactRelay.steps,
                }),
                kind: 'system',
            });
            return;
        }
        if (this.compactRelay?.phase === 'compress') {
            const relay = this.compactRelay;
            // 压缩轮没跑完 / 没真压下来 ⇒ 不再接力（否则继续轮一开轮就又到线 → 再压一轮，白花钱）
            if (input.endType !== 'completed' || input.dropped <= 0) {
                this.compactRelay = null;
                this.emitRelayStopNotice({
                    turn: input.turn,
                    turnId: input.turnId,
                    text:
                        input.endType !== 'completed'
                            ? '上下文水位自动接力停下：压缩轮没正常跑完 —— 请说「继续」或手动压缩后再试'
                            : '上下文水位自动接力停下：压缩轮没有真的压下来（可压的历史不够）—— 请说「继续」或手动压缩后再试',
                });
                return;
            }
            const hops = relay.hops + 1;
            if (hops > MAX_COMPACT_RELAY_HOPS) {
                this.compactRelay = null;
                this.emitRelayStopNotice({
                    turn: input.turn,
                    turnId: input.turnId,
                    text: `上下文水位自动接力停下：连续 ${String(MAX_COMPACT_RELAY_HOPS)} 次接力后仍然到线 —— 请说「继续」或手动压缩后再试`,
                });
                return;
            }
            this.compactRelay = { ...relay, phase: 'continue', hops };
            void this.post({
                messageId: `auto-continue-${String(input.turn)}-${String(Date.now())}`,
                text: continueRelayInstruction({
                    interruptedTurn: this.compactRelay.originTurn,
                    steps: this.compactRelay.steps,
                    originText: this.compactRelay.originText,
                }),
                kind: 'system',
            });
            return;
        }
        if (this.compactRelay?.phase === 'continue') this.compactRelay = null;
    }

    /** 接力停下时给界面 / 人留一条 notice（不再自动继续，等人接手） */
    private emitRelayStopNotice(input: { turn: number; turnId: string; text: string }): void {
        this.emitItem({
            id: nextId('notice'),
            seq: 0,
            turn: input.turn,
            turnId: input.turnId,
            at: Date.now(),
            status: 'done',
            type: 'notice',
            source: { kind: 'bot', botId: this.deps.bot.id },
            scope: 'ui',
            target: { how: 'explicit', recipients: [], reason: '只给界面' },
            data: { text: input.text, kind: 'context-watermark-stopped', botId: this.deps.bot.id },
        });
    }

    /**
     * 调策略压一次并记账。策略自己决定要不要压（返回 null = 不压）。
     * 这里只做：计时、统计前后规模、更新占位说明、发事件。
     */
    private async compact(options: {
        turn: number;
        turnId: string;
        budget?: CompactionBudget;
        force?: boolean;
        /** 结论卡 / 账本用它对上号；缺省自己生成一个 */
        compactId?: string;
        /** 摘要不调 LLM，用这个现成的（compress 工具传入） */
        providedSummary?: string;
        /** 不生成摘要：直接用 simpleCompactor（只算边界、不调 LLM） */
        noSummary?: boolean;
        /** 谁发起的：`auto` = 轮首水位 / 超窗自救；缺省 `manual`（面板 / compress 工具） */
        origin?: 'auto' | 'manual';
        /** 自动压缩的原因（写进结论卡的 reason）；手动不给 */
        reason?: string;
        /** 稳定原因枚举（#321 §4.4） */
        reasonCode?: CompactReasonCode;
        /** 触发决策数据（#321 §4.4；进事件与 span 属性） */
        data?: Record<string, unknown>;
        /** 触发这次自动压缩的模块名（写进结论卡的 source，如 `turn-engine` / `context-guard`） */
        source?: string;
        signal?: AbortSignal;
    }): Promise<CompactEvent | null> {
        const budget = options.budget ?? this.budgetWith({});
        const before = {
            entries: this.transcript.length,
            chars: estimateChars(this.transcript),
            tokens: estimateTokens(this.transcript),
        };
        const startedAt = Date.now();
        const compactId = options.compactId ?? `c-${startedAt.toString(36)}`;
        /*
         * 被这次压缩**关闭的上下文段**的 id（任务 #179）：压缩 = 关一个上下文段，
         * 结算行（`agent_context_compactions.context_id`）与 span 属性 `diy.compact.context_id`
         * 共用这一个值。批 12 的 `agent_thread_contexts` 落地前由压缩侧代发（`ctx-…`）。
         */
        const contextId = `ctx-${compactId.replace(/^c-/, '')}`;
        /*
         * 选策略（#334 u5 配置化，2027-01-01 共识）：compact.yaml 的 `strategy` ——
         *   · `fold`（缺省）= 省略折叠（simpleCompactor，不调 LLM；用户 2026-12-09：默认不取摘要）；
         *   · `recompute` = 全重算压缩（createSummaryCompactor：LLM 对丢弃段重新摘要）。
         * 调用方显式给的摘要开关优先：`noSummary === true`（面板关掉摘要）硬走 fold；
         * `noSummary === false`（面板打开摘要）或带现成 `providedSummary`（bot 写的检查点）走摘要；
         * 都没给（自动压缩 / 超窗自救 / 引擎内部）⇒ 听配置 strategy（缺省 fold）。
         */
        const strategy = this.deps.compactSettings?.().strategy;
        const useSummary =
            options.noSummary === true
                ? false
                : options.noSummary === false || options.providedSummary !== undefined || strategy === 'recompute';
        const compactor = useSummary ? this.compactor : simpleCompactor;

        // 压缩 = 一条子 span（`diy.compact`）：它常常是「这一轮为什么慢」的答案 ——
        // 自动压缩在轮首、轮内自愈压缩在超窗之后，那段耗时以前只在 `[diy:compact]` 日志里。
        // 属性只用标量（OTel 的 attributes 不收对象）：策略 / 前后条数 / 预算水位。
        const span = startChildSpan('diy.compact', {
            'diy.compact.id': compactId,
            'diy.compact.context_id': contextId,
            'diy.compact.origin': options.origin ?? 'manual',
            ...(options.reason === undefined ? {} : { 'diy.compact.reason': options.reason }),
            ...(options.reasonCode === undefined ? {} : { 'diy.compact.reason_code': options.reasonCode }),
            ...(options.source === undefined ? {} : { 'diy.compact.source': options.source }),
            ...compactDataSpanAttrs(options.data),
            'diy.compact.before.entries': before.entries,
            'diy.compact.force': options.force === true,
        });

        let result: CompactionResult | null;
        try {
            const windowTokens = this.windowTokensOf();
            // 窗口是 input+output 共享的：压缩预算先扣掉这一轮的输出预留（dsh 的 messageBudget 口径），
            // 否则按整窗口算触发线，输入早越界了还判「没到线」（2026-12-03 实测 668k 输入被放行）。
            const budgetWindowTokens =
                windowTokens === undefined
                    ? undefined
                    : compactBudgetOf(windowTokens, maxOutputTokensOf(this.modelKey, this.deps.maxOutputTokens));
            result = await compactor.compact({
                entries: this.transcript,
                budget,
                turn: options.turn,
                turnId: options.turnId,
                ...(budgetWindowTokens === undefined ? {} : { windowTokens: budgetWindowTokens }),
                ...(this.lastUsage === undefined ? {} : { usage: this.lastUsage }),
                ...(options.force === true ? { force: true } : {}),
                // 触发比例（W×ceilingRatio，与轮内护栏同一条线）；没配就走缺省
                ...(this.deps.compactSettings?.() === undefined
                    ? {}
                    : { ceilingRatio: this.deps.compactSettings?.().ceilingRatio }),
                ...(options.providedSummary === undefined ? {} : { providedSummary: options.providedSummary }),
                ...(options.signal === undefined ? {} : { signal: options.signal }),
            });
        } catch (error) {
            const cancelled = options.signal?.aborted === true;
            // 取消不是故障：不压这一次，上下文原样保留（compactor 抛错时还没动过 transcript）
            if (cancelled) {
                span.setAttribute('diy.compact.outcome', 'cancelled');
                endChildSpan(span);
                return null;
            }
            endChildSpan(span, error);
            throw error;
        }
        if (result === null) {
            span.setAttribute('diy.compact.outcome', 'skipped');
            endChildSpan(span);
            return null;
        }

        // 被折叠掉的附件不能跟着历史一起消失：把 path/read_image 说明补进折叠说明，
        // 否则「用户刚贴的图 + 图片任务」一压缩就丢了，bot 只能回头问用户要路径。
        const attachmentNote = this.removedAttachmentNote(result.removedEntries);
        if (attachmentNote !== undefined) {
            result.summary = [result.summary, attachmentNote]
                .filter((text): text is string => text !== undefined && text !== '')
                .join('\n\n');
        }

        // 手动 force + **摘要**的保护：历史很小、压完几乎没省下 token 时不要动。
        // 实测 2119 字历史压成 2028 字（只省 91 字），却把图片附件折叠没了；
        // 这种压缩净收益为负。纯折叠（summarize=false，summary 为空）仍允许，
        // 因为它本来就不生成摘要，是显式的「只丢旧轮」。
        if (options.force === true && result.dropped > 0 && result.summary !== undefined) {
            const afterTokens =
                estimateTokens(result.entries) +
                (result.summary === undefined ? 0 : estimateTokensOf(result.summary) + 32);
            if (before.tokens - afterTokens < MIN_FORCE_SAVED_TOKENS) {
                span.setAttribute('diy.compact.outcome', 'skipped-no-gain');
                endChildSpan(span);
                return null;
            }
        }

        this.transcript = result.entries;
        this.collapsed += result.dropped;
        // 位置：用 `result` 而不是 `this.transcript` —— 后者刚被 applyCollapsedNote 塞了
        // 一条 note 在头部（note 没有 seq，交给 deriveCompactPosition 去跳也行，但直接给
        // 压缩结果更准确：那条 note 不是「保留段里的一条」）。
        const position = deriveCompactPosition(result);
        const collapsedNote = this.collapsedNoteOf(result.summary, position);
        // 统一 note 出口（#334 u5）：策略自己给的 notes（CompactionResult.notes）在前，再拼上折叠说明
        const notes: CompactionNote[] = [
            ...(result.notes ?? []),
            ...(collapsedNote === undefined ? [] : [collapsedNote]),
        ];
        result.notes = notes;
        await this.applyCompactNotes(notes);
        // 任何一次成功落账的压缩（手动 / 轮首 / 超窗 / 兜底）都把 transcript 变短了：
        // 之前轮内打下的 pending 标记是对压缩前 transcript 的估算，此时已过期 ——
        // 不清掉的话，缩小的 transcript 在下一轮轮首还会被 force 再压一次（白断热缓存）。
        this.pendingTurnTrigger = null;

        const event: CompactEvent = {
            at: Date.now(),
            strategy: compactor.name,
            origin: options.origin ?? 'manual',
            ...(options.reason === undefined ? {} : { reason: options.reason }),
            ...(options.reasonCode === undefined ? {} : { reasonCode: options.reasonCode }),
            ...(options.data === undefined ? {} : { data: options.data }),
            ...(options.source === undefined ? {} : { source: options.source }),
            turn: options.turn,
            turnId: options.turnId,
            durationMs: Date.now() - startedAt,
            budget,
            before,
            after: {
                entries: this.transcript.length,
                chars: estimateChars(this.transcript),
                tokens: estimateTokens(this.transcript),
            },
            dropped: result.dropped,
            summarized: result.summarized,
            ...(result.summary === undefined ? {} : { summary: result.summary }),
            ...(result.summaryError === undefined ? {} : { summaryError: result.summaryError }),
            ...(result.summaryUsage === undefined ? {} : { summaryUsage: result.summaryUsage }),
            ...(Object.keys(position).length === 0 ? {} : { position }),
            ...(this.lastUsage === undefined ? {} : { usage: this.lastUsage }),
        };
        this.events.push(event);
        if (this.events.length > 10) this.events.shift();
        // 会话级账：压缩只与「这个 bot 的这段会话」相关，所以落进这份会话日志，
        // 而不是房间的 events 表（房间可能有多个 bot，各自压各自的）。
        // 紧随其后的 checkpoint 会带上新的 `collapsed` —— 两条并排才看得出「压了多少、摘要成没成」。
        await this.deps.journal?.recordCompact({
            at: localISOString(new Date(event.at)),
            turn: event.turn,
            turnId: event.turnId,
            strategy: event.strategy,
            origin: event.origin ?? 'manual',
            ...(event.reason === undefined ? {} : { reason: event.reason }),
            ...(event.source === undefined ? {} : { source: event.source }),
            contextId,
            dropped: event.dropped,
            before: { entries: event.before.entries, chars: event.before.chars },
            after: { entries: event.after.entries, chars: event.after.chars },
            durationMs: event.durationMs,
            summarized: event.summarized === true,
            ...(event.summary === undefined ? {} : { summaryChars: event.summary.length }),
            ...(event.summaryError === undefined ? {} : { summaryError: event.summaryError }),
            ...(event.summaryUsage === undefined ? {} : { summaryUsage: event.summaryUsage }),
            budget: event.budget,
            // 位置：用 `result` 而不是 `this.transcript` —— 后者刚被 applyCollapsedNote 塞了
            // 一条 note 在头部（note 没有 seq，交给 deriveCompactPosition 去跳也行，但直接给
            // 压缩结果更准确：那条 note 不是「保留段里的一条」）。
            ...position,
        });
        this.emit({ type: 'compact', event });
        // 正常收口：这里才知道压掉了多少（before 是开跑时记的，after 是现在的）
        span.setAttribute('diy.compact.dropped', event.dropped);
        span.setAttribute('diy.compact.after.entries', event.after.entries);
        span.setAttribute('diy.compact.summarized', event.summarized === true);
        if (event.summaryError !== undefined) span.setAttribute('diy.compact.summary_error', event.summaryError);
        if (event.summaryUsage !== undefined) {
            span.setAttribute('diy.compact.summary_input_tokens', event.summaryUsage.inputTokens);
            span.setAttribute('diy.compact.summary_output_tokens', event.summaryUsage.outputTokens);
        }
        endChildSpan(span);
        return event;
    }

    /**
     * 被折叠条目里的附件 → 一行可执行的说明。
     *
     * 图片只留 ref；path 由 chat 注入。压缩后模型仍能调 read_image 继续读，
     * 而不是只拿到一份「之前有张图」的摘要。
     */
    private removedAttachmentNote(removed: readonly TranscriptEntry[] | undefined): string | undefined {
        const refs = (removed ?? []).flatMap((entry) => entry.attachments ?? []);
        if (refs.length === 0) return undefined;
        const lines = refs.map((ref) => {
            if (ref.kind !== 'image') {
                return `[已折叠附件] ${ref.displayName}（${ref.mime}）—— 未自动发送`;
            }
            const path = this.deps.attachmentPath?.(ref);
            return [
                `[已折叠图片附件] ${ref.displayName}（${ref.mime}${ref.image === undefined ? '' : `，${ref.image.width}×${ref.image.height}`}）`,
                ...(path === undefined
                    ? ['路径不可用；需要时请让用户重新贴图。']
                    : [`path: ${path}`, '需要读取时调用 read_image({ path, question })。']),
            ].join('\n');
        });
        return ['[已折叠的附件（仍可继续读取）]', ...lines].join('\n\n');
    }

    /**
     * 压缩说明的**统一 note 出口**（#334 u5）：`notes[]` 里的每条都走这里落地 ——
     *   · `collapsed`：折叠说明（transcript 头部，只保留一条、替换上一条；摘要正文在 entry.summary）；
     *   · `selfcheck`：自查指令（钉在 transcript 尾部；下次压缩时一起被裁掉）。
     *
     * 说明条**也是信封**（a1：模型收到的每条 user 消息都是合法 YAML）：它是机器事件
     * （`notify.kind = 'compact'`），走 `notify:` 而不是 `chat:` —— 自动生成的元数据不能伪装成
     * 用户说的话（##310 硬规则）。原来 `applyCollapsedNote` / `appendSelfcheckNote` 两条硬编码路径
     * 合并到这里（同一个信封形状 + 同一个 `origin:'note'`）。
     */
    private async applyCompactNotes(notes: readonly CompactionNote[]): Promise<void> {
        for (const note of notes) {
            const envelope: EnvelopeParts = { notify: [{ kind: 'compact', summary: note.content }] };
            if (note.kind === 'collapsed') {
                if (this.transcript[0]?.origin === 'note') this.transcript.shift();
                this.transcript.unshift({
                    message: { role: 'user', content: userEnvelope(envelope) },
                    origin: 'note',
                    // 结构化信封存一份——重启后不得被 legacy 升级重包（2026-12-19 真 bug）
                    envelope,
                    // **总是**写（空串也算「这条说明里没有摘要」）：缺键表示老快照，那才走正文剪裁。
                    summary: note.summary ?? '',
                });
                // 压缩占位也落表（2026-12-12，u256）：u257 之后 `load()` 只读表，缺了它上下文会「断层」
                const head = this.transcript[0];
                if (head !== undefined) await this.deps.journal?.recordNote?.(head);
                continue;
            }
            // selfcheck：自动压缩压完「八维自查指令」钉进 transcript（以前只插当轮请求，下一轮少一条 →
            // 前缀断掉；现在与折叠说明一样随历史保留，下次压缩一起被裁）。
            this.transcript.push({
                message: { role: 'user', content: userEnvelope(envelope) },
                origin: 'note',
                // 结构化信封跟着走：重启 re-load 时靠它判断「已升级」而不重包（见构造函数 legacy 升级）
                envelope,
            });
        }
    }

    /**
     * 折叠说明的 note（#334 u5）：没要写的（collapsed=0 且没摘要）⇒ undefined。
     * 摘要沿用上一条 note 的（`currentSummary`）；头部 = `[更早的 N 条消息已折叠]` + 找回指引。
     */
    private collapsedNoteOf(summary: string | undefined, position?: CompactPosition): CompactionNote | undefined {
        if (this.collapsed === 0 && summary === undefined) return undefined;
        const previousSummary = this.transcript[0]?.origin === 'note' ? (this.currentSummary() ?? '') : '';
        const body = summary ?? previousSummary;
        const content = [this.collapsed > 0 ? collapsedNoteHead(this.collapsed, position) : '', body]
            .filter((part): part is string => typeof part === 'string' && part.trim() !== '')
            .join('\n\n');
        return { kind: 'collapsed', content, summary: body };
    }

    private async drainPending(): Promise<void> {
        if (this.pending.length === 0) return;
        // 并进来就算读过了：水位跟到这里最深的一条，重启回放不必再补它们
        for (const entry of this.pending) this.bumpLogSeq(entry.chat ?? entry.room ?? this.deps.chatId, entry.seq);
        // 落 `bot_messages`（2026-12-12，u256）：**并进来的那一刻**才算「收到过」
        await this.deps.journal?.recordIn?.(this.pending);
        this.transcript.push(...this.pending);
        this.pending = [];
    }

    private authorOf(): Author {
        return { id: this.deps.bot.id, name: this.deps.bot.name, color: this.deps.bot.color, role: 'bot' };
    }
}

/**
 * 压缩说明的前缀。`applyCollapsedNote` 写、`currentSummary` 读，**必须同一份**：
 * 两处各写一份字面量时，改一边另一处会静默返回 undefined（摘要从 UI 上消失但没人报错）。
 */
/**
 * 从目录价目里只取**参与计价的四档**（给计价快照用）。
 *
 * 价目对象可以带 tiers / contextOver200k / audio / reasoning，它们目前**不参与算价**：
 * 存进快照会让人误以为当时按阶梯价 / 音频价算过，也会让每条轮次莫名变大。
 */
function basicRatesOf(cost: ModelCatalogCost): ModelRates {
    return {
        input: cost.input,
        output: cost.output,
        ...(cost.cacheRead === undefined ? {} : { cacheRead: cost.cacheRead }),
        ...(cost.cacheWrite === undefined ? {} : { cacheWrite: cost.cacheWrite }),
    };
}

// 手动压缩的最小净收益：低于这个数就当作「没什么可压的」，避免把 2 千字的小历史
// 折叠成一份几乎同样长的摘要（还会丢掉附件引用）。
const MIN_FORCE_SAVED_TOKENS = 256;

const COLLAPSED_PREFIX = /^\[更早的 \d+ 条消息已折叠\]/;

/**
 * 去掉「重发造成的相邻重复 user 消息」（u40，用户 2026-12-10）。
 *
 * 形态：上一轮**失败且一个字没产出**（429 / 断流），人把同一句又发一次 —— 历史里于是有两条
 * 一模一样的 user 消息（真机模型自己在思维链里都写了「there's a duplicate message」）。
 *
 * 为什么在**组装请求时**去重、而不再从 transcript 里删：transcript 是「发生过什么」的事实
 * （那句话确实被投递过、也确实没被回答），删了会与房间日志、与界面上的记录对不上。
 * 请求里只留**后**一条：模型看到的是「用户说了这句话（一次）」，那才是人真正的意思。
 */
function dropRetriedUserDuplicates(entries: TranscriptEntry[]): TranscriptEntry[] {
    const out: TranscriptEntry[] = [];
    for (const entry of entries) {
        const previous = out[out.length - 1];
        if (
            previous !== undefined &&
            previous.message.role === 'user' &&
            entry.message.role === 'user' &&
            JSON.stringify(previous.message.content) === JSON.stringify(entry.message.content)
        ) {
            out[out.length - 1] = entry; // 留后一条（它的 turn / seq 更新）
            continue;
        }
        out.push(entry);
    }
    return out;
}

/**
 * 找回记忆「紧接着的自查多步查询」样例 token 数（输入）：生产日志 turn-mxr5xzfx
 * （找回记忆压缩后 bot 自查，6 步 · 合计 input 196,481 tok · cacheRead 168,704 · output 1,963 tok）。
 * 同类案例（2026-12-17 搜生产库）：turn-mxrilmq2（手动压缩 keep2）4 步 · 189,225 输入
 * （cacheRead 162,048 / output 2,649）。用户 2026-12-17：“搜一下日志找个案例 token 数进行预估即可”。
 */
const SELFCHECK_SAMPLE_INPUT_TOKENS = 196_481;
/** 同案例里命中缓存读的输入 tokens（非缓存部分 = 196,481 - 168,704 = 27,777） */
const SELFCHECK_SAMPLE_CACHE_READ_TOKENS = 168_704;
/** 同案例的输出 tokens（1,963） */
const SELFCHECK_SAMPLE_OUTPUT_TOKENS = 1_963;
/** 摘要草稿量（token）：摘要模式预估里，摘要正文的典型长度（实测 1.2k~2.3k 字） */
const SUMMARY_DRAFT_TOKENS = 1_500;
/** 同轮收尾请求里除了旧上下文外多出来的少量开销（工具结果 + 收尾回复） */
const COMPACT_WRAP_UP_TOKENS = 200;

/** 一个工具的定义取值（描述 + JSON schema）：toolDefsOf / toolsDigestOf 共用同一份口径 */
function toolFunctionOf(name: string, item: unknown): { name: string; description: string; parameters?: unknown } {
    const tool = item as { description?: unknown; inputSchema?: { toJSONSchema?: () => unknown } };
    let parameters: unknown;
    try {
        parameters = typeof tool.inputSchema?.toJSONSchema === 'function' ? tool.inputSchema.toJSONSchema() : undefined;
    } catch {
        parameters = undefined;
    }
    return {
        name,
        description: typeof tool.description === 'string' ? tool.description : '',
        ...(parameters === undefined ? {} : { parameters }),
    };
}

/** 工具声明投影（名字 / 描述 / JSON schema）：估算与指纹共用同一份，避免两套口径 */
function toolDefsOf(tools: ToolSet | undefined): unknown[] {
    if (tools === undefined) return [];
    const defs: unknown[] = [];
    // 保序（不 sort）：指纹要跟着「真发给模型的那份顺序」走 —— 顺序变了就是前缀变了。
    for (const name of Object.keys(tools)) {
        defs.push({ type: 'function', function: toolFunctionOf(name, tools[name]) });
    }
    return defs;
}

/**
 * 工具声明的 token 估算（每请求固定带上，compactEstimate 用）。
 *
 * 与 runAgent 的 systemTokens 互补：那边只算了 system 文本（没算 tools）；这里把每个工具
 * 的名字 / 描述 / 参数 JSON schema 投影后再估 —— `inputSchema` 是 zod schema 时优先用它
 * 自己的 `toJSONSchema()`。估个量级给固定开销，不做精确对账。
 */
function estimateToolsTokens(tools: ToolSet | undefined): number {
    if (tools === undefined) return 0;
    try {
        return estimateTokensOf(JSON.stringify(toolDefsOf(tools)));
    } catch {
        return 0;
    }
}

/**
 * 工具集规范化：按工具名升序重建对象，固定 AI SDK 拼请求体时的 tools 顺序。
 *
 * 为什么必须规范化（2026-12-20 真事故）：AI SDK 按对象插入顺序序列化 tools，而装配方
 * 重新拆分 / 拼接工具包时顺序会变（`{...chat, ...work}` 把 work-tools 挪到末尾）——
 * 内容逐字相同、sha 却变了 ⇒ 服务商缓存前缀整段失效（132k tokens 全价）。
 * 排序后顺序只由工具名决定，怎么装配都不影响前缀。
 */
export function canonicalToolsOf(tools: ToolSet | undefined): ToolSet | undefined {
    if (tools === undefined) return undefined;
    const out: ToolSet = {};
    for (const name of Object.keys(tools).sort()) out[name] = tools[name];
    return out;
}

/**
 * tools 定义指纹（不可控前缀）：名字 / 描述 / JSON schema 变了 ⇒ 请求前缀变了。
 *
 * AI SDK 自己把 tools 定义拼进请求体，我们只能观察不能续写进 user 增量 ——
 * 所以拿它判断「上一轮真发的 tools 与现在这份是否仍逐字节一致」。
 * 顺序也算前缀的一部分（以前这里对键 sort 过一次，顺序变了指纹不变 → 漏登 known-reset，
 * 2026-12-20 20413 被归因成未发现的 self bug）；调用方传进来的应是 canonicalToolsOf 之后的集。
 */
export function toolsFingerprintOf(tools: ToolSet | undefined): string {
    if (tools === undefined) return 'none';
    try {
        return fingerprint(JSON.stringify(toolDefsOf(tools)));
    } catch {
        return 'unserializable';
    }
}

/**
 * 逐工具摘要（工具名 → 该工具定义的指纹）：**只给诊断用**，不参与换段判据。
 *
 * 为什么要它（2026-12-21，u14）：那天的「工具定义变了」5 连发只能看到 `tools-changed`，
 * 无从判断是 `canonicalToolsOf` 非确定性还是部署真的换了工具定义（事后查证是后者）。
 * 把上一次的逐工具摘要落盘，失配时算 diff，才能说出「新增 / 删了 / 改了哪些工具」。
 */
export function toolsDigestOf(tools: ToolSet | undefined): Record<string, string> | undefined {
    if (tools === undefined) return undefined;
    const out: Record<string, string> = {};
    for (const name of Object.keys(tools)) {
        try {
            out[name] = fingerprint(JSON.stringify(toolFunctionOf(name, tools[name])));
        } catch {
            out[name] = 'unserializable';
        }
    }
    return out;
}

/** 两份逐工具摘要的差：新增 / 删掉 / 改了的工具名（各按字典序） */
export interface ToolsDigestDiff {
    added: string[];
    removed: string[];
    changed: string[];
}

export function diffToolsDigest(
    prev: Record<string, string> | undefined,
    next: Record<string, string> | undefined,
): ToolsDigestDiff {
    const a = prev ?? {};
    const b = next ?? {};
    const added = Object.keys(b)
        .filter((n) => !Object.hasOwn(a, n))
        .sort();
    const removed = Object.keys(a)
        .filter((n) => !Object.hasOwn(b, n))
        .sort();
    const changed = Object.keys(b)
        .filter((n) => Object.hasOwn(a, n) && a[n] !== b[n])
        .sort();
    return { added, removed, changed };
}

/** 差 → 一句人话（没差 = 空串）：`新增 run_code；删了 job；改了 bash、history` */
export function describeToolsDiff(diff: ToolsDigestDiff): string {
    const parts: string[] = [];
    if (diff.added.length > 0) parts.push(`新增 ${diff.added.join('、')}`);
    if (diff.removed.length > 0) parts.push(`删了 ${diff.removed.join('、')}`);
    if (diff.changed.length > 0) parts.push(`改了 ${diff.changed.join('、')}`);
    return parts.join('；');
}

function collapsedLabel(count: number): string {
    return `[更早的 ${String(count)} 条消息已折叠]`;
}

/**
 * 折叠说明的「找回指引」：被折的是哪几轮 + 原文在哪能搜回来。
 *
 * 原文并没有丢 —— `agent_session_messages` 的退休行（`retired_at IS NOT NULL`）里原样留着；
 * 但以前 note 只写「[更早的 N 条消息已折叠]」，接手者根本不知道有这回事，只能去翻 git / journal 猜状态。
 * 这里常驻一行指引（很小），并带上 `deriveCompactPosition` 算出的轮范围。
 */
function collapsedHint(position?: CompactPosition): string {
    const from = position?.turnFrom;
    const to = position?.turnTo;
    const range =
        from === undefined || to === undefined
            ? ''
            : from === to
              ? `（轮 ${String(from)}）`
              : `（轮 ${String(from)}–${String(to)}）`;
    return `旧原文没丢${range}：run_code 调 api.history.search({ q, filters: { chatId: id } }) 定位拿 ref → api.history.get({ ref }) 取原文（旧 api.chat.sessionHistory 仍可用）`;
}

/** 折叠说明的头部（label + 找回指引）；`applyCollapsedNote` 写、`compactEstimate` 估 token 共用同一份 */
function collapsedNoteHead(count: number, position?: CompactPosition): string {
    if (!(count > 0)) return '';
    return `${collapsedLabel(count)}\n${collapsedHint(position)}`;
}

/**
 * 退避等待（可被 abort 打断）。停摆重试用：重试必须有间隔（网关排队时连打只会更慢），
 * 但也**不能**让「重试」变相把这一轮拖成永不结束 —— abort 一来立刻放行。
 */
function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
    if (ms <= 0 || signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
        const done = (): void => {
            clearTimeout(timer);
            signal.removeEventListener('abort', done);
            resolve();
        };
        const timer = setTimeout(done, ms);
        (timer as { unref?: () => void }).unref?.();
        signal.addEventListener('abort', done, { once: true });
    });
}

function withResolve(): { promise: Promise<void>; resolve: () => void } {
    let resolve: () => void = () => undefined;
    const promise = new Promise<void>((res) => {
        resolve = res;
    });
    return { promise, resolve };
}

function addTokenUsage(a: TokenUsage | undefined, b: TokenUsage | undefined): TokenUsage | undefined {
    if (a === undefined) return b;
    if (b === undefined) return a;
    const cacheReadTokens =
        a.cacheReadTokens === undefined && b.cacheReadTokens === undefined
            ? undefined
            : (a.cacheReadTokens ?? 0) + (b.cacheReadTokens ?? 0);
    const cacheWriteTokens =
        a.cacheWriteTokens === undefined && b.cacheWriteTokens === undefined
            ? undefined
            : (a.cacheWriteTokens ?? 0) + (b.cacheWriteTokens ?? 0);
    return {
        inputTokens: a.inputTokens + b.inputTokens,
        outputTokens: a.outputTokens + b.outputTokens,
        ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
        ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
    };
}
