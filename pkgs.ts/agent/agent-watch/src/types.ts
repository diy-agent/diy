// types.ts —— agent 面巡检的快照形状 + 快照读端口。
//
// 口径（Work #338 u2）：
//   · 规则吃**纯快照**（组合根注入读端口拼出来），不认识房间 / SQL / BotRuntime。
//   · 本包不读盘、不直连 app；只依赖 @diy-agent/watch（Finding / WatchRule 形状）。
//   · outcome 词表与 @diy-agent/protocol 的 BotOutcome 同词（这里不 import protocol，
//     免得规则包被协议拖走 —— 组合根拼快照时原样透传即可）。

/** 一轮怎么结束的（与 protocol 的 BotOutcome 同词） */
export type AgentTurnOutcome =
    | 'done'
    | 'truncated'
    | 'max-steps'
    | 'filtered'
    | 'tool-mismatch'
    | 'failed'
    | 'stalled'
    | 'interrupted';

/** 一条待答提问（扫描输入；来自真源账本） */
export interface AgentWatchAsk {
    askId: string;
    /** 提问创建时刻（epoch ms） */
    at: number;
    question?: string;
    owner?: string;
}

/** 最后一轮的结局（「上一轮失败 / 连续失败」判据用） */
export interface AgentWatchTurn {
    outcome: AgentTurnOutcome;
    /** 这一轮结束时刻（epoch ms） */
    endedAt: number;
    /** 一句话说明（可选；文案里带） */
    message?: string;
    turnId?: string;
}

/**
 * 租约（执行者）快照（可选；2026-12-30 执行者建模 v3 已无独立租约表/心跳列 ——
 * 规则保留通用判据：组合根给 lease 就判，不给就跳过）。
 */
export interface AgentWatchLease {
    workerBotId: string;
    /** 最近一次心跳时刻（epoch ms）；缺省用 assignedAt 起点 */
    heartbeatAt?: number | null;
    /** 分配时刻（epoch ms） */
    assignedAt?: number;
}

/** 一个 agent 会话的快照（纯数据；无类实例） */
export interface AgentWatchSubject {
    /** 主体 id（会话 / 房间 id，例：chatId 或 sessionId） */
    subject: string;
    /** 人话名（房间名 / bot 名；文案里用） */
    label?: string;
    botId?: string;
    /** 此刻有轮在跑（内存侧） */
    running?: boolean;
    /** 排队未处理的投递数 */
    queued?: number;
    /** 最近一次有活动的时刻（epoch ms）—— 会话卡住判据用 */
    lastActivityAt?: number;
    lastTurn?: AgentWatchTurn;
    /** 连续失败轮数（由组合根数） */
    consecutiveFailures?: number;
    pendingAsks?: readonly AgentWatchAsk[];
    lease?: AgentWatchLease;
}

/** 一次扫描的快照（覆盖监督范围内全部 agent） */
export interface AgentWatchSnapshot {
    /** 快照时刻（epoch ms） */
    at: number;
    subjects: readonly AgentWatchSubject[];
}

/**
 * 快照读端口（组合根实现）：读一次全量快照。
 * 由 apps/diy 的装配处（watch-wiring）接库 / 内存；规则包自己不读盘。
 */
export interface AgentWatchReaderPort {
    readSnapshot(): Promise<AgentWatchSnapshot> | AgentWatchSnapshot;
}
