// subagent-contracts —— 子 agent 基础设施的中立契约（类型 + 纯函数）。
//
// 边界（2026-12-25 拍板）：
//   · 只放类型与纯函数，不放运行时代码（与 @diy-agent/agent-tools-contracts 同一套路）；
//   · 本包不出现上层概念：上层贴进 `meta` 的东西，下层只透传、不解释；
//   · 依赖倒置：实现层（@diy-agent/subagent）与上层调用方都只依赖本包；
//     控制与附加值由上层通过 ports.ts 的端口注入实现层，由组合根（apps/diy2）装配。

/** 子 agent 的实例 id（不透明 string；具体用什么 id 由组合根决定） */
export type SubagentId = string;

/** 生命周期状态（结果性质不在这里，由 SubagentOutcome 表达） */
export type SubagentState = 'starting' | 'running' | 'idle' | 'settled' | 'failed' | 'stopped';

/** 一个子 agent 实例的描述（树位置 + 不透明 meta） */
export interface SubagentRecord {
    id: SubagentId;
    /** 展示名（上层可给；不给就用 id） */
    name?: string;
    /** 直接父（树根 = null） */
    parentId: SubagentId | null;
    /** 树根（树根自己 = id） */
    rootId: SubagentId;
    /** 树深度（树根 = 0） */
    depth: number;
    /** 创建标签（一句话说明这个子做什么） */
    label?: string;
    state: SubagentState;
    /** 上层贴的不透明标记（下层只透传、不解释） */
    meta?: Readonly<Record<string, unknown>>;
    createdAt: number;
    updatedAt: number;
}

/** 结算结果的性质（不涉及验收语义；验收归上层） */
export type SubagentOutcomeStatus = 'completed' | 'failed' | 'aborted';

export interface SubagentOutcome {
    status: SubagentOutcomeStatus;
    /** 一句话结果 / 失败原因（人话，可空） */
    summary?: string;
    /** 结构化结果（上层自定义，下层不解释） */
    data?: unknown;
}

/** 开一个新子 agent（父必须已存在） */
export interface SubagentStartRequest {
    parentId: SubagentId;
    /** 首条任务说明（会作为父→子的第一条消息投递） */
    prompt: string;
    label?: string;
    name?: string;
    /** 初始工作目录（不传 = 由宿主 / 适配器决定：继承父或默认） */
    cwd?: string;
    /** 上层贴的不透明标记 */
    meta?: Readonly<Record<string, unknown>>;
}

export interface SubagentStartResult {
    childId: SubagentId;
    name?: string;
    /** 首条消息 id */
    messageId: string;
}

/** 发一条消息（from 必须已存在；to 是 id 或上层别名，如 'parent'） */
export interface SubagentSendRequest {
    fromId: SubagentId;
    to: string;
    text: string;
    /** 回复的哪条消息 id（线程关联；不传 = 新话题） */
    replyTo?: string;
    meta?: Readonly<Record<string, unknown>>;
}

export interface SubagentMessage {
    id: string;
    fromId: SubagentId;
    toId: SubagentId;
    text: string;
    replyTo?: string;
    at: number;
    meta?: Readonly<Record<string, unknown>>;
}

/** 查消息流水的条件（全不给 = 全部） */
export interface SubagentMessageQuery {
    fromId?: SubagentId;
    toId?: SubagentId;
    /** 只取回复某条消息的 */
    replyTo?: string;
}

export interface SubagentListQuery {
    rootId?: SubagentId;
    parentId?: SubagentId;
    state?: SubagentState;
}

export type SubagentEventKind = 'created' | 'started' | 'message' | 'settled' | 'failed' | 'stopped';

/** 生命周期事件（上层订阅 → 记录 / 提醒 / 附加值计算） */
export interface SubagentEvent {
    kind: SubagentEventKind;
    at: number;
    rootId: SubagentId;
    /** 事件主体：哪个子 */
    id: SubagentId;
    parentId: SubagentId | null;
    message?: SubagentMessage;
    outcome?: SubagentOutcome;
    reason?: string;
}

/** 端口对某次动作的表决结果（allow=false 时带一句给人看的原因） */
export interface AllowDecision {
    allow: boolean;
    reason?: string;
}

export type SubagentErrorCode =
    | 'parent-not-found'
    | 'not-found'
    | 'policy-denied'
    | 'depth-limit'
    | 'target-not-found'
    | 'target-out-of-tree'
    | 'duplicate-id'
    | 'already-terminal'
    | 'adapter-failed';

export class SubagentError extends Error {
    readonly code: SubagentErrorCode;
    constructor(code: SubagentErrorCode, message: string) {
        super(message);
        this.name = 'SubagentError';
        this.code = code;
    }
}

/** 是否终态（settled / failed / stopped） */
export function isTerminalState(state: SubagentState): boolean {
    return state === 'settled' || state === 'failed' || state === 'stopped';
}
