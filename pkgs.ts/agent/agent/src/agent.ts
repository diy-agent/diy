// agent.ts —— 一次 bot 运行：streamText → AgentEvent（文本 / 推理 / 工具 / 结束）。
//
// 除了"给 UI 看的事件流"，这里还负责把**这一轮真正喂进模型的完整消息**回传给调用方
// （assistant 带 tool call / tool result / reasoning 都在里面），session 用它维护自己的原生对话。

import {
    stepCountIs,
    streamText,
    type LanguageModelUsage,
    tool,
    type Experimental_Steering,
    type LanguageModel,
    type ModelMessage,
    type ToolSet,
} from 'ai';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import type { Span } from '@opentelemetry/api';
import { z } from 'zod';
import { localISOString } from '@diy-agent/time';
import { sha256Hex } from './sha256';

import { errorFactsOf, friendlyError, isContextOverflow, isTransportFailure } from './errors';
import { cacheExpiredTriggerOf, CACHE_COMPACT_MIN_TOKENS, estimateMessagesTokens, guardFoldCutIndexOf, guardFoldSigOf, watermarkOf, type WatermarkDiagnosis, type WatermarkResult } from './context-guard';
import type { CompactSettings } from '@diy-agent/compaction';
import { scrubMedia } from './media-scrub';
import { contextWithSpan, endChildSpan, startChildSpan } from './tracing';
import { parseEnvelopeObject } from '@diy-agent/context';
import type { ModelPricing } from '@diy-agent/llm-provider/cost';
import type { ProviderStrategies } from '@diy-agent/llm-provider/strategies';
import type { CapturedCase } from './case-capture';
import {
    capturePlanOf,
    digestRequest as contentDigestOf,
    outputAttributesOf,
    requestAttributesOf,
    type ContentCapturePlan,
    type RequestDigest,
} from './llm-content';
import { withPreSendCheck, withRawCapture, type RawRequestSink } from './raw-capture';
import { isPrefixBreakBlocked } from './request-digest';
import {
    effectiveModelKeyOf,
    maxOutputTokensOf,
    modelOf,
    modelRatesOf,
    parseModelKey,
    type RequestDigestSink,
} from '@diy-agent/model-runtime';
import type { ErrorFacts } from '@diy-agent/protocol';

import type { LlmTiming, TimingSink } from '@diy-agent/model-runtime';
import {
    DEFAULT_UNBOUNDED_TOOLS,
    StallWatchdog,
    stallMessage,
    stallTimeoutsFromEnv,
    type StallInfo,
} from './stall-watchdog';
import { withToolHardTimeout } from './tool-hard-timeout';
import type { AgentEvent, Bot } from './types';

/**
 * 业务包的日志只走 OTel **接口**（##482：默认 noop，装配层设了 provider 才落地）。
 * 这里唯一要说的事就是「SDK 把错误接住后我们怎么记」。
 */
const agentLog = logs.getLogger('entity-runtime:agent');

/**
 * 装配方注入的「额外停止条件」入参里引擎会用到的子集：`steps[].toolCalls / toolResults`。
 *
 * 核心引擎**不认识具体工具**：什么时候算「这一轮该在这步收尾」由工具方判定（例如 chat-tools
 * 的 `loopReportStopWhen` / `askStopWhen`），由装配根通过 `RunOptions.stopWhen` 注入。
 */
export interface RunStopStep {
    readonly toolCalls?: readonly { readonly toolName: string; readonly input?: unknown }[];
    readonly toolResults?: readonly { readonly toolName: string; readonly output?: unknown }[];
}
export type RunStopWhen = (context: { readonly steps: readonly RunStopStep[] }) => boolean | PromiseLike<boolean>;

