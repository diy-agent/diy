// client.ts —— ChatClient 契约（纯接口）。
//
// 这一层不认识 HTTP / SSE / WebSocket / ipc：传输实现放在独立的 transport 包里。
//   现在：@diy-agent/chat-transport-rpc
//   将来：@diy-agent/chat-transport-rpc（diy-rpc 落地后直接换实现，core 不动）

import type { AttachmentRef } from '@diy-agent/protocol';

import type { ActivityFrame, AskAnswer, Command, CompactEstimate, Snapshot, StreamEvent } from './types';

export interface TokenUsage {
    inputTokens: number;
    outputTokens: number;
}

/** 一次压缩的事件（够 UI 展示即可，字段以后端为准） */
export interface CompactEventInfo {
    at: number;
    strategy: string;
    turn: number;
    durationMs: number;
    before: { entries: number; chars: number; tokens?: number };
    after: { entries: number; chars: number; tokens?: number };
    dropped: number;
    /** 本次是否新生成摘要（沿用旧摘要 / 失败都是 false） */
    summarized: boolean;
    /** 最终落进压缩说明的摘要正文（新生成的，或沿用的旧摘要） */
    summary?: string;
    /** 摘要失败原因；undefined = 成功或没试。压缩本身仍算成功 */
    summaryError?: string;
}

/**
 * 缓存剩余时间估算（`chat.sessions` 的 `SessionStats.cache`；#240 调研 §6.2）。
 *
 * 本地推算（TTL 表 + 上一条请求时刻），不是上游状态查询 —— 上游没有这种 API。
 */
export interface SessionCacheState {
    /** 距上一次请求的空闲时长（ms） */
    idleMs: number;
    /** TTL 估计（ms）：动态估计或配置兜底（默认 24h） */
    ttlMs: number;
    /** TTL 来源：estimated = 动态估计（底栏显示剩余）；fallback = 兜底（不显示；#321） */
    ttlSource?: 'estimated' | 'fallback';
    /** 估计过期时刻（epoch ms） */
    expiresAt: number;
    /** 已过期（idle ≥ ttl） */
    expired: boolean;
    /** 临近过期（未过期但 idle ≥ ttl×0.75） */
    expiring: boolean;
    /** 上一条请求的缓存命中率（0~1） */
    estHitPct?: number;
    /** 过期后再发这一份输入：全价 vs 缓存价 多花的钱（USD） */
    missExtraCost?: number;
    /** 输入价 ÷ 缓存读价（倍） */
    missMultiple?: number;
}

/**
 * 压缩触发快照（Work #350 u4）：面板显示「判定条件 + 当前位置」的同一份数据
 * （与后端 `TurnEngine.triggerSnapshot` / `@diy-agent/agent` 的 `CompactTriggerSnapshot` 同形）。
 */
export interface CompactTriggerSnapshot {
    watermark: {
        usedTokens: number;
        triggerTokens?: number;
        windowTokens?: number;
        ceilingRatio: number;
    };
    cacheTtl: {
        idleMs?: number;
        ttlMs?: number;
        ttlSource: 'estimated' | 'fallback';
        tokens: number;
        minTokens: number;
    };
    cacheHitDrop: {
        missProb?: number;
        threshold: number;
        bucketHitRate?: number;
        tokens: number;
        minTokens: number;
        /** 配置勾选 cacheHitDropAuto 才 true（Work #357 u3：默认 false = 只提示不自动压） */
        auto?: boolean;
    };
    /** 缓存失效多花钱（Work #357 u2）：宿主装配层塞进来的 30 天按天统计 */
    cacheWaste?: CacheWasteSnapshot;
}

/** 按天的一格：缓存失效多花钱（Work #357 u2） */
export interface CacheWasteDay {
    /** 本地日期 YYYY-MM-DD */
    date: string;
    /** 当天请求数 / 失效（cache_read ÷ input < failRatio）的条数 */
    requests: number;
    failed: number;
    /** 失效多花（USD）= Σ (input − cache_read) × (input价 − cacheRead价) × 峰谷倍率 ÷ 1e6 */
    extraUsd: number;
    /** 当天总花费（USD） */
    costUsd: number;
    /** extraUsd ÷ costUsd（costUsd ≤ 0 ⇒ 0） */
    ratio: number;
}

