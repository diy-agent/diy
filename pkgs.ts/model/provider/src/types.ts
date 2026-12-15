// types.ts — @diy-agent/llm-provider 的公开形状（纯类型，零运行时依赖）。
//
// 边界：本包只认识「怎么把一段对话发出去、把流收回来」。
// 它不认识：谁在说话（人设 / 系统提示）、要不要重试、工具怎么执行、配置从哪个文件来。
// 那些都属于调用方 —— 配置一律由外部传进来，本包不读任何应用数据根。

/** 单价（$ / 1M tokens）。缺字段 = 该桶未定价（不是 0） */
export interface ModelCost {
    readonly input: number;
    readonly output: number;
    readonly cacheRead?: number;
    readonly cacheWrite?: number;
}

/** 目录里的一条模型元数据（形状照 diy-app 的 LocalModel 的**元数据部分**，数据各管各的） */
export interface ModelInfo {
    /** 上游模型 id（原样进请求体 `model` 字段） */
    readonly id: string;
    /** 给人看的名字 */
    readonly name: string;
    /** 上下文窗口（tokens）；缺省 = 未知（不是 0） */
    readonly contextWindow?: number;
    /** 价目；缺省 = 无价目（不算钱） */
    readonly cost?: ModelCost;
}

/**
 * 建立 provider 需要的**全部**输入（没有任何一项来自本包自己读的文件 / 环境变量）：
 * 调用方（宿主 / 应用 profile）负责给出 baseURL、密钥与缺省模型。
 */
export interface ProviderConfig {
    /** 上游基址，如 `https://api.deepseek.com/v1`（不带 `/chat/completions`） */
    readonly baseURL: string;
    /** 密钥（原样作 `Authorization: Bearer …`；本地免密钥服务给个占位串即可） */
    readonly apiKey: string;
    /** 缺省模型 id（`chat(messages, { model })` 可逐次覆盖） */
    readonly model: string;
    /** provider 名（只用于 ai-sdk 内部的错误 / 遥测标记，缺省 `diy-llm-provider`） */
    readonly name?: string;
    /** 额外请求头（原样转发） */
    readonly headers?: Readonly<Record<string, string>>;
    /** 注入的 fetch（测试用假 HTTP；缺省 = 全局 fetch） */
    readonly fetch?: typeof globalThis.fetch;
    /**
     * 流量端口（##534）：每次真发之后记一条。**结构类型**，不 import 具体实现 ——
     * 本包是纯库，不该知道 `@diy-agent/traffic` 的窗口语义，更不该依赖宿主的数据根。
     *
     * 不传 = 不记（测试 / 无观测场景）。传了就必须**永不抛**（实现自己兜住），
     * 因为它在 HTTP 热路径上。
     */
    readonly traffic?: TrafficPort;
}

/** 一条流量记录（本包只要求 `kind`；其余字段原样交给下游） */
export interface TrafficPort {
    push(entry: { kind: string; at: number; [key: string]: unknown }): void;
}

/**
 * token 用量（比 `SessionDelta` 的 `usage` 多两个缓存桶）。
 *
 * 为什么在 `usage` 增量之外单独定义：会话内核的 `usage` 增量只有 in / out
 * （它不该知道某家上游的缓存口径）；缓存读写是 provider 这一层才看得见的事实，
 * 故以**附加字段**的形式跟着同一条增量出去（结构上仍是合法的 `SessionDelta`）。
 */
export interface UsageDetail {
    /** 总输入（= 非缓存 + 缓存读 + 缓存写） */
    readonly inputTokens: number;
    /** 总输出（文本 + 思考） */
    readonly outputTokens: number;
    /** 缓存读（命中）；缺省 = 上游没报（不可测 ≠ 0） */
    readonly cacheReadTokens?: number;
    /** 缓存写；缺省 = 上游没报（chat 面通常拿不到） */
    readonly cacheWriteTokens?: number;
}

// ── 会话端口契约（2026-12-14 从 `@diy-agent/session` 搬来）──────────────────
//
// 为什么搬：`@diy-agent/session` 内核已无消费者（diy2 走 entity-runtime 自己的会话；
// 依赖它的 bot / store-jsonl / store-contract 一并删了），但**本包是实现方** —— 它把上游
// 流翻译成 `SessionDelta`、产出一个 `LlmPort`。端口形状跟着实现走，比留一个没人用的
// 内核包只为放类型更诚实。

export type MessageRole = 'system' | 'user' | 'assistant' | 'tool';

export type MessageType = 'human' | 'agent-conclusion' | 'agent-notice' | 'agent-trace' | 'tool-call' | 'tool-result';

/** tool-call 消息的私有载荷（落在 `message.data.tool`） */
export interface ChatToolCall {
    readonly name: string;
    /** 参数（宿主原样给的 JSON 值） */
    readonly args: unknown;
    readonly id: string;
}

/** 会话里的一条消息（不可变） */
export interface ChatMessage {
    /** 会话内全局单调递增序号（1 起，跨压缩/跨桶连续） */
    readonly seq?: number;
    readonly role: MessageRole;
    /** 语义分类（判别键）；`system` 消息没有分类 */
    readonly type?: MessageType;
    /** 正文（tool-call 消息没有正文） */
    readonly text?: string;
    /** 提到了谁（上层用；provider 原样保存，不解释） */
    readonly mentions?: readonly string[];
    /** 写入时刻（毫秒） */
    readonly at?: number;
    /** **结构化能力槽位**：分支私有载荷都放这里（如 `tool-call` ⇒ `{ tool }`） */
    readonly data?: unknown;
}

/**
 * LlmPort 的流式增量（判别联合，判别键 `type`）。
 *
 * `usage` 的缓存两桶：`inputTokens` 已含它，**不要重复累计**。
 */
export type SessionDelta =
    | { readonly type: 'text'; readonly text: string }
    | { readonly type: 'tool-call'; readonly id: string; readonly name: string; readonly input?: string }
    | { readonly type: 'tool-result'; readonly id: string; readonly content: string }
    | {
          readonly type: 'usage';
          readonly inputTokens: number;
          readonly outputTokens: number;
          /** 缓存读（命中）；缺省 = 上游没报。`inputTokens` 已含它，本包不重复累计 */
          readonly cacheReadTokens?: number;
          /** 缓存写；缺省 = 上游没报 */
          readonly cacheWriteTokens?: number;
      }
    | { readonly type: 'done'; readonly stopReason?: string };

/** 一次 LLM 调用的选项（本包不解释具体含义，原样交给适配器） */
export interface ChatOptions {
    readonly model?: string;
    readonly signal?: AbortSignal;
    /** 本轮 user 消息的前缀（跨轮上下文变化的补丁） */
    readonly userPrefix?: string;
    /** 工具集（原样交给适配器）；适配器把它交给 ai-sdk 的 `streamText` */
    readonly tools?: unknown;
    /** 工具循环的步数上限 */
    readonly maxSteps?: number;
    /** 输出上限（不传时上游用默认，可能小到把工具调用截断） */
    readonly maxOutputTokens?: number;
    /** 原样转给 ai-sdk 的 `providerOptions`（如 `{ openaiCompatible: { reasoningEffort } }`） */
    readonly providerOptions?: Record<string, unknown>;
    /** 会话标识：provider 用它填上游路由 / 缓存 header */
    readonly sessionId?: string;
}

/** LLM 端口：本包**唯一**的外部能力契约（实现方就是本包） */
export interface LlmPort {
    chat(messages: readonly ChatMessage[], options?: ChatOptions): AsyncIterable<SessionDelta>;
}