export interface RunOptions {
    bot: Bot;
    modelKey: string;
    /** 算价器（实例注入；组合根 `builtinModelPricing()` / 自建一份 —— 不再有全局策略表） */
    pricing: ModelPricing;
    /** provider 策略表（实例注入；组合根 `builtinProviderStrategies()` / 自建一份） */
    providerStrategies: ProviderStrategies;
    /**
     * 每步读一次当前模型键（缺省 = 用 `modelKey` 的固定值）。
     * 给 session 用：用户切模型后，**当前这一轮的下一次 LLM 请求**就换过去（不等下一轮）。
     */
    getModelKey?: () => string;
    /** 这一轮开始时的完整上下文（session 自己拼：公共条目 + 自己的私有过程） */
    messages: ModelMessage[];
    /** 推理强度（如 low / medium / high；缺省/空 = 不传，交给模型/服务商） */
    reasoningEffort?: string;
    signal: AbortSignal;
    /** 由调用方分配（同 turn 的多个 bot 共享 turnId） */
    turnId?: string;
    /**
     * 会话 id（provider 的会话路由 / 亲和键；opencode 网关缺了它直接 400 `MissingSessionID`）。
     * 缺省 = 用本轮 `turnId` —— 与旧版「建 provider 时取一次时间戳」同粒度，只是可复现、可测。
     */
    sessionId?: string;
    /** next-step 插入点：SDK 在 step 边界把消息作为独立 user 消息追加 */
    steering?: Experimental_Steering;
    /** 房间装配的工具；不传 = 只用内置的 get_time（测试 / 无目录房间） */
    tools?: ToolSet;
    /**
     * 工具用法说明（房间知道自己给了哪些能力）：**结构化 map**（键 = 主题：files / journal /
     * ask / units / jobs / vision / run_code / a2ui，每值一段），或单个字符串（旧调用方：包成 general）。
     */
    toolsHint?: ToolsHint;
    /**
     * 上下文信封的 YAML 片段（`help:` + `vars:`；由 `ContextSession.system` 渲染）——
     * 与 `instructionsOf()` 的静态段拼成**一份合法 YAML**（system 消息）。
     * 不传 = 只有静态段（测试 / 无工作目录的房间）。
     */
    systemContext?: string;
    /**
     * 可选的情境说明（自由文本，如迁移态的当前状态）→ system YAML 的顶层 `context:` 块标量。
     * 不要用它放规则（规则是 `systemContext` 信封里的变量）。
     */
    systemNote?: string;
    /**
     * 本步的变量增量（vars 信封）：**每一步都取一次**，与「人说话 / 恢复 /  agent 间结论」
     * 的时机无关。返回空串 = 这一步什么都没变（不注入）。
     *
     * 由房间的 `ContextSession` 提供（`step().user`）；session 只负责在 step 边界调用。
     */
    takeDelta?: () => string | Promise<string>;
    /** 该步已经成功收尾 ⇒ 推进快照（`ContextSession.commit()`）；失败 / 重试不推进 */
    commitDelta?: () => void | Promise<void>;
    /** 测试注入模型（缺省按 modelKey 解析） */
    model?: LanguageModel;
    /** 测试注入：modelKey → 模型实例（缺省走目录 `modelOf`；per-step 换模型也走它） */
    resolveModel?: (modelKey: string) => LanguageModel;
    /**
     * 包在最底层 fetch 外面的装饰器（缺省不装）。
     *
     * 唯一的生产外用途是 **dev 的故障注入**（`apps/diy/server/dev-chaos.ts`）：它要按剧本
     * 造 HTTP 级故障（断流 / 429 / 首包长尾），而这一层是唯一「刚好在真 fetch 上面」的位置。
     * 产品路径永远不传 —— 不传时传给 `modelOf` 的也是 `undefined`，行为与改动前逐字节相同。
     */
    decorateFetch?: (next: typeof globalThis.fetch) => typeof globalThis.fetch;
    /**
     * 每次模型请求的**原始请求体**（u49）：交给宿主落 raw 日志。
     *
     * 不传 = 不记（产品路径零成本）；传了也只读 `init.body` 那个字符串，不改请求。
     */
    onRawRequest?: RawRequestSink;
    /**
     * **发前预检**（u10）：在 fetch 出口、字节尚未发出时拿到真 `init.body` 字符串。
     *
     * 抛错 = **不发送**（错误会变成本次调用的失败）；返回 = 正常发。与 `onRawRequest` 的分工：
     * 那个是旁路（只读，错了也照发），这个是阻断点。
     */
    onBeforeRequest?: (body: string) => void;
    /**
     * 每一步结束时回传"本步新增的消息"，按 step 顺序拼接就是这一轮的完整增量：
     *   本步被插入的 steering 用户消息 + 每步注入的 vars 变量增量（`contextDelta`）+ 模型产出的 assistant / tool 消息。
     *
     * `info.contextDelta` 是那条 `vars:` 增量消息的引用：宿主据此把它标成 `verbatim`（原字节重放，
     * 载入时不要当老消息升级成信封）。
     */
    onStepTranscript?: (messages: ModelMessage[], info?: { contextDelta?: ModelMessage }) => void | Promise<void>;
    /**
     * 顶层工具**真正执行之前**回传这次调用（`onToolExecutionStart`）。
     *
     * 给会话日志用：有副作用的工具（起后台进程 / 写文件 / 发消息）必须在执行前就落盘，
     * 进程死在工具中间时，恢复侧才知道「这次调用发生过、结果未知」，不会当没发生过。
     */
    onToolStart?: (call: { toolCallId: string; toolName: string; input: unknown }) => void | Promise<void>;
    /**
     * **每一步**的真实用量（token）—— 请求级计费口径，一产生就回传。
     *
     * 与 `onUsage` 的分工（2026-12-08 定）：
     *   · 本钩子 = 单步、每步都调（含失败 / 中断前已经跑完的步）—— 会话层据此**每步落盘**，
     *     于是进程中途死掉、或这一轮以失败收尾，已花掉的 token 也不会凭空消失；
     *   · `onUsage` = 整轮之和、只在正常收尾调一次 —— 保留给不需要逐请求明细的调用方。
     *     **它拿不到失败轮的量**（收尾代码根本走不到），所以不能拿它当计费唯一来源。
     */
    onStepUsage?: (usage: {
        /** 本轮内的步序号（0 起，与 ai-sdk 的 stepNumber 同口径） */
        step: number;
        /** 这一步实际用的模型键（每步可能被 getModelKey 换掉；空串 = 跟随数据根缺省） */
        modelKey: string;
        usage: {
            inputTokens: number;
            outputTokens: number;
            cacheReadTokens?: number;
            cacheWriteTokens?: number;
        };
        /** 一次模型调用的耗时（毫秒；onLanguageModelCallEnd 的 responseTimeMs） */
        durationMs?: number;
        /** 一次模型调用的起始时刻（epoch ms；onLanguageModelCallStart 记下，间隔口径用） */
        startedAt?: number;
        /** 一次模型调用**结束**时刻（epoch ms；onLanguageModelCallEnd 时记下）—— 缓存 idle 的起点 */
        endedAt?: number;
        /** 调用结束状态 */
        status?: 'ok' | 'error';
        /** 模型收尾原因（stop / tool-calls / length …） */
        finishReason?: string;
    }) => void | Promise<void>;    /**
     * 本轮**全部步**的真实用量（token）—— 计费口径（多步时是各步之和）。
     * 不要拿它当上下文水位：40 步 × 20 万会把「20 万上下文」报成 800 万，
     * 压缩判据会因此误触发（2026-11-28 实证：turn=102 一启动就压）。
     */
    onUsage?: (usage: {
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens?: number;
        cacheWriteTokens?: number;
    }) => void;
    /**
     * 本轮**结束时的上下文占用**（最后一步的 inputTokens）—— 压缩水位的唯一来源。
     *
     * 为什么不能用 `onUsage`：AI SDK 的 `result.usage` / `totalUsage` 都是**各步之和**
     * （官方注释：sum of all step usages）；一步就把整份上下文重发一遍，求和自然到几百万。
     * 只有 `step.usage`（每一步各自的）回答「这一次请求有多大」。
     */
    onContextUsage?: (usage: { inputTokens: number; outputTokens: number }) => void;
    /**
     * 本轮的**输出上限**（`max_tokens`）。不传 = 按 modelKey 推（provider 硬上限 / 场景缺省）。
     * **不要省成 undefined 再指望服务端缺省**：那会让长回答被静默截断（见 `maxOutputTokensOf`）。
     */
    maxOutputTokens?: number;
    /**
     * 停摆判定的时长（首包 / 块间隔 / 工具执行）。不传 = 按环境读缺省（见 `stall-watchdog.ts`）。
     * 测试用它把 3 分钟压成几毫秒。
     */
    stallTimeouts?: { firstMs: number; idleMs: number; toolMs: number };
    /**
     * 可以等任意久的工具（缺省 `['ask']`，见 `stall-watchdog.ts`）：这些不计入工具时段的上限。
     * 传空数组 = 所有工具都受 `stallTimeouts.toolMs` 约束（排障时用）。
     */
    unboundedTools?: Iterable<string>;
    /**
     * **所有工具的硬超时**（毫秒，Work #330 u1）：到点必返回一条工具级失败
     * （`agent/tool-hard-timeout`），并 abort 传给工具的 signal（bash 据此杀整进程组）。
     *
     * 不传 = 不装（测试 / 无预算宿主）；装配根（diy）显式传 `--tool-timeout-ms` 的解析值。
     * `unboundedTools` / `ask` 这类本来就该无界的工具不受它约束。
     */
    toolHardTimeoutMs?: number;
    /**
     * 步数上限（工具循环）。不传 = `DEFAULT_MAX_STEPS`。
     *
     * 为什么必须有：`stopWhen` 缺省**不限步数**时，唯一刹车是用户点停止 —— 手动对话没问题，
     * 一旦接上远程 / 后台 / 多端，一次工具循环就能跑到天亮。diy1 的口径是 200（
     * `local-agent.ts` 的分层缺省），这里对齐。
     */
    maxSteps: number;
    /**
     * 额外停止条件（装配方注入；不传 = 只有 maxSteps 刹车）。返回 true 的那一步后模型循环停下；
     * 引擎据「是它让循环停的」把 finishReason `tool-calls` 归一为 `stop` —— 主动收尾不是
     * 「工具结果没回来」（否则 `end-reason.ts` 报 tool-mismatch）。条件应是纯函数（每次判停都会调）。
     */
    stopWhen?: RunStopWhen;
    /**
     * 模型窗口（token）。给了就在**每一步**把超量的工具输出折叠掉（见 `context-guard.ts`）——
     * 压缩只在轮首看一次水位，而 200 步的轮次能把请求从 20 万堆到 100 万（2026-11-27 实证）。
     * 未知 ⇒ 不轧（不猜窗口，与压缩判据同一条规矩）。
     */
    windowTokens?: number;
    /**
     * 轮内首次超线（本步要发的东西超过触发线）或缓存过期时叫一次：**让 session 真压一次**。
     * kind = 'watermark'（token 超线）/ 'cache-expired'（idle ≥ TTL 且上下文够大）。
     *
     * 为什么在轮内也要压（2026-12-12 用户裁：自动压缩与手动压缩统一）：只折叠的话，
     * 历史一条没少、下一步还要再折一遍，而且折点每步变一次、prompt 缓存每步全 miss。
     * 这里只负责**通知**（session 拿得到 turn/turnId，压缩与落卡都在它那侧）；
     * 本步仍然用折叠后的消息发（消息是 SDK 累积的，压缩改变不了本步）。
     * 一轮最多叫一次。
     *
     * 返回 `true` = 已由它处理了本步的换段（真压了 / 登记了 guard-fold）；返回 `false` / `void` = 没处理
     * （压不动 / 压的时候抛了错）—— 此时若本步折叠改了前缀，调用方会补调 `onGuardFold` 登记换段。
     *
     * ⚠ 2026-12-31（Work #321 起）：轮内**不再真压**（真压留给下一轮轮首的统一判定
     * `shouldCompact`）—— `onWatermark` 现在只是「本步看到了触发条件」的**通知**（宿主打 pending 标记）。
     * 轮内折叠视图的换段登记一律走 `onGuardFold`，不再用本回调返回值抑制。
     */
    onWatermark?: (kind: 'watermark' | 'cache-expired') => Promise<boolean | void> | boolean | void;
    /**
     * 轮内水位折叠视图（`guarded`）**本步改了折点**（折了多少条变了）时叫一次。
     *
     * 与 `onWatermark` 分工：`onWatermark` 是「首次超线 → 真压一次」（一轮一次，且可能压不动）；
     * 这个是「折叠视图又变了 → 再登记一条换段」。折叠是「按 token 从最早折到 target」算的 ——
     * 后续步骤 token 还在涨，折点会继续前移（多折几条更早的工具输出），前缀就再破一次；
     * 只登记一次的话下一步会被发前预检判成 unexpected，prefix 重建两次用尽即整轮报错
     * （2026-12-31 实测 A-big-read：一轮 12 步后撞 #39 条消息变 + 重建 2 次 → 整轮失败）。
     */
    onGuardFold?: () => Promise<void> | void;
    /** 压缩配置（`compact.yaml` 的 ratio 一对：轮内护栏与轮首压缩共用；thunk 热生效） */
    getCompactSettings?: () => CompactSettings | undefined;
    /** 工具输出原文位置（toolCallId → resume；与 `truncated.resume` 同形）—— 折时写进头里（#334 u3） */
    toolOutputResumeOf?: (toolCallId: string) => string | undefined;
    /** 模型 prompt cache TTL 估计（ms）：用于缓存过期触发；不传 = 不判断缓存过期 */
    cacheTtlMsOf?: (modelKey: string) => number | undefined;
    /** 上一轮模型请求**结束**时刻（本步 step 0 判 idle 用；轮内后续步用 lastCallEndedAt） */
    initialLastRequestEndedAt?: number;
    /** 缓存过期触发的最少上下文 token（缺省 CACHE_COMPACT_MIN_TOKENS = 100k） */
    cacheCompactMinTokens?: number;
    /**
     * 失败轮留一份 case（`CapturedCase`，永不抛）：**由宿主注入**（entity-runtime 接
     * `captureCase(modelHome(), c)`）。不进这个文件静态 import：`case-capture.ts` 是
     * node:fs，而本文件在 `@diy-agent/agent` 的 `.` 入口里可达（2026-12-20 u2 后半）。
     * 不传 = 不留 case（安全模式 / 直接调 runAgent 的测试本来就不该碰文件）。
     */
    onFailureCase?: (captured: CapturedCase) => void;
}

/** 缺省步数上限（与 diy1 缺省同值：200）；到顶不算失败，按 `max-steps` 收尾 */
export const DEFAULT_MAX_STEPS = 200;

const defaultTools = {
    get_time: tool({
        description: '获取当前时间（ISO 字符串；缺省 = 本地时区 + 偏移）',
        inputSchema: z.object({
            timezone: z.string().optional().describe('IANA 时区，例如 Asia/Shanghai；缺省 = 本机时区'),
        }),
        execute: async ({ timezone }) => {
            const now = new Date();
            // 缺省给本地时区（`+0800`）—— 以前返回 UTC 串又标 'UTC'，模型照着说时间会差 8 小时
            if (timezone === undefined) {
                return { now: localISOString(now), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone };
            }
            return { now: now.toLocaleString('zh-CN', { timeZone: timezone }), timezone };
        },
    }),
};

/**
 * 产品级的「输出约定」—— 所有 bot 都带，用户改 persona 也覆盖不掉。
 *
 * 为什么要从知识库提到代码里：`rule/deliver#address-form` 早就写了「地址别裹进 `**` / 反引号 /
 * 中文括号」，但它躺在设备知识库里，**要 bot 主动去查才知道** —— 2026-11-30 实测就漏了，
 * 结果是用户点开链接是 `about:blank#blocked`。凡是「每个 bot 每轮都必须守」的规矩，
 * 不能依赖主动查询；`instructionsOf()` 是唯一每个 bot 每轮都经过的地方。
 *
 * 2026-12-31（Work #325 u1）：规则类文本不再常驻 system —— 输出约定全文搬到内置 skill
 * `diy-agent-output-conventions/SKILL.md`（随包发布、启动时自动装到 `<diyhome>/.agents/skills/`）；
 * 这里只留一句极短引用（告诉模型去哪读全文，保持缓存前缀短而稳定）。
 */
export const OUTPUT_CONVENTIONS =
    '输出约定（产品级）见内置技能 diy-agent-output-conventions：结论先行 / 列表表格 / 图 / 裸 URL 给地址 / ref 引用写法；' +
    '用 skill 工具按名读全文（与用户风格冲突时以它为准）。';

/** 工具用法说明：结构化 map（键 = 主题）或单串（包成 `general`） */
export type ToolsHint = string | Readonly<Record<string, string>>;

/** 没有工具时 system 里的工具段默认值（测试 / 无目录房间） */
const DEFAULT_TOOLS_HINT = '回答简洁；需要时间时调用 get_time 工具。';

function toolsSectionOf(toolsHint: ToolsHint | undefined): Record<string, string> {
    if (toolsHint === undefined) return { general: DEFAULT_TOOLS_HINT };
    if (typeof toolsHint === 'string') return { general: toolsHint };
    return { ...toolsHint };
}