/** 缓存失效多花钱快照（Work #357 u2）：30 天按天 + 汇总 */
export interface CacheWasteSnapshot {
    windowDays: number;
    /** 失效判据：cache_read / input < failRatio（0.5） */
    failRatio: number;
    /** 阈值（0.1）：当日占比 ≥ 它 = 多花钱 */
    threshold: number;
    /** 最近 windowDays 天（按日期升序；没有请求的日子不给） */
    days: CacheWasteDay[];
    total: { requests: number; failed: number; extraUsd: number; costUsd: number; ratio: number };
    /** 汇总占比 ≥ 阈值 */
    over: boolean;
}

export interface SessionStats {
    /** 当前上下文条数（含尚未并入的公共条目） */
    entries: number;
    /** 当前历史轮次数（压缩后会变小） */
    turns: number;
    /** 估算字符数（只用于展示；判据看 tokens） */
    chars: number;
    /** 上下文 token 估算（与压缩判据同一口径） */
    tokens: number;
    /** 手工压缩默认保留的轮数（自动压缩按窗口水位，不看它） */
    budget: { keepTurns: number };
    /** 当前模型窗口（token）；未知 = 自动压缩不触发 */
    windowTokens?: number;
    /** 历史累计丢弃条数 */
    collapsed: number;
    compactions: number;
    lastCompactAt?: number;
    /** 正在用的压缩策略名 */
    strategy: string;
    /** 当前上下文首条说明里带着的摘要正文；没有 = 未摘要 */
    summary?: string;
    /** 上一轮实测用量 */
    usage?: TokenUsage;
    /** 缓存剩余时间估算（后端按最近一条 `agent_turn_requests` + TTL 表算的；没有请求 = 缺省） */
    cache?: SessionCacheState;
    /** 压缩触发快照（Work #350 u4：水位 / 缓存 TTL / 命中率降幅 的条件 + 当前位置） */
    triggers?: CompactTriggerSnapshot;
}

/** 一个 bot 在这个 chat 里的会话概况 */
export interface SessionInfo {
    botId: string;
    name: string;
    /** 实际生效的模型键（空 = 数据根 defaultModel；面板按它算窗口） */
    modelKey: string;
    stats: SessionStats;
    compactions: CompactEventInfo[];
}

export interface CompactOutcome {
    /** 受理回执（压缩请求 id）；排错用，进展看会话里的消息与结论卡 */
    requestId?: string;
    stats?: SessionStats;
}

/** 压缩配置（`<home>/bot/compact/compact.yaml`；Work #350 / #357；与 `@diy-agent/compaction` 的 `CompactSettings` 同形） */
export interface CompactConfig {
    strategy: 'recall' | 'summary';
    keepTurns: number;
    ceilingRatio: number;
    cacheTtlFallbackMs: number;
    outputReserveTokens: number;
    headroomTokens: number;
    /** 命中率降幅是否自动触发压缩（缺省 false = 只提示不自动压） */
    cacheHitDropAuto: boolean;
}

/** 单项补丁：`null` = 该项复位缺省 */
export type CompactConfigPatch = Partial<{
    [K in keyof CompactConfig]: CompactConfig[K] | null;
}>;

export interface ChatClient {
    /** 拉历史快照（首屏 / 重载 / 重放） */
    /**
     * 拉快照。`limit` 缺省 = 服务端缺省的分页（只发最近一截）；`0` = 全量。
     *
     * 见 `Snapshot.truncated`：6000+ 条的房间里全量回包 5.7 MB，parse + 渲染 2~5 秒。
     */
    load(entityId: string, options?: { limit?: number }): Promise<Snapshot>;

