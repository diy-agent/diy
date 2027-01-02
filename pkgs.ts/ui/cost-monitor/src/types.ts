// types.ts —— 花费分析的数据契约（与 apps/diy 的 `/api/cost/analysis` 返回一致）。
//
// 为什么在包内再写一份而不是从 server 引：UI 包不该依赖 app 的 server 源码；
// 契约就这一份接口，字段名两边对齐（改一边必须改另一边）。

export type CostAttr = 'hit' | 'known-reset' | 'self' | 'provider' | 'unknown';

/** 花费分析的三个档位（在当前会话 / 全部会话 / 全局助手之间切） */
export type CostScope = 'chat' | 'all' | 'global';

export interface CostRequest {
    readonly id: number;
    readonly chatId: string;
    /** 这个房间里的哪个 bot（花费按 (chat, bot) 切上下文段用；旧数据可缺） */
    readonly botId?: string;
    readonly turn: number;
    readonly turnId: string;
    readonly step: number;
    readonly kind: 'main' | 'vision' | 'summary';
    readonly modelKey: string | null;
    readonly account: string;
    /** 稳定账号身份（B1；老数据可缺） */
    readonly accountId?: string;
    readonly provider: string;
    readonly model: string;
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens: number;
    readonly cacheWriteTokens: number;
    readonly cost: number;
    readonly durationMs: number;
    readonly status: string;
    readonly finishReason: string;
    /** 请求完成（落账）时刻（agent_turn_requests.at） */
    readonly at: number;
    /** 请求起始时刻（started_at；老数据 at − duration_ms 近似回填，#272） */
    readonly startedAt?: number;
    /** startedAt 是近似回填（老数据没有 started_at） */
    readonly startedAtEstimated?: boolean;
    readonly hitRatio: number;
    readonly attr: CostAttr;
    /** attr === 'known-reset' 时的换段语义（compact / uncontrolled-change / …） */
    readonly knownReset?: string;
    /** 换段语义的裸类名（compact / uncontrolled-change / help-changed / strategy-changed / reset） */
    readonly knownResetKind?: string;
    /** 该请求当时的 app 版本（agent_turn_requests.app_version；旧行为空） */
    readonly appVersion?: string;
    readonly cmpState: string;
    readonly diffText: string;
    /** 同 bot 本次起始 − 上次起始（分钟）；首条 null */
    readonly gapMin: number | null;
    readonly sameTurn: boolean;
    readonly appended: number | null;
    readonly prevLen: number | null;
    readonly hitCost: number | null;
    readonly wasted: number | null;
}

/** 版本维度的一行：按请求当时的 app 版本（agent_turn_requests.app_version）聚合 */
export interface CostVersionStat {
    /** app 版本串；null = 未记录版本（旧数据） */
    readonly version: string | null;
    readonly requests: number;
    readonly cost: number;
    readonly wasted: number;
    /** 归因计数（hit / known-reset / self / provider / unknown） */
    readonly attrs: Readonly<Record<CostAttr, number>>;
    readonly firstAt: number | null;
    readonly lastAt: number | null;
}

/** 一段结尾那次压缩的结算（与 apps/diy/server 的 ContextSegmentCompaction 同形） */
export interface CostContextCompaction {
    readonly contextId: string;
    readonly at: number;
    readonly turn: number;
    readonly turnId: string;
    readonly origin: 'auto' | 'manual' | null;
    readonly reason: string | null;
    readonly source: string | null;
    readonly dropped: number;
    readonly before: { entries: number; chars: number };
    readonly after: { entries: number; chars: number };
    readonly durationMs: number;
    readonly summarized: boolean;
    readonly summaryChars: number | null;
    readonly summaryError: string | null;
    readonly summaryUsage: {
        readonly inputTokens: number;
        readonly outputTokens: number;
        readonly cacheReadTokens: number | null;
        readonly cacheWriteTokens: number | null;
    } | null;
}

/** 一个上下文段的花费聚合（cost-by-context）：两次压缩之间的请求之和；末段还没被压过 */
export interface CostContextSegment {
    readonly chatId: string;
    readonly botId: string;
    readonly contextId: string | null;
    readonly fromAt: number | null;
    readonly toAt: number | null;
    readonly requests: number;
    readonly unpricedRequests: number;
    readonly cost: number;
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens: number;
    readonly cacheWriteTokens: number;
    readonly hitRatio: number;
    readonly compaction: CostContextCompaction | null;
}


export interface CompactionBacktestPolicyResult {
    readonly id: string;
    readonly label: string;
    readonly actualCost: number;
    readonly virtualCost: number;
    readonly saved: number;
    readonly savedPct: number;
    readonly compactions: number;
    readonly tokenTriggers: number;
    readonly cacheTriggers: number;
    readonly compactionCost: number;
}

export interface CompactionBacktest {
    readonly generatedAt: number;
    readonly actualCost: number;
    readonly requests: number;
    readonly actualCompactions: number;
    readonly postCompactTokens: number;
    /** 找回代价均值（压缩锚点所在「找回轮」整轮花费；不是首请求单条） */
    readonly compactionAvgCost: number;
    /** 找回轮平均输入 token 合计（整轮） */
    readonly recallAvgTokens: number;
    /** 找回轮平均耗时 */
    readonly recallAvgDurationMs: number;
    /** 找回轮平均步数 */
    readonly recallAvgSteps: number;
    readonly policies: readonly CompactionBacktestPolicyResult[];
    readonly note: string;
}

export interface CostAnalysisData {
    readonly generatedAt: number;
    readonly scope: 'chat' | 'all';
    readonly chatId: string | null;
    readonly chats: ReadonlyArray<{ readonly id: string; readonly name: string }>;
    readonly requests: readonly CostRequest[];
    /** 版本维度：按请求当时的 app 版本聚合（当前版本排首位） */
    readonly byVersion?: readonly CostVersionStat[];
    /** 上下文段维度（cost-by-context）：按 (chat, bot) 用压缩结算行切段 */
    readonly byContext?: readonly CostContextSegment[];
    /** 当前运行的 app 版本（bug 告警只提报当前版本发生的；2026-12-19 用户） */
    readonly currentVersion?: string;
    /** 当前构建标识（git 短 commit；单独的构建标识，不混进 version；供显示 / 排障） */
    readonly currentCommit?: string;
    /** 历史花费回测（虚拟压缩策略对比；可缺省） */
    readonly backtest?: CompactionBacktest;
}