/**
 * system 的唯一拼装点（纯函数，便于单测）。
 *
 * **整份 system 是一份紧凑 JSON 对象**（2026-12-23 用户裁：wire 从 YAML 改紧凑 JSON；
 * 不许有裸散文，每段都有自己的顶层键）：
 *   - 静态段（这里拼）：`context` → `tools` → `conventions`；
 *   - 上下文信封（`systemContext`，由 `@diy-agent/context` 的会话渲染）：`help` → `vars`。
 * 空的可选段（context / systemContext）整键缺席 —— 缺席 ≠ 空串。
 *（2026-12-16 u28 起：identity / persona 搬进 `vars.identity`，不在静态段顶层。）
 * 这些键的中文字段说明由各 provider 自己的 help 出（2026-12-27 u13：静态段已 provider 化）。
 */
export function instructionsOf(opts: {
    /** 上下文信封的 JSON（顶层 = 各单元 `{help?, vars}`）—— 已含 tools / conventions / context 等全部单元 */
    systemContext?: string;
    /** 可选的情境说明（自由文本）→ 顶层 `context`；**老调用方**（还没 provider 化的宿主）用 */
    systemNote?: string;
    /** 工具用法说明（主题 → 一段）；**老调用方**用（2026-12-27 起 diy 那两个都是 provider） */
    toolsHint?: ToolsHint;
}): string {
    const ctxText = (opts.systemContext ?? '').trim();
    const hasStatic = opts.toolsHint !== undefined || (opts.systemNote ?? '').trim() !== '';
    /*
     * 2026-12-27（u13）：静态段（tools / conventions / systemNote）已全部搬成 context provider ——
     * 没传静态输入时**不再凭空补一份默认 tools / conventions**（否则会盖在信封同键前面、
     * 把「顶层按单元名字典序」的键序打乱，PR #1310 review nit 2）。
     */
    if (!hasStatic) return ctxText;
    const base = staticObjectOf(opts);
    if (ctxText === '') return JSON.stringify(base);
    const parsed = parseEnvelopeObject(ctxText);
    if (parsed !== null) return JSON.stringify({ ...base, ...parsed });
    return `${JSON.stringify(base)}\n${ctxText}`;
}

/** 静态段的对象形态（`context?` → `tools` → `conventions`），供 instructionsOf / staticSectionsOf 共用 */
function staticObjectOf(opts: { systemNote?: string; toolsHint?: ToolsHint } = {}): Record<string, unknown> {
    const head: Record<string, string> = {};
    if (opts.systemNote !== undefined && opts.systemNote.trim() !== '') head['context'] = opts.systemNote;
    const tail: Record<string, unknown> = {
        tools: toolsSectionOf(opts.toolsHint),
        conventions: OUTPUT_CONVENTIONS,
    };
    return { ...head, ...tail };
}

/**
 * system 的**静态段**（不含信封 `help` / `vars`）：`context?` → `tools` → `conventions`（紧凑 JSON）。
 *
 * 与上下文信封分开：静态段由代码现拼（toolsHint / OUTPUT_CONVENTIONS / systemNote）；
 * 2026-12-27 u13 起这些内容已迁到 context provider（vars/updates），静态段只作兼容兜底，
 * 不再参与独立的 static-changed 换段判据。
 */
export function staticSectionsOf(opts: { systemNote?: string; toolsHint?: ToolsHint } = {}): string {
    return JSON.stringify(staticObjectOf(opts));
}

/**
 * 把一个「可能很大、可能不是字符串」的值转成 **span 属性**（受正文开关控）。
 *
 * 为什么需要它：Langfuse 的 TOOL observation 靠 `langfuse.observation.input/output`
 * 显示「调了什么、回了什么」—— 不写这两个键，面板里就只剩一个工具名（实测如此）。
 *
 * 三条约束：
 *   · **开关关了就一个属性都不写**（与 `gen_ai.*.messages` 同进同出，不另立开关）
 *   · **单值不超过正文那份预算**（span 属性有字节上限，超了 `FileSpanExporter` 会整块丢）
 *   · 非字符串先 `JSON.stringify`（工具入参基本都是对象；丢了结构就没法看）
 */
function contentAttrsOf(key: string, value: unknown, plan: ContentCapturePlan): Record<string, string> {
    if (!plan.enabled || value === undefined) return {};
    let text: string;
    if (typeof value === 'string') {
        text = value;
    } else {
        try {
            text = JSON.stringify(value) ?? String(value);
        } catch {
            // 循环引用之类的：说清是「序列化不了」，不要静默丢
            text = '[无法序列化为 JSON]';
        }
    }
    if (text.trim() === '') return {};
    return {
        [key]:
            text.length <= plan.maxChars
                ? text
                : `${text.slice(0, plan.maxChars)}…(+${String(text.length - plan.maxChars)} chars)`,
    };
}

/**
 * 工具调用的**一句话摘要**（`diy.tool.brief`）：给人看的「这一步在干嘛」。
 *
 * 为什么单独要这么个短标记：本地 trace 落盘只留骨架（`CONTENT_ATTRIBUTE_KEYS` 被 strip），
 * 于是最慢工具 span（`diy.tool.bash 375.7s`）看不出跑的是什么 —— 2026-12-17 实测只能回 DB 翻。
 *
 * 只取入参里**人写的说明字段**（`bash` 的 `description` 等）；没有就不写这个属性。
 * **绝不**退化成 JSON 片段：`diy.tool.brief` 不在 `CONTENT_ATTRIBUTE_KEYS` 里，
 * 入参正文片段会随外送出口（Langfuse / OTLP）出去 —— 复审 2026-12-17 打回过这条路。
 */
const TOOL_BRIEF_MAX_CHARS = 120;
function toolBriefOf(input: unknown): string | undefined {
    if (input === null || typeof input !== 'object') return undefined;
    const record = input as Record<string, unknown>;
    for (const key of ['description', 'summary', 'title', 'purpose']) {
        const value = record[key];
        if (typeof value === 'string' && value.trim() !== '') {
            return value.trim().slice(0, TOOL_BRIEF_MAX_CHARS);
        }
    }
    return undefined;
}

/** 推理强度 → ai-sdk 的 providerOptions（键 = 模型键里的 provider；空/缺省不传） */
function providerOptionsOf(
    modelKey: string,
    reasoningEffort: string | undefined,
): Record<string, { reasoningEffort: string }> | undefined {
    const effort = reasoningEffort?.trim();
    if (effort === undefined || effort === '') return undefined;
    try {
        const provider = parseModelKey(effectiveModelKeyOf(modelKey)).provider;
        return { [provider]: { reasoningEffort: effort } };
    } catch {
        return undefined;
    }
}

