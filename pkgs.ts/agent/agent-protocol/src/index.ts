// index.ts —— @diy-agent/agent-protocol：agent 轻量化组件的 wire 契约。
//
// 三方（agent-runtime 服务端 / agent-client 传输 / agent-ui 前端）只依赖这一份类型：
// 换传输（HTTP + NDJSON/SSE ↔ diy-rpc）不换事件形状；别的 app 自己写 runtime / client
// 也照这套对接。这里**不认识** diy 的域概念（task / unit / batch / artifact / job / compact）——
// 那些挂在 `AgentItem.data` 扩展命名空间里，protocol 不校验。
//
// 参考：AG-UI（`@ag-ui/core`）/ CopilotKit 的 wire 事件；命名故意用 `Agent*` 前缀，
// 与 diy 的 `@diy-agent/protocol`（实体对话：Item / StreamEvent / Command）分开。

export const AGENT_PROTOCOL_VERSION = 1;

// ── 基本 ────────────────────────────────────────────────────────

export type AgentRole = 'human' | 'bot' | 'system' | 'tool';

export interface AgentAuthor {
    id: string;
    name: string;
    color?: string;
    role: AgentRole;
}

export interface AgentUsage {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
}

/** 一次模型步（step）的明细：执行视图 / 每步花销用 */
export interface AgentStepInfo {
    /** 本轮内的步序号（0 起，与 ai-sdk 的 stepNumber 同口径） */
    step: number;
    /** 这一步实际用的模型键（空串 = 跟随数据根缺省） */
    modelKey?: string;
    /** 调用状态（缺省视为 ok）；error = 请求失败 / 出错 */
    status?: 'ok' | 'error';
    /** 模型收尾原因（stop / tool-calls / length …） */
    finishReason?: string;
    /** 一步的总耗时（毫秒） */
    durationMs?: number;
    usage?: AgentUsage;
    /** 这一步的花费（USD）；缺失 = 模型无价目 / 没报用量（不写 0） */
    cost?: number;
}

export interface AgentAttachmentRef {
    id: string;
    name?: string;
    mime?: string;
    size?: number;
    /** 可直接展示的 URL（本地预览 / 远端） */
    url?: string;
    /** 原名（宿主 ref 用 displayName 时同名保留；缺省看 name） */
    displayName?: string;
    /** 字节数（宿主 ref 用 bytes 时同名保留；缺省看 size） */
    bytes?: number;
    /** 语义类别（image = 可预览图片；缺省按 mime 判） */
    kind?: string;
}

// ── 向用户提问（human-in-the-loop）───────────────────────────────

export interface AgentAskOption {
    value: string;
    label: string;
    description?: string;
}

export interface AgentAskField {
    name: string;
    label: string;
    type: 'text' | 'textarea' | 'number';
    placeholder?: string;
    required?: boolean;
}

export interface AgentAskQuestion {
    id: string;
    question: string;
    kind: 'choice' | 'form' | 'text';
    options?: readonly AgentAskOption[];
    fields?: readonly AgentAskField[];
    multiple?: boolean;
    required?: boolean;
}

export interface AgentAskRequest {
    id: string;
    questions: readonly AgentAskQuestion[];
}

/** 回答：键 = question.id；值是选项 value（多选 = 数组）/ 表单字段 map / 文本 */
export type AgentAskAnswer = Record<
    string,
    string | number | readonly string[] | Record<string, string | number> | undefined
>;

// ── 模型 / 推理强度（可选：宿主注入目录，运行时按线程保存当前值）────

/** 一个可选模型（扁平形状：ModelPicker 按 provider/account 分组展示） */
export interface AgentModelOption {
    /** 完整模型键 `account@provider/model` */
    modelKey: string;
    provider: string;
    /** provider 展示名（缺省用 provider id） */
    providerName?: string;
    account?: string;
    /** 账号是否已配 key（false 时界面标「未填 key」） */
    accountConfigured?: boolean;
    model: string;
    /** 展示名（缺省用 model） */
    label?: string;
    contextWindow?: number;
    /** 推理强度候选（models.dev reasoning_options；没有 = []） */
    efforts?: readonly string[];
    defaultEffort?: string;
}

/** 当前线程的模型配置 + 可选目录 */
export interface AgentModelState {
    /** 当前模型键（空串 = 跟随宿主/数据根默认模型） */
    modelKey?: string;
    /** 宿主/数据根默认模型键（没有 = 未知）；modelKey 为空时显示与 effort 档位用它 */
    defaultModelKey?: string;
    /** 推理强度（缺省/空 = 不传 reasoningEffort，交给模型/服务商） */
    reasoningEffort?: string;
    /** 宿主提供的可选模型目录（没有 = 不可切换） */
    options?: readonly AgentModelOption[];
}

// ── 技能（可选：宿主注入技能目录；skill 工具 / `/skill:<名>` 用）────

export interface AgentSkillInfo {
    name: string;
    desc: string;
    source?: string;
    path?: string;
    userInvocable?: boolean;
}

/** 用户消息里的技能引用（`/skill:<名>`；带正文供聊天里展开） */
export interface AgentSkillRef extends AgentSkillInfo {
    content?: string;
}

export interface AgentSkillContent extends AgentSkillInfo {
    content: string;
}

// ── 结构化上下文（vars / mounts；YAML 信封的 UI 视图）────────────

export interface AgentContextState {
    /** 变量树（vars 节；宿主按 provider 现算） */
    vars?: Record<string, unknown>;
    /** 挂载层（mounts 节；可挂载资源） */
    mounts?: Record<string, unknown>;
}

// ── 命令（客户端 → 服务端）──────────────────────────────────────