    /**
     * 提交命令；事件通过 onEvent 回推。signal 取消只影响本地这次请求（不影响服务端的运行）。
     *
     * 语义是**受理即返**：返回不等于「这一轮说完了」，事件继续从 `watch()` 那条订阅进来。
     * 别把它实现成「一条挂到整轮结束的 SSE」—— 多页工作台下那样会吃满同源连接上限。
     */
    post(
        entityId: string,
        command: Command,
        onEvent: (event: StreamEvent) => void,
        signal?: AbortSignal,
    ): Promise<void>;

    /**
     * 可选：把一份字节传进附件库（粘贴 / 拖拽 / 选图），拿回 ref。
     *
     * 缺这个方法 = 后端不支持附件（老服务端 / 纯 mock）—— 界面据此禁用贴图，
     * 而不是让用户贴完图再发现发不出去。
     */
    putAttachment?(input: {
        readonly name?: string;
        readonly mime?: string;
        readonly bytes: Uint8Array;
        readonly source?: 'paste' | 'drop' | 'pick' | 'tool';
    }): Promise<AttachmentRef>;

    /** 可选：取回附件内容（显示缩略图 / 原图） */
    readAttachment?(ref: AttachmentRef): Promise<{ base64: string; mime: string }>;

    /** 可选：上下文观测（后端支持才有） */
    sessions?(entityId: string): Promise<SessionInfo[]>;

    /**
     * 可选：发起一次压缩（Work #350：自动与手动同一实现、同一参数）——
     * `strategy` 三种：`recall`（找回记忆，缺省）/ `summary`（摘要）/ `reset`（清零，仅手动）。
     */
    compact?(
        entityId: string,
        botId: string,
        options?: { keepTurns?: number; strategy?: 'recall' | 'summary' | 'reset' },
    ): Promise<CompactOutcome>;
    /** 压缩配置（Work #350：strategy / keepTurns / ceilingRatio / cacheTtlFallbackMs）。
     * 老服务端没有这一组 ⇒ undefined；单项 `null` = 该项复位缺省。 */
    compactConfig?: {
        get(): Promise<CompactConfig>;
        save(input: CompactConfigPatch): Promise<CompactConfig>;
    };

    /** 可选：压缩对比预测（只读）：不压缩下一请求 vs 当前压缩选项整体（各带缓存命中/过期两档） */
    compactEstimate?(
        entityId: string,
        botId: string,
        options?: { keepTurns?: number; summarize?: boolean },
    ): Promise<CompactEstimate>;

    /**
     * 可选：常驻订阅这个房间的事件（后台 bot 的回复、提问、投递状态都能实时看到）。
     * 返回取消订阅。
     *
     * **不要**为每个房间各开一条连接：多上下文（多页 / 多标签页）下会把浏览器同源
     * 6 条的上限吃满，连 `/history` 都永久排队。HTTP 实现是把房间当成一条共用连接上的
     * 话题；换成 rpc 时同样应该是一条连接 + 订阅。
     */
    watch?(entityId: string, onEvent: (event: StreamEvent) => void): () => void;

    /**
     * 可选：订阅**实例级活动**（谁在跑 / 几个作业在跑），首帧是当前快照。
     *
     * 与 `watch` 分工：那个管「这个房间怎么了」，这个管「整台实例现在有没有活在跑」——
     * 侧栏每一行的呼吸态、标题栏那颗图标靠它，且**不随看的房间切换**（切页也不重订）。
     */
    subscribeActivity?(onFrame: (frame: ActivityFrame) => void): () => void;

    /**
     * 可选：订阅 WS 连接状态（`true` = 刚连上，含首次与重连；`false` = 刚断开）。
     * 重连后需要补拉的旁路数据（恢复提示清单 `diy.recovery.list`）靠它触发。
     */
    subscribeConnection?(listener: (connected: boolean) => void): () => void;

    /**
     * 可选：回答一次挂起的提问（整批一次提交）。
     * 服务端会校验题集（少题 / 多题 → 抛错，文案说明差哪几题）。
     */
    answerAsk?(entityId: string, askId: string, answer: AskAnswer): Promise<void>;

    /** 可选：撤回一问（不想答了）—— 卡片失效，不触发任何运行 */
    cancelAsk?(entityId: string, askId: string): Promise<void>;
}