export async function* runAgent(options: RunOptions): AsyncIterable<AgentEvent> {
    /**
     * 事件序号：**只有结构性事件才 +1**（开跑 / 工具调用 / 收尾），增量不带新号。
     *
     * 为什么：投影层把 `seq` 当作条目的版本号（`Projector` 取 `Math.max`）。以前每个
     * `text.delta` 都拿一个新号，于是 `Item.seq` 变成了 **token 计数** —— 一轮几千个 delta
     * 就能把一个本该很小的"第几个事件"推到上万，可读性和可比较性都没了。
     * 修完之后 `seq` 只数事件；但它仍然**不是**全局版本号：落库时 `db.appendItem` 会把
     * 它换成行号（同一件事的两个号），所以判新旧仍然不能只看它 —— 那是下一步的事。
     *
     * 增量共用一个号不会丢信息：一个条目的文本是**累加**的，不需要一个号来区分哪一片。
     */
    let seq = 0;
    const turnId = options.turnId ?? `turn-${Date.now().toString(36)}`;
    const messageId = `msg-${Date.now().toString(36)}`;

    yield { seq: ++seq, type: 'run.started', turnId, messageId };

    // 调用方（session）已经算好了（含 env 覆盖）就直接用，别再算一遍：
    // 两处各算一遍虽然眼下幂等，但 env / provider 上限的规则一改就会漂成两种结果。
    // 只有直接调 `runAgent` 的调用方（测试、一次性跑）才在这里补算。
    const maxOutputTokens = options.maxOutputTokens ?? maxOutputTokensOf(options.modelKey);
    const maxSteps = options.maxSteps;

    /**
     * 自家中止开关：把两条来路了接到同一个 signal —— 调用方（用户点停止）与看门狗（上游停摆）。
     * 合同：调用方的 abort 原样传递（SDK 照旧抛 AbortError），看门狗的中止由下面转成 `run.failed`。
     */
    const stall = new AbortController();
    let stallInfo: StallInfo | undefined;
    /**
     * 停摆那一刻「本次调用吐没吐过字」的快照。
     *
     * 必须在 onStall 里立刻记下来：abort 之后 ai-sdk 还会吐一个 `abort` part，
     * 主循环会把它当「非结构性 part」处理 —— 等收尾时再读 `emittedInCall` 会读成 true，
     * 于是「一个字都没发出去的停摆」变成不可重试（2026-11-30 实测踩到）。
     */
    let emittedAtStall: boolean | undefined;
    /** 轮内首次超线是否已经叫过 `onWatermark`（一轮只压一次，不每步压） */
    let watermarkCompacted = false;
    /** 上一步折叠视图的结构签名（undefined = 上一步没折；变了才再登记换段） */
    let lastGuardFoldSig: string | undefined;
    /** 折叠台账（#334）：已折过的 toolCallId —— 折点锁住，只增不减（下一步原样传回给 watermarkOf） */
    let guardFoldedIds: string[] = [];
    /**
     * 本步 `prepareStep` 注入的 `vars:` 增量原文（没有变化 = undefined）。
     *
     * 注入的这条 user 消息只存在于 SDK 的临时 messages 里，不在 `step.response.messages` 中；
     * 不把它跟着本步一起交给 `onStepTranscript`，它就不会落 transcript —— 换轮重建 messages
     * 时消失，而 system 快照又是冻结的，模型就会跨轮回退到旧值（2026-12-16 实测）。
     * 重试会再次进 prepareStep（同一步号、cursor 未 commit），覆盖成同一份文本，落盘只落一次。
     */
    let pendingDeltaText: string | undefined;
    /**
     * 失败 / 中止的步收尾：`prepareStep` 已把 `vars:` 增量发给了模型（成为这条请求的末条），
     * 但没走到 `onStepFinish` ⇒ 这条增量没落 transcript。下一轮重建 messages 时它消失，
     * 而上一条请求的末尾正是它 ⇒ 前缀从这一条起全变、下一个请求全价重算
     * （2026-12-19 实测 3 起：turn 224 error → 225 首步 $0.0315、turn 53 error → 55 首步 $0.0199、
     * turn 58 stalled → 59 首步 $0.0250）。
     *
     * 所以结束时把**已发出的那份增量**连同 cursor 一起落 transcript（只落它，本步响应不落）：
     * `commitDelta` 让下一次 takeDelta 只拿失败之后的新变化，重试 / 下一轮都在原前缀之后纯追加。
     */
    const flushUncommittedDelta = async (): Promise<void> => {
        if (pendingDeltaText === undefined) return;
        const content = pendingDeltaText;
        pendingDeltaText = undefined;
        const contextDelta: ModelMessage = { role: 'user', content };
        await options.onStepTranscript?.([contextDelta], { contextDelta });
        await options.commitDelta?.();
    };
    const forwardAbort = (): void => stall.abort();
    if (options.signal.aborted) stall.abort();
    else options.signal.addEventListener('abort', forwardAbort, { once: true });
    /**
     * **本次模型调用**有没有吐出过东西（文本 / 推理 / 工具调用）。
     *
     * 与 `stall` 一起带给 session：停摆重试的安全性只取决于「这次请求有没有产出」——
     * 用整轮级的标记会把「第 1 步已经说过话」当成「第 2 步也不能重试」，于是多步轮次
     * 一停摆就整轮作废。每次 `onLanguageModelCallStart` 清零。
     *
     * **必须声明在 watchdog 之前**：`onStall` 里读它，而 watchdog 在构造时就 `.start()`；
     * 机器负载高时停摆可能在函数走到后面之前就触发 —— 那会撞 TDZ（
     * `Cannot access 'emittedInCall' before initialization`，实测一轮对话直接崩进程）。
     */
    let emittedInCall = false;
    const watchdog = new StallWatchdog({
        ...(options.stallTimeouts ?? stallTimeoutsFromEnv()),
        ...(options.unboundedTools === undefined ? {} : { unboundedTools: options.unboundedTools }),
        onStall: (info) => {
            stallInfo = info;
            emittedAtStall = emittedInCall;
            stall.abort();
        },
    });
    watchdog.start();

    const instructions = instructionsOf({
        ...(options.systemContext === undefined ? {} : { systemContext: options.systemContext }),
        ...(options.systemNote === undefined ? {} : { systemNote: options.systemNote }),
        ...(options.toolsHint === undefined ? {} : { toolsHint: options.toolsHint }),
    });
    /**
     * 除 messages 之外已占掉的量（目前只算 system）。
     *
     * 为什么要算：真发出去的是「system + tools + messages」三段之和（diy1 的预检 `estimateRequest`
     * 就是这么量的），只量历史会让「system 本身就很大」的房间永远报告"没超"。
     *
     * **tools 没算**：`ToolSet` 里挂着 `execute` 函数，`JSON.stringify` 既丢不到描述也容易高估
     * （zod schema 的内部结构会炸出一大坨），而工具定义通常只有 3~10k token，1M 窗口下不足 1%。
     * 要算得先把 ToolSet 投影成纯描述，另立一条 —— 不在这里糊一个数。
     */
    const systemTokens = estimateMessagesTokens([{ role: 'system', content: instructions }]);

    // 当前生效的模型键：prepareStep 每步读一次 `getModelKey`，变了就换模型实例
    let currentModelKey = options.modelKey;
    /**
     * 每次模型请求的四个时刻，落进日志（`~/.diy/log/app/<day>.log` 的 `LLM 请求四时刻` 一行）。
     *
     * 为什么在这里而不在 provider 包里：只有这一层知道**这一轮是谁**（turnId）。
     * 为什么要它：没有这四个数，「首包静默 96s」只能靠仓库外面手搓探针量 —— 修完也没法证明有效。
     */
    /** 最后一次模型请求的四时刻（失败留档要带它；没发出去就没有） */
    let lastTiming: LlmTiming | undefined;
    const timingSink: TimingSink = (timing) => {
        lastTiming = timing;
        agentLog.emit({
            severityNumber: SeverityNumber.INFO,
            body: 'LLM 请求四时刻',
            attributes: {
                turnId,
                botId: options.bot.id,
                // 空 key = 用数据根的缺省模型：日志里要记**解析后的**那个，否则对不上「哪个模型慢」
                modelKey: effectiveModelKeyOf(currentModelKey),
                url: timing.url,
                at: timing.at,
                headersMs: timing.headersMs,
                totalMs: timing.totalMs,
                bytes: timing.bytes,
                outcome: timing.outcome,
                ...(timing.firstChunkMs === undefined ? {} : { firstChunkMs: timing.firstChunkMs }),
                ...(timing.status === undefined ? {} : { status: timing.status }),
                ...(timing.code === undefined ? {} : { code: timing.code }),
                // 输出上限与窗口放同一行：这轮如果是按窗口缩过的（< 模型的 limit.output），
                // 一看这两个数就能对出来 —— 否则「为什么只写了这么点」无从查起
                maxOutputTokens,
                ...(options.windowTokens === undefined ? {} : { windowTokens: options.windowTokens }),
            },
        });
    };
    /**
     * 正文捕获的裁决（一次 run 算一次）：开关三级优先见 `contentCapturePlanOf`。
     *
     * ⚠️ 开关只管**正文**，不管**构成**：字节 / 条数 / 小节数这类元数据不敏感、也不吃额度，
     * 关着正文时它们照旧要有一一判据是「关了同名正文键消失、但 `diy.request.bytes` 还在」。
     */
    // 捕获永远开（u47，本地要能看全文）；外送带不带正文由导出侧按 `contentCapturePlanOf` 剔
    const contentPlan: ContentCapturePlan = capturePlanOf();
    /**
     * 最近一次请求的构成 + 正文（**只记最近一次**）。
     *
     * 为什么是「最近一次」而不是队列：`onRequest` 在 `fetch` 之前异步解析完，而
     * `onLanguageModelCallStart` 同步就建好了 span —— 两者不保证谁先。放在 span 外面，
     * 收尾时把它打上去；重试会覆盖成最新那份，正好是上游最后一次收到的。
     */
    /** 本轮第几次 HTTP 请求（raw 日志的 seq；重试也算一次） */
    let rawSeq = 0;
    const rawSink: RawRequestSink | undefined = options.onRawRequest;
    const withRaw =
        rawSink === undefined
            ? options.decorateFetch
            : withRawCapture(options.decorateFetch, (input) => {
                  rawSeq += 1;
                  rawSink({ at: Date.now(), turnId, seq: rawSeq, ...input });
              });
    // 发前预检包在最外层：阻断时连 raw 日志也不写（那份 body 没发出去）
    const beforeRequest = options.onBeforeRequest;
    const decorateFetch =
        beforeRequest === undefined
            ? withRaw
            : withPreSendCheck(withRaw, (input) => {
                  beforeRequest(input.body);
              });
    let lastContentDigest: RequestDigest | undefined;
    /** 本次调用攒下的正文（`gen_ai.output.messages` 用）；每次调用开始时清空 */
    let callOutputText = '';
    /** 本次调用攒下的推理文本（不写正文，只记字节数） */
    let callOutputBody = '';
    const requestSink: RequestDigestSink = (body) => {
        try {
            // 构成 + 可选正文：**恒定算**（开关只决定正文那一段出不出）
            lastContentDigest = contentDigestOf(
                {
                    ...(body.system === undefined ? {} : { system: body.system }),
                    messages: body.messages,
                    ...(body.tools === undefined ? {} : { tools: body.tools }),
                },
                contentPlan,
            );
        } catch {
            /* 观测是旁路：永不抛 */
        }
    };
    const providerOptions = providerOptionsOf(currentModelKey, options.reasoningEffort);
    /**
     * 工具执行时把 activated span 换成它自己的 `diy.tool.<名>`。
     *
     * 为什么需要（2026-12-19，debug 页签的 span 树）：工具 span 只用 `startChildSpan(..., stepSpan)`
     * 建了对象，**没切 active context** —— 工具 execute 里再开的子 span（例如 `read_image` 内部
     * 的 `diy.vision.request`）就挂到了外层的 turn 上，而不是自己的工具节点下。
     * 在 execute 外面包一层 `contextWithSpan(toolSpan)`，子 span 就自然挂对了父亲。
     * 没找到 span（工具 callId 对不上 / 工具没 execute）→ 原样调用，不改变行为。
     */
    const toolsWithSpanContext = (source: ToolSet): ToolSet => {
        const out: ToolSet = {};
        // 按名字排序后序列化：AI SDK 保序拼进请求前缀，装配顺序变化不能影响缓存命中
        // （TurnEngine.setTools 已规范化；这里再兜一层，防直调 runAgent 的调用方传未排序的集）。
        for (const [name, entry] of Object.entries(source).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
            const def = entry as { execute?: (input: unknown, opts: unknown) => unknown };
            const execute = def.execute;
            if (typeof execute !== 'function') {
                out[name] = entry;
                continue;
            }
            out[name] = {
                ...(entry as Record<string, unknown>),
                execute: (input: unknown, opts: unknown) => {
                    const toolCallId = (opts as { toolCallId?: unknown } | undefined)?.toolCallId;
                    const span = typeof toolCallId === 'string' ? toolSpans.get(toolCallId) : undefined;
                    if (span === undefined) return execute(input, opts);
                    return contextWithSpan(span, () => Promise.resolve(execute(input, opts)));
                },
            } as ToolSet[string];
        }
        return out;
    };
    const resolveModel =
        options.resolveModel ??
        ((key: string) =>
            modelOf(key, {
                providerStrategies: options.providerStrategies,
                sessionId: options.sessionId ?? turnId,
                onTiming: timingSink,
                onRequest: requestSink,
                ...(decorateFetch === undefined ? {} : { decorateFetch }),
            }));
    const injectedStop = options.stopWhen;
    /** 装配方注入的停止条件是否命中 (Sdk 每次判停都评它；命中 ⇒ 本轮是有意收尾) */
    let extraStopHit = false;
    const result = streamText({
        model: options.model ?? resolveModel(currentModelKey),
        abortSignal: stall.signal,
        maxOutputTokens,
        ...(providerOptions === undefined ? {} : { providerOptions }),
        instructions,
        messages: options.messages,
        // 统一硬超时（Work #330 u1）：所有工具套同一把预算（不传 = 不装）。
        // 顺序有意：span 包装在内、硬超时在外 —— 超时也落在工具自己的 span 里。
        tools: withToolHardTimeout(toolsWithSpanContext(options.tools ?? defaultTools), {
            timeoutMs: options.toolHardTimeoutMs ?? 0,
            exempt: options.unboundedTools ?? DEFAULT_UNBOUNDED_TOOLS,
            onTimeout: (info) => {
                agentLog.emit({
                    severityNumber: SeverityNumber.WARN,
                    body: '[工具硬超时] 到点必返回：已中止未返回的工具',
                    attributes: {
                        turnId,
                        botId: options.bot.id,
                        tool: info.tool,
                        ...(info.toolCallId === undefined ? {} : { toolCallId: info.toolCallId }),
                        ms: info.ms,
                    },
                });
            },
        }),
        // 步数上限：到顶就停（`stopWhen` 缺省是 1 步，必须显式覆盖；**不能**写成 `() => false`
        // —— 那样唯一刹车就是用户点停止，见 `RunOptions.maxSteps`）。
        //
        // 第二条 = 装配方注入的额外停止条件（不传就只有 maxSteps）：何时算该收尾由工具方定
        // （如 loop_report 受理成功 / ask 发出提问），引擎不认工具名 / 结果形状 —— 依赖倒置。
        stopWhen: [
            stepCountIs(maxSteps),
            ...(injectedStop === undefined
                ? []
                : [
                      async (context: { steps: readonly unknown[] }): Promise<boolean> => {
                          const hit = await injectedStop({ steps: context.steps as readonly RunStopStep[] });
                          if (hit) extraStopHit = true;
                          return hit;
                      },
                  ]),
        ],
        /**
         * **每一步**取一次变量增量（与谁触发这一轮无关）：有变化就作为一条独立 user 信封
         * 追加在本步请求的末尾。空串不注入（不加字节、不砸前缀缓存）。
         *
         * 重试会再次进 prepareStep（同一步号）：因为还没 commit，取到的是**同一份**增量
         * （幂等），不会把变化吞掉。
         */
        prepareStep: async ({ messages, stepNumber }) => {
            const patch: { model?: LanguageModel; messages?: ModelMessage[] } = {};
            // 换模型：每步读一次当前键（用户刚在界面上切了模型）——
            // 变了就在**本步**换模型实例，而不是等下一轮。
            const nextKey = options.getModelKey?.() ?? options.modelKey;
            if (nextKey !== currentModelKey) {
                currentModelKey = nextKey;
                // 测试注入的 `model` 是固定实例，不跟 modelKey 走
                if (options.model === undefined) patch.model = resolveModel(nextKey);
            }
            /**
             * ① 轮内水位（每一步都看）：把最早的工具输出折掉，免得 200 步的轮次把请求堆过窗口。
             *    第 0 步不折 —— 那时一条工具结果都还没产生，折的只可能是历史（那是压缩的活）。
             */
            //
            // 每一步都留一行诊断（不管有没有折）：**超线但一条都折不动**是一个真实的状态
            // （2026-12-07 fl-01a24bb7：水位量到了 4MB，那条 content 型工具结果折不动，
            // 原样发出去 ⇒ 上游 400。当时日志里一个字都没有，只能靠事后翻 session 摘要猜）。
            const compactSettings = options.getCompactSettings?.();
            const watermarked =
                options.windowTokens === undefined || stepNumber === 0
                    ? null
                    : watermarkOf(messages, {
                          windowTokens: options.windowTokens,
                          fixedTokens: systemTokens,
                          ...(compactSettings === undefined
                              ? {}
                              : {
                                    ceilingRatio: compactSettings.ceilingRatio,
                                    foldToRatio: compactSettings.foldToRatio,
                                    minCollapsibleChars: compactSettings.minCollapsibleChars,
                                    foldHeadChars: compactSettings.foldHeadChars,
                                    foldTailChars: compactSettings.foldTailChars,
                                }),
                          ...(options.toolOutputResumeOf === undefined
                              ? {}
                              : { resumeOf: options.toolOutputResumeOf }),
                          foldedIds: guardFoldedIds,
                      });
            if (watermarked?.result != null) guardFoldedIds = watermarked.result.foldedIds;
            const guarded = watermarked?.result ?? null;
            if (watermarked !== null) logWatermark(watermarked.diagnosis, watermarked.result);
            /*
             * 缓存过期触发（与 token 水位共用同一次 onWatermark）：
             *   idle = 上一次模型请求起始时刻 → 现在；idle ≥ 模型 TTL 且上下文够大 ⇒ 视为自动压缩时机。
             * 注：TTL 表由宿主注入（cacheTtlMsOf）；未知 = 不触发。
             */
            const totalTokens = systemTokens + estimateMessagesTokens(messages);
            const lastEndedAt = lastCallEndedAt ?? options.initialLastRequestEndedAt;
            const cacheTtlMs = options.cacheTtlMsOf?.(currentModelKey);
            const cacheExpired = cacheExpiredTriggerOf({
                ...(cacheTtlMs === undefined ? {} : { cacheTtlMs }),
                ...(lastEndedAt === undefined ? {} : { idleMs: Date.now() - lastEndedAt }),
                totalTokens,
                ...(options.cacheCompactMinTokens === undefined
                    ? {}
                    : { minTokens: options.cacheCompactMinTokens }),
            });
            const triggerKind = guarded !== null ? 'watermark' : cacheExpired ? 'cache-expired' : null;
            /*
             * 轮内首次超线 / 缓存过期：**只通知（打 pending 标记），不在轮内真压**（Work #321，2026-12-31）。
             *
             * 以前轮内真压一次（作为「自动压缩统一」的手段），但本轮后续请求仍用压缩前的旧快照发，
             * 换段登记被后续请求越过 → 下一轮预检判 unexpected → 兜底再删一次历史。
             * 现在：本步仍按折叠视图发（SDK 累积的消息改不了）；真压留到下一轮轮首由
             * `shouldCompact` 统一判定（水位 / 缓存 TTL 走同一条）。
             */
            if (triggerKind !== null && !watermarkCompacted) {
                watermarkCompacted = true;
                await options.onWatermark?.(triggerKind);
            }
            // 折叠视图本步变了（折点前移 / 多折一条）⇒ 前缀又破了一次，登记换段（否则预检判 unexpected）。
            // 签名是结构量（policy.name + cutIndex + sorted(foldedToolCallIds) —— #334）：
            // 追加新消息 / 涨 token 都不算变；只有真的多折了才变。
            if (guarded === null) {
                lastGuardFoldSig = undefined;
            } else {
                const foldSig = guardFoldSigOf(guarded.foldedIds, guardFoldCutIndexOf(messages, guarded.foldedIds));
                const changed = lastGuardFoldSig !== foldSig;
                lastGuardFoldSig = foldSig;
                if (changed) await options.onGuardFold?.();
            }
            const base = guarded === null ? messages : guarded.messages;
            // ② 变量增量（不折它：它是本步的新信息，而且很小）
            const delta = (await options.takeDelta?.()) ?? '';
            pendingDeltaText = delta === '' ? undefined : delta;
            if (delta !== '') patch.messages = [...base, { role: 'user', content: delta }];
            else if (guarded !== null) patch.messages = base;
            return patch;
        },
        /**
         * **这一层不重试**（2026-11-25 用户裁决）：SDK 内部重试把三次失败揉成一个
         * `RetryError`，外面既看不到试了几次、也没法按自己的退避节奏来。要重试就加在外面
         * （能观测的那层）。这里只跑一次。
         */
        maxRetries: 0,
        /**
         * SDK 的缺省 onError 是 `console.error(error)` —— 它用 util.inspect 展开整棵
         * RetryError 树（每层带 responseBody / responseHeaders / 完整 messages 与 tools），
         * 几百行，而且没进日志文件（重启即失）。接过来只记一行：可读话术 + 状态码，
         * 原始错误的类型 / 消息 / 栈交给日志装配落 jsonl。
         */
        /**
         * 每次模型调用（含重试）开始：**重新回到「等首包」并清空「本次调用吐没吐字」**。
         *
         * 为什么必须在每次调用而不仅每轮：`watchdog.start()` 一轮只有一次，之后 `touch()`
         * 永远 arm('stream', idleMs=60s)。多步轮次的第 N 步（任务类房间几乎每步都调工具）
         * 同样要排队 / 冷启，那段静默会被当成「块间静默」判死 —— 2026-11-30 高频「失联」的根因。
         */
        onStepStart: (event: { stepNumber: number }) => {
            // 一步 = 一次「模型想 → 工具做」的循环；瀑布图里的主刻度就是它
            stepSpan = startChildSpan('diy.step', {
                'diy.step.number': event.stepNumber,
                'diy.model.key': effectiveModelKeyOf(currentModelKey),
            });
        },
        onLanguageModelCallStart: (event: { provider?: string; modelId?: string }) => {
            emittedInCall = false;
            lastCallDurationMs = undefined;
            lastCallStartedAt = Date.now();
            lastCallStatus = undefined;
            lastCallFinishReason = undefined;
            watchdog.beginFirst();
            // 新一次调用（含重试）：输出资源清空。重试不该把上一次的半截文本当成这次的输出
            callOutputText = '';
            callOutputBody = '';
            // 一次模型请求（重试各算一次）：ttfb 与总时长是「慢在哪」的第一手证据
            llmSpan = startChildSpan(
                'diy.llm.request',
                {
                    // GenAI 约定：一次模型调用 = `chat` span；模型 / 厂商进标准键（AI 面板的模型筛选、
                    // token 与成本聚合都靠它们，不靠 span 名猜）
                    'gen_ai.operation.name': 'chat',
                    ...(event.modelId === undefined ? {} : { 'gen_ai.request.model': event.modelId }),
                    ...(event.provider === undefined
                        ? {}
                        : { 'gen_ai.provider.name': event.provider, 'gen_ai.system': event.provider }),
                    ...(event.provider === undefined ? {} : { 'diy.llm.provider': event.provider }),
                    ...(event.modelId === undefined ? {} : { 'diy.llm.model': event.modelId }),
                    'diy.model.key': effectiveModelKeyOf(currentModelKey),
                },
                stepSpan,
            );
        },
        onError: ({ error }) => {
            agentLog.emit({
                severityNumber: SeverityNumber.WARN,
                body: 'LLM 请求失败（不重试）',
                attributes: {
                    turnId,
                    modelKey: currentModelKey,
                    botId: options.bot.id,
                    reason: friendlyError(error),
                    ...(statusOf(error) === undefined ? {} : { status: statusOf(error) }),
                    ...exceptionAttributesOf(error),
                },
            });
        },
        ...(options.steering === undefined ? {} : { experimental_steering: options.steering }),
        onToolExecutionStart: ({
            toolCall,
        }: {
            toolCall: { toolCallId: string; toolName: string; input: unknown };
        }) => {
            // 记一笔「这次调用确实跑过 execute」—— `tool-error` 有两种来源（没跑=入参被拒 /
            // 跑了但抛错），只有前者需要补 span；后者已经在 onToolExecutionEnd 里收过尾了。
            executedToolCalls.add(toolCall.toolCallId);
            // 工具可并发（同一 step 里多个 tool-call）：按 toolCallId 各存一条 span
            toolSpans.set(
                toolCall.toolCallId,
                startChildSpan(
                    `diy.tool.${toolCall.toolName}`,
                    {
                        // GenAI 约定：工具执行 = `execute_tool`，名字与 call id 进标准键
                        'gen_ai.operation.name': 'execute_tool',
                        'gen_ai.tool.name': toolCall.toolName,
                        'gen_ai.tool.call.id': toolCall.toolCallId,
                        'diy.tool.name': toolCall.toolName,
                        // 一句话摘要（短、不含正文）：本地落盘 strip 正文后仍能看出「这一步在干嘛」
                        ...(toolBriefOf(toolCall.input) === undefined
                            ? {}
                            : { 'diy.tool.brief': toolBriefOf(toolCall.input) }),
                        // 工具的**入参**：Langfuse 的 TOOL observation 靠它显示「调了什么」
                        // （实测不写 ⇒ 面板里 input 一栏是空的，只剩名字）
                        ...contentAttrsOf('langfuse.observation.input', toolCall.input, contentPlan),
                    },
                    stepSpan,
                ),
            );
            void options.onToolStart?.({
                toolCallId: toolCall.toolCallId,
                toolName: toolCall.toolName,
                input: toolCall.input,
            });
        },
        onToolExecutionEnd: (event: {
            toolCall: { toolCallId: string; toolName: string };
            toolExecutionMs: number;
            toolOutput?: { type?: string; output?: unknown; error?: unknown };
        }) => {
            const span = toolSpans.get(event.toolCall.toolCallId);
            if (span === undefined) return;
            toolSpans.delete(event.toolCall.toolCallId);
            span.setAttribute('diy.tool.ms', Math.round(event.toolExecutionMs));
            // 失败也是一种结局，要在瀑布图上看得见（而不是只有「条更长」）
            const failed = event.toolOutput?.type === 'tool-error';
            // 结果 / 错误原文：同样受正文开关控（工具可能回一本文件的内容，不该无条件外送）
            for (const [key, value] of Object.entries(
                failed
                    ? contentAttrsOf('langfuse.observation.output', event.toolOutput?.error, contentPlan)
                    : contentAttrsOf('langfuse.observation.output', event.toolOutput?.output, contentPlan),
            )) {
                span.setAttribute(key, value);
            }
            endChildSpan(span, failed ? new Error('tool-error') : undefined);
        },
        onLanguageModelCallEnd: (event: {
            finishReason?: string;
            // 复用会话落账的同一个 LanguageModelUsage：带 inputTokenDetails（cacheRead / cacheWrite），
            // 算价必须连缓存桶一起给 costOf —— 只给 inputTokens 会把缓存读按全价算（#303）
            usage?: LanguageModelUsage;
            performance?: { responseTimeMs?: number; timeToFirstOutputMs?: number };
        }) => {
            if (llmSpan === undefined) return;
            const perf = event.performance ?? {};
            if (perf.responseTimeMs !== undefined) llmSpan.setAttribute('diy.llm.ms', Math.round(perf.responseTimeMs));
            if (perf.timeToFirstOutputMs !== undefined) {
                llmSpan.setAttribute('diy.llm.ttfb_ms', Math.round(perf.timeToFirstOutputMs));
            }
            lastCallDurationMs = perf.responseTimeMs === undefined ? undefined : Math.round(perf.responseTimeMs);
            lastCallEndedAt = Date.now();
            lastCallStatus = event.finishReason === 'error' ? 'error' : 'ok';
            lastCallFinishReason = event.finishReason;
            if (event.finishReason !== undefined) {
                llmSpan.setAttribute('diy.llm.finish_reason', event.finishReason);
                llmSpan.setAttribute('gen_ai.response.finish_reasons', [event.finishReason]);
            }
            if (event.usage?.inputTokens !== undefined) {
                llmSpan.setAttribute('diy.llm.input_tokens', event.usage.inputTokens);
                // token 数进标准键：AI 面板的用量/成本列只认 `gen_ai.usage.*`
                llmSpan.setAttribute('gen_ai.usage.input_tokens', event.usage.inputTokens);
            }
            if (event.usage?.outputTokens !== undefined) {
                llmSpan.setAttribute('diy.llm.output_tokens', event.usage.outputTokens);
                llmSpan.setAttribute('gen_ai.usage.output_tokens', event.usage.outputTokens);
            }
            // 这一次调用的**钱**：Langfuse 的花费 = 它自己的 model definition × usage，
            // 而它默认不认识我们的模型（实测 `costDetails` 恒空）。官方支持「由埋点直接给」：
            // `gen_ai.usage.cost`（总额）/ `langfuse.observation.cost_details`（分项）。
            // 自己算的好处：与 diy 界面上的数字**同一份价目、同一套峰谷倍率**，不会两个数。
            if (event.usage?.inputTokens !== undefined && event.usage.outputTokens !== undefined) {
                const rateInfo = modelRatesOf(effectiveModelKeyOf(currentModelKey));
                const rates = rateInfo?.cost;
                // pricing 上下文（provider/model + 时刻）：峰谷倍率跟 DB 请求账同一口径，不会两个数
                const pricing =
                    rateInfo === undefined
                        ? undefined
                        : { providerId: rateInfo.providerId, modelId: rateInfo.modelId, at: new Date() };
                // 与请求账 / usage 看板同口径：缓存读写桶一起传入（inputTokens 含它们，
                // costOf 先扣出来再按缓存价算）。缺省不带 = 上游没报（不补 0）。
                const costUsage = tokenUsageOf(event.usage);
                const cost =
                    rates === undefined ? undefined : options.pricing.costOf(rates, costUsage, pricing);
                if (cost !== undefined) {
                    // 拆成输入 / 输出两份（Langfuse 的 cost_details 是分项结构，写死 output:0
                    // 会让「输出贵」的模型看起来免费）。两次 `costOf` 共用同一个价目与倍率。
                    // 输入分项同样带缓存桶（否则分项之和 ≠ 总额）。
                    const inputCost = options.pricing.costOf(
                        rates!,
                        { ...costUsage, outputTokens: 0 },
                        pricing,
                    );
                    const outputCost = options.pricing.costOf(
                        rates!,
                        { inputTokens: 0, outputTokens: costUsage.outputTokens },
                        pricing,
                    );
                    llmSpan.setAttribute('gen_ai.usage.cost', cost);
                    llmSpan.setAttribute(
                        'langfuse.observation.cost_details',
                        JSON.stringify({ input: inputCost ?? 0, output: outputCost ?? 0, total: cost }),
                    );
                    // 口径标出来：与用量看板（usage.summary / 请求账）同价目同口径，
                    // 含 cache 读写折扣与峰谷倍率；但只是「一次调用」—— 别当整轮花费
                    llmSpan.setAttribute(
                        'diy.cost.basis',
                        '一次调用 · 含 cache 读写折扣 · 与用量看板同口径',
                    );
                }
            }
            // 请求构成（字节 / 计数）：**永远有** —— 开关关着也能对账「token 涨在哪一段」。
            // 正文 `gen_ai.input.messages` 包在 digest 里（开关关着就没这个字段）。
            const digest = lastContentDigest;
            if (digest !== undefined) {
                for (const [key, value] of Object.entries(requestAttributesOf(digest))) {
                    llmSpan.setAttribute(key, value);
                }
            }
            // 输出正文：semconv 的 `gen_ai.output.messages`（开关关着时返回空对象）
            if (callOutputText !== '') {
                for (const [key, value] of Object.entries(
                    outputAttributesOf(callOutputText, event.finishReason, contentPlan),
                )) {
                    llmSpan.setAttribute(key, value);
                }
            }
            // 推理量（不管开关：不写正文，只写字节数 —— 思维链也是真花出去的 token）。
            // ⚠ 字节必须用 UTF-8 真字节：本文件的纪律就是「`.length` 不是字节」（中文差 3 倍）。
            if (callOutputBody !== '') {
                llmSpan.setAttribute('diy.llm.reasoning_chars', callOutputBody.length);
                llmSpan.setAttribute('diy.llm.reasoning_bytes', Buffer.byteLength(callOutputBody, 'utf8'));
            }
            endChildSpan(llmSpan);
            llmSpan = undefined;
            // 一次调用结束了：输出资源归零，重试会重新攒（各算一次，与 ttfb 的口径一致）
            callOutputText = '';
            callOutputBody = '';
        },
        onStepFinish: async (step) => {
            // 最后一步的用量 = 这一轮结束时的上下文占用（压缩水位）。多步之和是计费口径，
            // 见 RunOptions.onContextUsage —— 两者不能混。
            lastStepUsage = step.usage;
            // 本步用量当场回传：会话层每步落盘 + 实时广播。**放在收尾之前** ——
            // 这一轮后面以失败 / 中断结束也照样已经报过，失败轮的花费不再凭空为 0。
            await options.onStepUsage?.({
                step: stepIndex,
                modelKey: currentModelKey,
                usage: tokenUsageOf(step.usage),
                ...(lastCallDurationMs === undefined ? {} : { durationMs: lastCallDurationMs }),
                ...(lastCallStartedAt === undefined ? {} : { startedAt: lastCallStartedAt }),
                ...(lastCallEndedAt === undefined ? {} : { endedAt: lastCallEndedAt }),
                ...(lastCallStatus === undefined ? {} : { status: lastCallStatus }),
                ...(lastCallFinishReason === undefined ? {} : { finishReason: lastCallFinishReason }),
            });
            stepIndex += 1;
            if (stepSpan !== undefined) {
                stepSpan.setAttribute('diy.step.tool_calls', step.toolCalls?.length ?? 0);
                stepSpan.setAttribute('diy.step.text_chars', step.text?.length ?? 0);
                endChildSpan(stepSpan);
                stepSpan = undefined;
            }
            // 兜底：正常流程 llm 的 End 会先到；异常 / abort 时补一刀，别留悬空 span
            if (llmSpan !== undefined) {
                endChildSpan(llmSpan);
                llmSpan = undefined;
                callOutputText = '';
                callOutputBody = '';
            }
            // 这一步成功收尾 ⇒ 快照前移（失败 / 重试不进这里，下一轮会重新算同一份增量）
            await options.commitDelta?.();
            // 本步注入的 vars 增量 user 消息要跟本步产物一起落 transcript（下一轮重建 messages
            // 才看得到；它不在 step.response.messages 里）。取走就清掉，失败/重试重进 prepareStep
            // 会重新写入同一份，本步只会交出去一次。
            const injectedDelta = pendingDeltaText;
            pendingDeltaText = undefined;
            if (options.onStepTranscript === undefined) return;
            // 工具输出已在**投递层**截过（`toModelOutput` → `tool-output.ts`）：这里拿到的
            // `step.response.messages` 就是模型实际收到的版本，不需要再裁开。
            const contextDelta =
                injectedDelta === undefined ? undefined : { role: 'user' as const, content: injectedDelta };
            await options.onStepTranscript(
                [
                    ...(step.experimental_steeringMessages ?? []),
                    ...(contextDelta === undefined ? [] : [contextDelta]),
                    ...step.response.messages,
                ],
                contextDelta === undefined ? undefined : { contextDelta },
            );
        },
    });

    /**
     * 这些 part 是 ai-sdk **自己造**的边界，不代表上游吐了数据 —— 它们不该让看门狗以为「有进展」。
     * 名单来自 `TextStreamPart` 的边界类型；新增类型时若不在这里，宁可当作「有数据」（旧的保守行为）。
     */
    const STRUCTURAL_PARTS: ReadonlySet<string> = new Set([
        'start',
        'start-step',
        'stream-start',
        'text-start',
        'text-end',
        'reasoning-start',
        'reasoning-end',
        'tool-input-start',
        'tool-input-end',
    ]);

    /** 收尾事实：截断 / 工具悬空 / 正常说完，全靠这三个值分辨（见 docs 里的 `##429`） */
    let finishReason = 'unknown';
    let steps = 0;
    /**
     * 最后一步的用量（每一步各自的大小）。`result.usage` 是**各步之和**，不能用它判断
     * 「当前上下文多大」—— 那是计费口径，会随步数线性膨胀。
     */
    let lastStepUsage: LanguageModelUsage | undefined;
    /** 本轮的步序号：`onStepFinish` 拿到的 step 对象不保证带序号，这里自己数（0 起） */
    let stepIndex = 0;
    /** 是否撞到步数上限（只在「还想继续调工具」时改写收尾原因，见循环后那段） */
    let hitStepCap = false;
    /**
     * 调用链埋点（P2）：三个层级的 span，都挂在 turn 的 active context 下。
     *   · stepSpan：`diy.step`，onStepStart 开、onStepFinish 关
     *   · llmSpan：`diy.llm.request`，onLanguageModelCallStart 开、End 关（每次请求一个，含重试）
     *   · toolSpans：`diy.tool.<名>`，按 toolCallId 存（工具可并发，不能只留一个）
     * 未装 tracer provider 时这些是 noop span，一行都不落。
     */
    let stepSpan: Span | undefined;
    let llmSpan: Span | undefined;
    /** 最近一次模型调用（onLanguageModelCallEnd）的事实；onStepFinish 一并交给 usage 落库 */
    let lastCallDurationMs: number | undefined;
    /** 最近一次模型调用的起始时刻（onLanguageModelCallStart 记下；间隔口径用，#272） */
    let lastCallStartedAt: number | undefined;
    /** 最近一次模型调用的**结束**时刻（onLanguageModelCallEnd 记下；缓存 idle 起点用，#321） */
    let lastCallEndedAt: number | undefined;
    let lastCallStatus: 'ok' | 'error' | undefined;
    let lastCallFinishReason: string | undefined;
    const toolSpans = new Map<string, Span>();
    /** 跑过 execute 的 toolCallId（区分「入参被拒、没执行」与「执行了但失败」） */
    const executedToolCalls = new Set<string>();

    try {
        for await (const part of result.stream) {
            // 有数据 = 上游还活着；工具调用之后的等待算「工具在执行」而不是「上游在挂」
            // （`ask` 等用户多久都行 —— 它在豁免名单里；其余工具受 `toolMs` 兑底，见 ##560）
            //
            // ⚠ **结构性 part 不算「有数据」**（2026-11-30 实测踩到）：ai-sdk 在拿到响应头之前就会
            // 先吐 `start` / `start-step` / `*-start` 这类**自己造**的边界 part。以前一律 touch()，
            // 于是「首包还没来」被记成了「块之间静默」—— `phase` 从 `first` 翻成 `stream`，
            // 首包停摆重试（只认 `first`）永远不触发，只能按流中停摆判死。
            // 判据：带载荷的（delta / tool-call / 工具结果 / 收尾）才算上游真的动了。
            if (part.type === 'tool-call') {
                watchdog.toolStart(part.toolName);
                emittedInCall = true;
            } else if (part.type === 'tool-result' || part.type === 'tool-error') {
                // 工具收口：**还不能算「上游有进展」** —— 同一步并发好几个工具时，先回来的那个
                // 一旦把计时切回块间线（60s），还在跑的那个就会被误判成上游停摆（2026-12-13 #93）。
                // 由 watchdog 按「还剩谁在跑」决定回 tool 段还是块间段。
                watchdog.toolEnd((part as { toolName?: string }).toolName);
                emittedInCall = true;
            } else if (!STRUCTURAL_PARTS.has(part.type)) {
                watchdog.touch();
                // 收尾 / 步边界也算「这次调用有过动静」：宁可**不**重试，也不重复输出
                emittedInCall = true;
            }
            switch (part.type) {
                case 'finish-step':
                    steps += 1;
                    if (steps >= maxSteps) hitStepCap = true;
                    break;
                case 'finish':
                    // 这是**唯一**能看出「被输出上限砍断」的地方：SDK 在 length 时只是结束循环，
                    // 不发 error part。以前这里落进 default，于是截断在数据里长得和成功一样。
                    finishReason = part.finishReason ?? 'unknown';
                    break;
                case 'abort':
                    finishReason = 'aborted';
                    break;
                case 'text-delta':
                    // 正文只攒到上限为止：再长也不进 span（单条 record 超 5 KB 会提醒/计费）
                    if (contentPlan.enabled && callOutputText.length < contentPlan.maxChars) {
                        callOutputText += part.text;
                    }
                    // 不占新号：同一个条目的每一次追加都是它的同一个版本（见函数头的 `seq`）
                    yield { seq, type: 'text.delta', messageId, delta: part.text };
                    break;
                case 'reasoning-delta':
                    callOutputBody += part.text;
                    yield { seq, type: 'reasoning.delta', messageId, delta: part.text };
                    break;
                case 'tool-call':
                    yield {
                        seq: ++seq,
                        type: 'tool.started',
                        turnId,
                        toolCallId: part.toolCallId,
                        name: part.toolName,
                        args: part.input,
                    };
                    break;
                case 'tool-result': {
                    // 工具产出的附件 ref（如 read_image 看过的图）：单独提取、原样放进事件，
                    // 让 UI 能画出来。它只是几百字节的 ref，没有字节 —— 字节仍已从 result 里剥掉。
                    const output = part.output as { attachments?: unknown } | undefined;
                    const raw = output?.attachments;
                    const refs = Array.isArray(raw)
                        ? (raw as import('@diy-agent/attachment/types').AttachmentRef[])
                        : undefined;
                    yield {
                        seq: ++seq,
                        type: 'tool.completed',
                        turnId,
                        toolCallId: part.toolCallId,
                        name: part.toolName,
                        // 图已经交给模型看过了，事件里只留一行说明（这个事件会进 db）
                        result: scrubMedia(part.output),
                        ...(refs === undefined || refs.length === 0 ? {} : { attachments: refs }),
                    };
                    break;
                }
                case 'tool-error': {
                    const failedId = (part as { toolCallId?: string }).toolCallId;
                    const failedName = (part as { toolName?: string }).toolName ?? 'tool';
                    const rawError = (part as { error?: unknown }).error;
                    // shell 的失败带着**完整原文**（`ShellFailure.toolResultText`）：SDK 给模型的那份是
                    // 截断版（`toString()`），ops / UI 存的应该是完整原文（与成功同一条 result 通道）。
                    const fullText = (rawError as { toolResultText?: unknown } | null | undefined)?.toolResultText;
                    const failedText = typeof fullText === 'string' ? fullText : String(rawError ?? 'tool error');
                    /*
                     * 入参没过校验的调用**根本不会触发 `onToolExecutionStart`**（`execute` 没跑），
                     * 所以瀑布图 / 执行日志里一条痕迹都没有 —— 而它确实是一次失败（2026-12-13 用户：
                     * 「需要错误记录到 trace log 里，不然没法感知问题、统计错误」）。
                     * 这里补一条：父连同 step，名字仍用 `diy.tool.<名>`（面板靠名字归类），
                     * 带 `diy.tool.rejected` 区分「未执行」与「执行了但失败」。
                     */
                    // ⚠ 判据必须是 `executedToolCalls`（不是 `toolSpans`）：跑失败的工具在
                    // onToolExecutionEnd 里已经把 span 从 map 里摘掉了，用 map 判会把它们**重复**
                    // 记一条 rejected（错误数反而多算一倍）。
                    if (failedId === undefined || !executedToolCalls.has(failedId)) {
                        const rejected = startChildSpan(
                            `diy.tool.${failedName}`,
                            {
                                'gen_ai.operation.name': 'execute_tool',
                                'gen_ai.tool.name': failedName,
                                ...(failedId === undefined ? {} : { 'gen_ai.tool.call.id': failedId }),
                                'diy.tool.name': failedName,
                                'diy.tool.rejected': true,
                                ...contentAttrsOf('langfuse.observation.output', failedText, contentPlan),
                            },
                            stepSpan,
                        );
                        endChildSpan(rejected, new Error('tool-input-rejected'));
                    }
                    yield {
                        seq: ++seq,
                        type: 'tool.completed',
                        turnId,
                        toolCallId: failedId ?? '',
                        name: failedName,
                        error: failedText,
                    };
                    break;
                }
                case 'error': {
                    const failure = (part as { error?: unknown }).error;
                    captureFailedTurn(
                        {
                            turnId,
                            modelKey: effectiveModelKeyOf(currentModelKey),
                            facts: errorFactsOf(failure),
                            ...(lastTiming === undefined ? {} : { timing: lastTiming }),
                        },
                        options.onFailureCase,
                    );
                    yield {
                        seq: ++seq,
                        type: 'run.failed',
                        turnId,
                        steps,
                        message: friendlyError(failure),
                        // 超窗是**可自愈**的事实，交给 session 去压缩重试（话术骗不了它）
                        ...(isContextOverflow(failure) ? { overflow: true as const } : {}),
                        // 请求没送达（EPIPE 一类）：模型一个字没生成 ⇒ 可以安全重发
                        ...(isTransportFailure(failure) ? { transport: true as const } : {}),
                        // 发前预检阻断（u10）：请求根本没发出去 ⇒ 换段重建后可重发
                        ...(isPrefixBreakBlocked(failure) ? { prefixBreak: true as const } : {}),
                        // 机器可读的失败事实（界面据此渲错误卡：code / 归因 / 可重试 / 原始错误）
                        facts: errorFactsOf(failure),
                    };
                    return;
                }
                default:
                    break;
            }
        }
    } catch (error) {
        watchdog.stop();
        options.signal.removeEventListener('abort', forwardAbort);
        // 看门狗掐的和用户按停的都会走到这里：**只有看门狗那条**要说成“停摆”（用户按停不能冤枉上游，
        // 反之停摆也不该被当成人取消 —— 那样用户会以为是自己点错了）
        if (stallInfo !== undefined && !options.signal.aborted) {
            // `stall` 把「卡在哪个时段 / 等了多久」带给上层：收尾判据靠它把这一轮落成
            // `stalled` 而不是一般 `error`（杀它的这一层不说是哪个，上层就只剩猜测）
            captureFailedTurn(
                {
                    turnId,
                    modelKey: effectiveModelKeyOf(currentModelKey),
                    facts: stallFactsOf(stallInfo),
                    ...(lastTiming === undefined ? {} : { timing: lastTiming }),
                },
                options.onFailureCase,
            );
            yield {
                seq: ++seq,
                type: 'run.failed',
                turnId,
                steps,
                message: stallMessage(stallInfo),
                stall: { ...stallInfo, emittedInCall: emittedAtStall ?? false },
                facts: stallFactsOf(stallInfo),
            };
            return;
        }
        captureFailedTurn(
            {
                turnId,
                modelKey: effectiveModelKeyOf(currentModelKey),
                facts: errorFactsOf(error),
                ...(lastTiming === undefined ? {} : { timing: lastTiming }),
            },
            options.onFailureCase,
        );
        yield {
            seq: ++seq,
            type: 'run.failed',
            turnId,
            steps,
            message: friendlyError(error),
            ...(isContextOverflow(error) ? { overflow: true as const } : {}),
            ...(isTransportFailure(error) ? { transport: true as const } : {}),
            ...(isPrefixBreakBlocked(error) ? { prefixBreak: true as const } : {}),
            facts: errorFactsOf(error),
        };
        return;
    } finally {
        watchdog.stop();
        options.signal.removeEventListener('abort', forwardAbort);
        await flushUncommittedDelta();
    }

    // 流在正常路径上结束（被 abort 时 ai-sdk 可能给一个 `abort` part 而不是抛）：
    // 停摆仍要算失败 —— 不能因为“循环退出了”就把它当正常收尾
    if (stallInfo !== undefined && !options.signal.aborted) {
        captureFailedTurn(
            {
                turnId,
                modelKey: effectiveModelKeyOf(currentModelKey),
                facts: stallFactsOf(stallInfo),
                ...(lastTiming === undefined ? {} : { timing: lastTiming }),
            },
            options.onFailureCase,
        );
        yield {
            seq: ++seq,
            type: 'run.failed',
            turnId,
            steps,
            message: stallMessage(stallInfo),
            stall: { ...stallInfo, emittedInCall: emittedAtStall ?? false },
            facts: stallFactsOf(stallInfo),
        };
        await flushUncommittedDelta();
        return;
    }

    try {
        const usage = await result.totalUsage;
        options.onUsage?.(tokenUsageOf(usage));
    } catch {
        // 用量拿不到不影响这一轮
    }
    // 上下文水位单独报：只认最后一步，不认多步求和（见 RunOptions.onContextUsage 的注释）
    if (lastStepUsage !== undefined) {
        options.onContextUsage?.({
            inputTokens: lastStepUsage.inputTokens ?? 0,
            outputTokens: lastStepUsage.outputTokens ?? 0,
        });
    }

    // 装配方注入的停止条件命中了（不是步数上限）⇒ 有意收尾（工具方要的轮次边界，如 loop_report）：
    // 上游按「工具调用」给的 finish=tool-calls 只是表面原因；不改写会被 end-reason 报成
    // tool-mismatch（一条假错误 notice）。优先于下面的 max-steps。
    if (extraStopHit && finishReason === 'tool-calls') finishReason = 'stop';

    // 撞到步数上限：只有「上游还想继续调工具」（finish=tool-calls）才算"是被上限掐停的"。
    // 第 200 步刚好自然说完（finish=stop）不改写 —— 那不是掐停，别把正常收尾降级成未完成。
    if (hitStepCap && finishReason === 'tool-calls') finishReason = 'max-steps';

    await flushUncommittedDelta();
    yield { seq: ++seq, type: 'run.finished', turnId, finishReason, steps, maxOutputTokens, maxSteps };
    yield { seq: ++seq, type: 'message.completed', messageId };
    yield { seq: ++seq, type: 'run.completed', turnId };
}