export type AgentCommand =
    | { type: 'user.message'; text: string; attachments?: readonly AgentAttachmentRef[] }
    | { type: 'run.cancel'; runId?: string }
    | { type: 'ask.answer'; askId: string; answer: AgentAskAnswer }
    | { type: 'state.patch'; patch: Record<string, unknown> }
    | { type: 'compact'; keepTurns?: number; strategy?: 'recall' | 'summary' | 'reset' }
    | { type: 'model.set'; modelKey?: string; reasoningEffort?: string }
    | { type: 'skill.load'; name: string };

/** POST `{basePath}/command` 的请求体 */
export interface AgentCommandRequest {
    threadId: string;
    agentId?: string;
    command: AgentCommand;
}

// ── 时间线条目（通用子集；域字段放 data）────────────────────────

export type AgentItemType = 'chat' | 'notice' | 'tool' | 'ask' | 'error' | 'reasoning' | 'a2ui' | 'step' | 'compact' | (string & {});

export type AgentItemStatus = 'pending' | 'streaming' | 'done' | 'failed';

export interface AgentItem {
    id: string;
    seq?: number;
    at: number;
    type: AgentItemType;
    author?: AgentAuthor;
    status?: AgentItemStatus;
    text?: string;
    /** 域扩展载荷（diy 的 units / artifacts / job / compact… 全在这里，protocol 不校验） */
    data?: Record<string, unknown>;
}

// ── 事件（服务端 → 客户端流）────────────────────────────────────

export type AgentRunEndReason = 'done' | 'cancelled' | 'max-steps' | 'failed' | 'stalled' | (string & {});

/** 进展档位（与 diy 的 ProgressStage 同词表：UI 靠它定样式，阈值只由服务端算） */
export type AgentProgressStage = 'quiet' | 'slow' | 'stalled';

/** 一次轮内实时的用量（`turn.usage` 事件：轮次没跑完就能看见花费在涨） */
export interface AgentTurnUsage {
    /** 这一步的用量（单步） */
    usage: AgentUsage;
    /** 这一步的花费（USD）；缺失 = 模型无价目 / 没报用量（不写 0） */
    cost?: number;
    /** 到此刻为止本轮累计的用量 / 花费 */
    running?: { usage: AgentUsage; cost?: number; requests?: number };
    /** 步序号（从 1 开始） */
    step?: number;
    modelKey?: string;
}

export type AgentEvent =
    | { type: 'run.started'; runId: string; at: number }
    | { type: 'text.delta'; runId: string; delta: string }
    | { type: 'reasoning.delta'; runId: string; delta: string }
    | { type: 'tool.call'; runId: string; callId: string; name: string; input: unknown }
    | { type: 'tool.result'; runId: string; callId: string; output: unknown; isError?: boolean }
    | { type: 'ask'; runId: string; ask: AgentAskRequest }
    | { type: 'state'; state: Record<string, unknown> }
    | { type: 'notice'; kind: string; text: string }
    | { type: 'context.usage'; runId: string; tokens?: number; windowTokens?: number }
    /** 轮内进展事实（节流只在事实变了时发；UI 自走 idleMs，见 chat-core progress.ts） */
    | {
          type: 'progress';
          runId?: string;
          /** 哪个 bot 在跑（多成员房间用；单 bot 可省） */
          botId?: string;
          /** 在等谁：model-first / model-stream / after-tool / tool:<name> / ask / compact */
          awaiting: string;
          /** 第几步（从 1 开始） */
          step?: number;
          toolStartedAt?: number;
          idleMs: number;
          alive: boolean;
          stage?: AgentProgressStage;
      }
    /** 轮内实时用量（每步完成后推一条，含累计） */
    | { type: 'turn.usage'; runId: string; botId?: string; step?: number; modelKey?: string; usage: AgentUsage; cost?: number; running?: { usage: AgentUsage; cost?: number; requests?: number } }
    | { type: 'model.changed'; model: AgentModelState }
    | { type: 'skill.loaded'; name: string; skill?: AgentSkillContent; error?: string }
    | { type: 'context.changed'; context: AgentContextState }
    | { type: 'item'; item: AgentItem }
    | { type: 'run.finished'; runId: string; reason: AgentRunEndReason; usage?: AgentUsage; cost?: number }
    | { type: 'run.failed'; runId: string; message: string };

export interface AgentSnapshot {
    threadId: string;
    seq: number;
    items: readonly AgentItem[];
    state?: Record<string, unknown>;
    running?: boolean;
    totalItems?: number;
    truncated?: boolean;
    /** 还在等回答的提问（刷新 / 重连后卡片能恢复） */
    asks?: readonly AgentAskRequest[];
    /** 当前模型配置（模型键 / 推理强度 / 可选目录） */
    model?: AgentModelState;
    /** 宿主提供的可用技能清单（没有 = 不可用） */
    skills?: readonly AgentSkillInfo[];
    /** 结构化上下文（vars / mounts；宿主配置 provider 才有） */
    context?: AgentContextState;
}

// ── wire：NDJSON 编解码（HTTP 缺省传输；SSE 用 `data:` 包同一份 JSON）──

/** 一个事件 → 一行 NDJSON（带换行） */
export function encodeNdjson(event: AgentEvent): string {
    return `${JSON.stringify(event)}\n`;
}

/** 一行 NDJSON → 事件（空行 = undefined；缺 type 的行抛错，别静默吞） */
export function decodeNdjson(line: string): AgentEvent | undefined {
    const trimmed = line.trim();
    if (trimmed === '') return undefined;
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed === null || typeof parsed !== 'object' || typeof (parsed as { type?: unknown }).type !== 'string') {
        throw new Error('不是合法的 AgentEvent 行：缺 type');
    }
    return parsed as AgentEvent;
}
