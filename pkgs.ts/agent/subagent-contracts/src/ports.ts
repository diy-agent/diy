// subagent-contracts —— 子 agent 基础设施的端口（上层实现 / 宿主适配，下层只认这些接口）。
//
// 依赖倒置的两个方向：
//   · 上层 → 下层：SubagentPolicyPort / SubagentContextPort / SubagentTargetResolver
//     由上层实现、下层在对应时机调用（表决 + 附加值 + 别名解析）；
//   · 下层 → 宿主：SubagentAdapter 由组合根实现（真正去建子 / 投递 / 停止 / 读状态）。
// 基础层只认这些接口 —— 房间、bot、存储等实现细节都藏在适配器后面。
import type {
    AllowDecision,
    SubagentEvent,
    SubagentId,
    SubagentListQuery,
    SubagentMessage,
    SubagentMessageQuery,
    SubagentOutcome,
    SubagentRecord,
    SubagentSendRequest,
    SubagentStartRequest,
    SubagentStartResult,
    SubagentState,
} from './types.js';

/**
 * 上层注入的「控制」端口。
 * 下层只在对应时机问它；被拒就带 reason 抛 SubagentError('policy-denied')。
 */
export interface SubagentPolicyPort {
    allowStart?(
        req: SubagentStartRequest,
        ctx: { parent: SubagentRecord },
    ): AllowDecision | Promise<AllowDecision>;
    allowSend?(
        req: SubagentSendRequest,
        ctx: { from: SubagentRecord; to: SubagentRecord },
    ): AllowDecision | Promise<AllowDecision>;
    /** 所有生命周期事件（含 created / started / message / settled / failed / stopped） */
    onEvent?(event: SubagentEvent): void | Promise<void>;
}

/** 上层注入的「附加值」端口：给一个子算它要透传进上下文的不透明字段 */
export interface SubagentContextPort {
    contribute(input: {
        child: SubagentRecord;
        parent: SubagentRecord | null;
    }):
        | Record<string, unknown>
        | undefined
        | Promise<Record<string, unknown> | undefined>;
}

/** 上层注入的目标解析端口：把别名（例如 `'parent'`）解析成真实 id；不认识返回 undefined */
export interface SubagentTargetResolver {
    resolveTarget?(input: { from: SubagentRecord; to: string }): SubagentId | undefined;
}

/** 宿主适配（组合根实现）：真正去建子 / 投递消息 / 停止 / 读当前状态 */
export interface SubagentAdapter {
    spawn(input: {
        parent: SubagentRecord;
        request: SubagentStartRequest;
    }): Promise<{ id: SubagentId; name?: string }>;
    /** 投递一条消息（首条任务说明也走这里：first=true） */
    deliver(input: { message: SubagentMessage; first: boolean }): Promise<void>;
    stop?(input: { id: SubagentId; reason?: string }): Promise<void>;
    describe?(id: SubagentId): Promise<SubagentRecord | undefined>;
    list?(query: SubagentListQuery): Promise<SubagentRecord[]>;
}

/** 基础层对上层暴露的运行时接口 */
export interface SubagentRuntime {
    /** 注册一个树根（必须由组合根在 root 建好后调用；幂等） */
    registerRoot(input: {
        id: SubagentId;
        name?: string;
        meta?: Readonly<Record<string, unknown>>;
    }): SubagentRecord;
    /**
     * 宿主恢复：把一个已知存在的子记录（进程重启后由上层从持久化记录重放）装回内存树。
     * 幂等（已有就返回原记录）；不触发任何生命周期事件；父记录必须已存在（先 registerRoot / adopt 父）。
     */
    adopt(input: {
        id: SubagentId;
        parentId: SubagentId | null;
        rootId?: SubagentId;
        name?: string;
        label?: string;
        state?: SubagentState;
        meta?: Readonly<Record<string, unknown>>;
        createdAt?: number;
    }): SubagentRecord;
    start(request: SubagentStartRequest): Promise<SubagentStartResult>;
    send(request: SubagentSendRequest): Promise<{ messageId: string; toId: SubagentId }>;
    get(id: SubagentId): SubagentRecord | undefined;
    list(query?: SubagentListQuery): SubagentRecord[];
    /** 消息流水（按时间正序；query 过滤） */
    messages(query?: SubagentMessageQuery): SubagentMessage[];
    /** 这个子要透传给上下文的不透明附加值（= context 端口算出的） */
    contextFor(id: SubagentId): Promise<Record<string, unknown>>;
    /** 子结算（completed / failed / aborted）—— 由适配器在子结束时调用 */
    settle(input: { id: SubagentId; outcome: SubagentOutcome }): Promise<void>;
    stop(id: SubagentId, reason?: string): Promise<void>;
    /** 等某个子结算 / 停止 / 失败（或超时）；不消费任何消息 */
    waitSettled(input: {
        id: SubagentId;
        timeoutMs?: number;
        signal?: AbortSignal;
    }): Promise<{ timedOut: boolean; state: SubagentState }>;
    /** 订阅生命周期事件（返回取消函数） */
    on(listener: (event: SubagentEvent) => void): () => void;
}