/**
 * AI SDK 的 `LanguageModelUsage` → 本包的用量口径（**只带真有的桶**）。
 *
 * 为什么缓存两桶要单独取：`inputTokens` 是**总输入**（含缓存命中与缓存写入），而命中价
 * 与写入价跟普通输入不是一个量级（DeepSeek 命中约 1/10）—— 只拿总输入算不出钱。
 *
 * 缺省就不带（不是补 0）：上游不报缓存（openai-compatible 系常见）时补 0 会让计价侧
 * 把「零命中」当事实、按全价收，那是静默高估；缺字段才能让下游知道「这一桶不可测」。
 */
function tokenUsageOf(usage: LanguageModelUsage): {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
} {
    const read = usage.inputTokenDetails?.cacheReadTokens;
    const write = usage.inputTokenDetails?.cacheWriteTokens;
    return {
        inputTokens: usage.inputTokens ?? 0,
        outputTokens: usage.outputTokens ?? 0,
        ...(read === undefined || read === null ? {} : { cacheReadTokens: read }),
        ...(write === undefined || write === null ? {} : { cacheWriteTokens: write }),
    };
}

/**
 * HTTP 状态码：`APICallError` 自己带；`RetryError` 包在外面（`lastError`）。
 * 不重试之后其实只剩前一种，但 SDK 换版本时这层不该脆。
 */
