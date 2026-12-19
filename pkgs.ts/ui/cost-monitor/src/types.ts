// types.ts —— 花费分析的数据契约（与 apps/diy2 的 `/api/cost/analysis` 返回一致）。
//
// 为什么在包内再写一份而不是从 server 引：UI 包不该依赖 app 的 server 源码；
// 契约就这一份接口，字段名两边对齐（改一边必须改另一边）。

export type CostAttr = 'hit' | 'known-reset' | 'self' | 'provider' | 'unknown';

export interface CostRequest {
    readonly id: number;
    readonly chatId: string;
    readonly turn: number;
    readonly turnId: string;
    readonly step: number;
    readonly kind: 'main' | 'vision';
    readonly modelKey: string | null;
    readonly account: string;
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
    readonly at: number;
    readonly hitRatio: number;
    readonly attr: CostAttr;
    /** attr === 'known-reset' 时的换段语义（compact / uncontrolled-change / …） */
    readonly knownReset?: string;
    readonly cmpState: string;
    readonly diffText: string;
    readonly gapMin: number | null;
    readonly sameTurn: boolean;
    readonly appended: number | null;
    readonly prevLen: number | null;
    readonly hitCost: number | null;
    readonly wasted: number | null;
}

export interface CostAnalysisData {
    readonly generatedAt: number;
    readonly scope: 'chat' | 'all';
    readonly chatId: string | null;
    readonly chats: ReadonlyArray<{ readonly id: string; readonly name: string }>;
    readonly requests: readonly CostRequest[];
}