/**
 * 停摆的事实：它不是「上游给了一个错误」，而是**我们的看门狗判的超时**。
 * 所以 `origin` 记 `network`（是链路上没数据），`retryable` 记 true（首包/流中停摆都值得重发一次）。
 */
/**
 * 出事那一轮留成一份 case（`<home>/cases/<code>/<turnId>.json`）。
 *
 * 只在这里调（失败路径），**成功的轮次一个字节都不写**；写入失败也不影响这一轮
 * （`captureCase` 永不抛）。为什么要它：线上撞到的长尾/断流事后拿不回响应字节 ——
 * 产品以前只有日志一行四时刻和错误卡一句话。
 */
function captureFailedTurn(
    input: {
        turnId: string;
        modelKey: string;
        facts: ErrorFacts;
        timing?: LlmTiming;
        producedChars?: number;
    },
    onFailureCase: RunOptions['onFailureCase'],
): void {
    if (onFailureCase === undefined) return;
    onFailureCase({
        at: Date.now(),
        turnId: input.turnId,
        modelKey: input.modelKey,
        facts: input.facts,
        ...(input.timing === undefined ? {} : { timing: input.timing }),
        ...(input.producedChars === undefined ? {} : { producedChars: input.producedChars }),
    });
}

/**
 * 轮内水位的一行诊断（只在**真的到线**时写，平常一步都不记）。
 *
 * 三种结局必须分得清（`stuck` / `partial` 都是真正的危险状态，不是「一切正常」）：
 *   · 折够了 ⇒ INFO「折了几条」，证明门真的关上了；
 *   · 折不动 ⇒ WARN「超线了但一条都折不动」，带 `foldableChars` —— 0 就意味着
 *     这一轮涨的东西不在工具输出里（模型自己写的长文 / 参数里的长 content）；
 *   · 折了但还是超线（长文本不够多 / 大头在别处）⇒ WARN `partial`：请求照样会超，
 *     但至少日志里说得出「我们试过、只减了这么多」。
 */
function logWatermark(diagnosis: WatermarkDiagnosis, result: WatermarkResult | null): void {
    const trigger = diagnosis.trigger;
    if (trigger === undefined || diagnosis.before < trigger) return;
    const stillOver = result !== null && result.after >= trigger;
    const outcome = result === null ? 'stuck' : stillOver ? 'partial' : 'collapsed';
    const attributes = {
        before: diagnosis.before,
        trigger,
        ...(diagnosis.target === undefined ? {} : { target: diagnosis.target }),
        foldableChars: diagnosis.foldableChars,
        ...(result === null ? {} : { collapsed: result.collapsed, after: result.after }),
        outcome,
    };
    agentLog.emit({
        severityNumber: outcome === 'collapsed' ? SeverityNumber.INFO : SeverityNumber.WARN,
        body:
            outcome === 'stuck'
                ? '轮内水位：超线但一条都折不动'
                : outcome === 'partial'
                  ? '轮内水位：折了仍超线'
                  : '轮内水位：已折叠早期工具输出',
        attributes,
    });
}

function stallFactsOf(info: StallInfo): ErrorFacts {
    return {
        code: `timeout/${info.phase === 'first' ? 'first-byte' : info.phase}`,
        origin: 'network',
        retryable: true,
        raw: { message: stallMessage(info) },
    };
}

function statusOf(error: unknown): number | undefined {
    const seen = new Set<unknown>();
    let cur: unknown = error;
    while (cur !== null && typeof cur === 'object' && !seen.has(cur)) {
        seen.add(cur);
        const status = (cur as { statusCode?: unknown }).statusCode;
        if (typeof status === 'number') return status;
        cur = (cur as { lastError?: unknown }).lastError ?? (cur as { cause?: unknown }).cause;
    }
    return undefined;
}

/**
 * OTel 的异常约定（`exception.*`）：`@diy-agent/log` 的导出器认这几个 key，
 * 会还原成 jsonl 里的 `err` 字段（带栈）；不按约定的自定义 key 会被当成普通 data。
 */
function exceptionAttributesOf(error: unknown): Record<string, unknown> {
    if (!(error instanceof Error)) return { 'exception.message': String(error) };
    return {
        'exception.type': error.name,
        'exception.message': error.message,
        ...(error.stack === undefined ? {} : { 'exception.stacktrace': error.stack }),
    };
}
