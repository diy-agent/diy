// cost-analysis.ts —— 花费分析页的数据源：逐请求（agent_turn_requests）+ 缓存归因。
//
// 归因口径（与花費调查的 build-analysis.mjs 同源，2026-12-18 用户确认的结论）：
//   · 一条请求的 manifest（`content/requests/<day>.jsonl.zst` 的一帧）里，segments 按顺序列
//     每个 [role, label, sha, bytes]；messages = role==='message'，其余算 tools。
//   · 「本地有没有改掉缓存前缀」= 与同房间上一条请求比：messages（含 #0 的 system）的 sha 序列
//     是不是纯追加、tools 的 sha 串是否一致。纯追加 + tools 不变 ⇒ 不是我们改的（服务商侧丢缓存）。
//   · hitRatio >= 0.8 记「命中」；未命中的再分 我们破坏前缀（self）/ 服务商侧（provider）/ 无 manifest（unknown）。
//
// 时间口径（#272）：`at` = 落账/完成时刻；`startedAt` = 请求起始时刻（`started_at`，老行 `at - duration_ms` 近似）。
// 间隔 `gapMin` = 同 bot 本次 startedAt − 上次 startedAt（不用 at：那会被本次耗时拉长）。
// 全部口径（hitCost / wasted / attr / 分档 / 版本 / 上下文段 / KPI）见 `docs/cost-analysis.md`。
//
// 性能：只为「未命中」的行（以及它们的前一条）读 manifest 帧；按天开文件句柄、按需解帧。
// 全部结果按 (scope, chatId, count, maxId) 缓存在内存里（新请求落库后签名会变，自动重算）；
// manifest 摘要另外跨调用记忆（新请求触发整份重算时不再重复读盘）。

import { open, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { AsyncDbReader, DbReader } from '@diy-agent/sqlite';

import type { ModelPricing } from '@diy-agent/llm-provider/cost';
import {
    CONTEXT_COMPACTION_COLUMNS,
    parseContextCompactionRow,
    segmentRequestsByContext,
    type ContextCompactionRow,
    type ContextSegment,
} from '@diy-agent/entity-runtime';
import { decompressZstdFrame } from '@diy-agent/log';
import { modelRatesOf } from '@diy-agent/model-runtime';

export type CostAttr = 'hit' | 'known-reset' | 'self' | 'provider' | 'unknown';

interface ResetRecord {
    readonly at: number;
    readonly kind: string;
    readonly detail?: string;
}

export interface CostRequest {
    readonly id: number;
    readonly chatId: string;
    /** 这个房间里的哪个 bot（切换 / 多 bot 同房时按 (chat, bot) 切上下文段） */
    readonly botId: string;
    readonly turn: number;
    readonly turnId: string;
    readonly step: number;
    readonly kind: 'main' | 'vision' | 'summary';
    readonly modelKey: string | null;
    /** `model_key` 快照里的账号名（历史展示用；改名后旧行仍是旧名） */
    readonly account: string;
    readonly provider: string;
    readonly model: string;
    /** 稳定账号身份（B1：`agent_turn_requests.account_id`；老库 / 旧行为空） */
    readonly accountId?: string;
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens: number;
    readonly cacheWriteTokens: number;
    readonly cost: number;
    readonly durationMs: number;
    readonly status: string;
    readonly finishReason: string;
    /** 请求完成（落账）时刻 = `agent_turn_requests.at`（时间轴 / 切段 / 峰谷计价都用它） */
    readonly at: number;
    /**
     * 请求**起始**时刻（epoch ms）：`started_at`；老行为 NULL 时用 `at - duration_ms` 近似回填。
     * 间隔（冷却时间）口径用 `startedAt − 上次 startedAt`，不用 `at`（否则被本次耗时拉长）。
     */
    readonly startedAt: number;
    /** `startedAt` 是 `at - duration_ms` 近似回填的（老数据没有 started_at 列 / 值为 NULL） */
    readonly startedAtEstimated?: boolean;
    /** 缓存命中率 = cache_read / input */
    readonly hitRatio: number;
    /** 归因：正常命中 / 已知换段（压缩/检测到不可控变更）/ 我们破坏缓存（未发现）/ 服务商侧 / 无 manifest */
    readonly attr: CostAttr;
    /** attr === 'known-reset' 时：换段语义（compact / uncontrolled-change / help-changed / strategy-changed） */
    readonly knownReset?: string;
    /** 换段语义的**裸类名**（`compact` / `uncontrolled-change` / `help-changed` / `strategy-changed` / `reset`；UI 细分用） */
    readonly knownResetKind?: string;
    /** 这次请求当时的 app 版本（`agent_turn_requests.app_version`；旧行为空） */
    readonly appVersion?: string;
    /** 与上一条请求的 manifest 比较结论（append / changed / shrunk / tools-changed / unknown） */
    readonly cmpState: string;
    /** 人话：第一处变化是什么（system.vars 变 / #12 user→assistant …） */
    readonly diffText: string;
    readonly gapMin: number | null;
    readonly sameTurn: boolean;
    readonly appended: number | null;
    readonly prevLen: number | null;
    /** 若缓存命中本该花多少（模型价目）；无价目 = null */
    readonly hitCost: number | null;
    /** 多付 = 实际 - 命中本该；无价目 = null */
    readonly wasted: number | null;
}

/** 版本维度的一行：按请求当时的 app 版本（agent_turn_requests.app_version）聚合 */
export interface CostVersionStat {
    /** app 版本串；null = 未记录版本（app_version 为空的旧数据） */
    readonly version: string | null;
    readonly requests: number;
    readonly cost: number;
    readonly wasted: number;
    /** 归因计数（hit / known-reset / self / provider / unknown） */
    readonly attrs: Readonly<Record<CostAttr, number>>;
    readonly firstAt: number | null;
    readonly lastAt: number | null;
}

/** 按 app 版本聚合（纯函数，可单测）：currentVersion 给了就排在首位；当前版本还没请求也占一行（0 次） */
export function aggregateByVersion(
    requests: readonly CostRequest[],
    options: { currentVersion?: string } = {},
): CostVersionStat[] {
    const groups = new Map<string | null, {
        version: string | null;
        requests: number;
        cost: number;
        wasted: number;
        attrs: Record<CostAttr, number>;
        firstAt: number | null;
        lastAt: number | null;
    }>();
    const touch = (version: string | null) => {
        let g = groups.get(version);
        if (g === undefined) {
            g = {
                version,
                requests: 0,
                cost: 0,
                wasted: 0,
                attrs: { hit: 0, 'known-reset': 0, self: 0, provider: 0, unknown: 0 },
                firstAt: null,
                lastAt: null,
            };
            groups.set(version, g);
        }
        return g;
    };
    for (const r of requests) {
        const g = touch(r.appVersion ?? null);
        g.requests += 1;
        g.cost += r.cost;
        g.wasted += r.wasted ?? 0;
        g.attrs[r.attr] += 1;
        g.firstAt = g.firstAt === null ? r.at : Math.min(g.firstAt, r.at);
        g.lastAt = g.lastAt === null ? r.at : Math.max(g.lastAt, r.at);
    }
    if (options.currentVersion !== undefined && !groups.has(options.currentVersion)) touch(options.currentVersion);
    return [...groups.values()].sort((a, b) => {
        const ac = a.version === options.currentVersion ? 0 : 1;
        const bc = b.version === options.currentVersion ? 0 : 1;
        if (ac !== bc) return ac - bc;
        const an = a.version === null ? 1 : 0;
        const bn = b.version === null ? 1 : 0;
        if (an !== bn) return an - bn;
        return (b.lastAt ?? 0) - (a.lastAt ?? 0);
    });
}

export interface CostAnalysis {
    readonly generatedAt: number;
    readonly scope: 'chat' | 'all';
    readonly chatId: string | null;
    readonly chats: ReadonlyArray<{ readonly id: string; readonly name: string }>;
    readonly requests: readonly CostRequest[];
    /** 版本维度：按请求当时的 app 版本聚合（当前版本排首位） */
    readonly byVersion: readonly CostVersionStat[];
    /** 上下文段维度（cost-by-context）：按 (chat, bot) 用压缩结算行切段，每段花费 / token / 命中率 / 段尾压缩 */
    readonly byContext: readonly ContextSegment[];
    /** 当前运行的 app 版本（bug 提示按它收敛：只认当前版本发生的 self；2026-12-19 用户） */
    readonly currentVersion?: string;
    /** 当前构建标识（git 短 commit；单独的构建标识，不混进 version；供显示 / 排障） */
    readonly currentCommit?: string;
    /** 历史花费回测（虚拟压缩策略对比；`/api/cost/analysis` 附带，可缺省） */
    readonly backtest?: CompactionBacktest;
}

/** 回测策略：token 水位触发 / 缓存过期触发 / 二者任一触发 */
export interface CompactionBacktestPolicy {
    readonly id: string;
    readonly label: string;
    /** token 水位触发线（undefined = 不启用） */
    readonly tokenTrigger?: number;
    /** 缓存过期触发 TTL（ms；undefined = 不启用） */
    readonly cacheTtlMs?: number;
    /** 缓存过期触发最少上下文 token（缺省 100k） */
    readonly minCacheTokens?: number;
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
    /** 估算的压缩找回代价（compactions × compactionAvgCost） */
    readonly compactionCost: number;
}

export interface CompactionBacktest {
    readonly generatedAt: number;
    readonly actualCost: number;
    readonly requests: number;
    /** 实际压缩次数（known-reset compact） */
    readonly actualCompactions: number;
    /** 压缩后首请求的平均上下文（虚拟压缩后的基线 token） */
    readonly postCompactTokens: number;
    /**
     * 压缩找回代价均值（一轮 = 压缩后那个「找回轮」整轮的花费）。
     * 口径：以 knownReset=compact 的那次请求为锚，取同一 (bot, turnId) 的**全部请求**求和 ——
     * 不是首请求单条（2026-12-31 用户：「找回代价是一个轮次的，不然不好算」）。
     */
    readonly compactionAvgCost: number;
    /** 找回轮平均输入 token 合计（整轮） */
    readonly recallAvgTokens: number;
    /** 找回轮平均耗时（首请求起始 → 末请求结束） */
    readonly recallAvgDurationMs: number;
    /** 找回轮平均步数 */
    readonly recallAvgSteps: number;
    readonly policies: readonly CompactionBacktestPolicyResult[];
    readonly note: string;
}

const BACKTEST_POLICIES: readonly CompactionBacktestPolicy[] = [
    { id: 'token-300k', label: 'token 线 300K', tokenTrigger: 300_000 },
    { id: 'token-500k', label: 'token 线 500K', tokenTrigger: 500_000 },
    { id: 'token-700k', label: 'token 线 700K（当前配置）', tokenTrigger: 700_000 },
    { id: 'token-900k', label: 'token 线 900K（1M 默认）', tokenTrigger: 900_000 },
    { id: 'cache-20m', label: '缓存 TTL 20m + ≥100k', cacheTtlMs: 20 * 60_000, minCacheTokens: 100_000 },
    { id: 'cache-40m', label: '缓存 TTL 40m + ≥100k', cacheTtlMs: 40 * 60_000, minCacheTokens: 100_000 },
    {
        id: 'hybrid-700k-40m',
        label: '700K 或 缓存40m',
        tokenTrigger: 700_000,
        cacheTtlMs: 40 * 60_000,
        minCacheTokens: 100_000,
    },
    {
        id: 'hybrid-900k-40m',
        label: '900K 或 缓存40m',
        tokenTrigger: 900_000,
        cacheTtlMs: 40 * 60_000,
        minCacheTokens: 100_000,
    },
];

function isCompactReset(r: CostRequest): boolean {
    const kind = r.knownResetKind ?? r.knownReset ?? '';
    return kind === 'compact' || kind.startsWith('compact ');
}

/**
 * 历史花费回测（**估算**）：按历史请求序列虚拟重算若干压缩策略的花费。
 *
 * 模型假设（都写进界面 note）：
 *   · 上下文增长：同 (chat,bot) 按实际 inputTokens 增量估；实际 compact 处按「实际压缩后基线」估增长；
 *   · 虚拟压缩触发后：上下文回到 postCompactTokens；该请求按「压缩找回均值」计费（不再按 token 价重算），
 *     后续请求按虚拟上下文与实际缓存命中比例的线性价目重算（峰谷按请求 at 时刻）；
 *   · 无价目时按实际成本 × token 比例近似；回测不含语义损失（丢上下文可能带来的重问/错误）。
 */
export function simulateCompactionBacktest(
    requests: readonly CostRequest[],
    options: {
        pricing: ModelPricing;
        ratesOf: (modelKey: string | null) => ReturnType<typeof modelRatesOf>;
    },
): CompactionBacktest {
    const sorted = [...requests].sort((a, b) => (a.startedAt ?? a.at) - (b.startedAt ?? b.at) || a.id - b.id);
    const actualCost = sorted.reduce((a, r) => a + r.cost, 0);
    const compactRows = sorted.filter(isCompactReset);
    // 找回轮 = 压缩锚点所在的整个 turn（同 bot + turnId 的全部请求）—— 压缩后那一轮往往多步（自查/召回），
    // 只取首请求会把代价算小（2026-12-31 实测：一轮 5 步 262k tok / 19s / $0.010，首请求仅 $0.007）
    const turnKeyOf = (r: CostRequest): string => `${r.botId}\u0000${r.turnId}`;
    const byTurn = new Map<string, CostRequest[]>();
    for (const r of sorted) {
        const key = turnKeyOf(r);
        const list = byTurn.get(key);
        if (list === undefined) byTurn.set(key, [r]);
        else list.push(r);
    }
    const turnStatsOf = (turn: readonly CostRequest[]): { cost: number; tokens: number; durationMs: number; steps: number } => {
        let cost = 0;
        let tokens = 0;
        let start = Number.POSITIVE_INFINITY;
        let end = Number.NEGATIVE_INFINITY;
        for (const r of turn) {
            cost += r.cost;
            tokens += r.inputTokens;
            start = Math.min(start, r.startedAt ?? r.at);
            end = Math.max(end, r.at + r.durationMs);
        }
        return { cost, tokens, durationMs: Math.max(0, end - start), steps: turn.length };
    };
    const recallTurns = compactRows.map((r) => turnStatsOf(byTurn.get(turnKeyOf(r)) ?? [r]));
    const meanOf = (xs: readonly number[]): number =>
        xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;
    const postCompactTokens =
        compactRows.length === 0 ? 50_000 : Math.round(meanOf(compactRows.map((r) => r.inputTokens)));
    const compactionAvgCost = meanOf(recallTurns.map((s) => s.cost));
    const recallAvgTokens = Math.round(meanOf(recallTurns.map((s) => s.tokens)));
    const recallAvgDurationMs = Math.round(meanOf(recallTurns.map((s) => s.durationMs)));
    const recallAvgSteps = Math.round(meanOf(recallTurns.map((s) => s.steps)) * 10) / 10;

    const simulate = (policy: CompactionBacktestPolicy): CompactionBacktestPolicyResult => {
        let compactions = 0;
        let tokenTriggers = 0;
        let cacheTriggers = 0;
        let virtualCost = 0;
        const states = new Map<string, { prevInput: number; prevStart: number; virtualTokens: number }>();
        for (const r of sorted) {
            const key = `${r.chatId}\u0000${r.botId}`;
            const st = states.get(key);
            const startedAt = r.startedAt ?? r.at;
            let virtualTokens: number;
            let growth: number;
            if (st === undefined) {
                growth = r.inputTokens;
                virtualTokens = r.inputTokens;
            } else {
                if (isCompactReset(r)) growth = Math.max(0, r.inputTokens - postCompactTokens);
                else if (r.inputTokens >= st.prevInput) growth = r.inputTokens - st.prevInput;
                else growth = 0;
                virtualTokens = st.virtualTokens + growth;
            }
            const idleMs = st === undefined ? undefined : startedAt - st.prevStart;
            const tokenHit =
                policy.tokenTrigger !== undefined && virtualTokens >= policy.tokenTrigger;
            const cacheHit =
                policy.cacheTtlMs !== undefined &&
                idleMs !== undefined &&
                idleMs >= policy.cacheTtlMs &&
                virtualTokens >= (policy.minCacheTokens ?? 100_000);
            const triggered = tokenHit || cacheHit;
            if (triggered) {
                compactions += 1;
                if (tokenHit) tokenTriggers += 1;
                if (cacheHit) cacheTriggers += 1;
                virtualTokens = postCompactTokens;
                virtualCost += compactionAvgCost;
            } else {
                // 实际发生强制换段（tools/model/help 变 / 已知的非 compact reset）或明显掉档：
                // 这些换段在任何策略下都会发生 —— 虚拟基线同步到实际压缩后的上下文，避免旧虚拟值虚高
                const mandatoryReset =
                    st !== undefined &&
                    (r.knownResetKind !== undefined
                        ? !isCompactReset(r)
                        : r.inputTokens < st.prevInput * 0.5);
                if (mandatoryReset) virtualTokens = r.inputTokens;
                const rates = options.ratesOf(r.modelKey);
                let cost: number | undefined;
                if (rates?.cost !== undefined) {
                    const ratio = r.inputTokens > 0 ? Math.min(1, Math.max(0, r.cacheReadTokens / r.inputTokens)) : 0;
                    const cacheRead = Math.floor(virtualTokens * ratio);
                    cost = options.pricing.costOf(
                        rates.cost,
                        {
                            inputTokens: virtualTokens,
                            outputTokens: r.outputTokens,
                            cacheReadTokens: cacheRead,
                            cacheWriteTokens: r.cacheWriteTokens,
                        },
                        { providerId: rates.providerId, modelId: rates.modelId, at: new Date(r.at) },
                    );
                }
                virtualCost += cost ?? (r.inputTokens > 0 ? r.cost * (virtualTokens / r.inputTokens) : r.cost);
            }
            states.set(key, { prevInput: r.inputTokens, prevStart: startedAt, virtualTokens });
        }
        const saved = actualCost - virtualCost;
        return {
            id: policy.id,
            label: policy.label,
            actualCost,
            virtualCost,
            saved,
            savedPct: actualCost > 0 ? saved / actualCost : 0,
            compactions,
            tokenTriggers,
            cacheTriggers,
            compactionCost: compactions * compactionAvgCost,
        };
    };
    const policies = BACKTEST_POLICIES.map(simulate);
    return {
        generatedAt: Date.now(),
        actualCost,
        requests: sorted.length,
        actualCompactions: compactRows.length,
        postCompactTokens,
        compactionAvgCost,
        recallAvgTokens,
        recallAvgDurationMs,
        recallAvgSteps,
        policies,
        note:
            '估算：上下文按历史 token 增量虚拟重放；虚拟压缩后的找回代价按「找回轮整轮花费」均值计' +
            '（压缩锚点所在 turn 的全部请求求和，不是首请求单条）；未计语义损失（丢上下文可能带来的重问/错误）。',
    };
}

export interface CostAnalysisOptions {
    /** 算价器（实例注入；组合根 `builtinModelPricing()` / 自建一份） */
    readonly pricing: ModelPricing;
    /** 同步读口（CLI / 单测）或异步读口（u11：装配点的 store.db）：两边都 await */
    readonly db: DbReader | AsyncDbReader;
    readonly home: string;
    readonly scope: 'chat' | 'all';
    readonly chatId?: string;
    /** 模型目录根（读价目用）；缺省 = process.env 推出来的 */
    readonly modelConfigPath?: string;
    readonly env?: NodeJS.ProcessEnv;
    /** 当前运行的 app 版本；给了就写进返回的 currentVersion（UI 告警按它收敛） */
    readonly appVersion?: string;
    /** 当前构建标识（git 短 commit）；给了就写进返回的 currentCommit */
    readonly buildCommit?: string;
    /**
     * 回测筛选（2026-12-31 用户：筛选条件也要对回测 tab 生效）：
     * 只在筛选后的请求上重放虚拟压缩策略；不传 = 当前 scope 全量。
     */
    readonly backtestFilter?: {
        readonly from?: number;
        readonly to?: number;
        readonly provider?: string;
        readonly model?: string;
        /** 版本 key（'__none' = 未记录） */
        readonly version?: string;
    };
}

// ---------- manifest 摘要与比较（纯函数，可单测） ----------

export interface ManifestSummary {
    readonly msgShas: readonly string[];
    readonly msgLabels: readonly string[];
    readonly toolsShas: string;
    readonly sysChunks: ReadonlyArray<{ readonly label?: string; readonly sha?: string }>;
}

interface RawSegment {
    readonly role: string;
    readonly label?: string;
    readonly sha?: unknown;
    readonly chunks?: ReadonlyArray<{ readonly label?: string; readonly sha?: unknown }>;
}

/** manifest.segments → 比较用的摘要（sha 截 8 位就够认前缀） */
export function summarizeSegments(segments: readonly RawSegment[]): ManifestSummary {
    const msg: RawSegment[] = [];
    const tools: RawSegment[] = [];
    for (const seg of segments) {
        if (seg.role === 'message') msg.push(seg);
        else tools.push(seg);
    }
    const sys = msg.find((s) => s.label === 'system');
    return {
        msgShas: msg.map((s) => String(s.sha ?? '').slice(0, 8)),
        msgLabels: msg.map((s) => s.label ?? '?'),
        toolsShas: tools.map((s) => String(s.sha ?? '').slice(0, 8)).join('|'),
        sysChunks: (sys?.chunks ?? []).map((c) => ({
            ...(c.label === undefined ? {} : { label: c.label }),
            ...(c.sha === undefined ? {} : { sha: String(c.sha).slice(0, 8) }),
        })),
    };
}

export interface ManifestCompare {
    readonly state: 'append' | 'changed' | 'shrunk' | 'tools-changed';
    readonly appended?: number;
    readonly prevLen?: number;
    readonly diffAt?: number;
    readonly prevLabel?: string;
    readonly curLabel?: string;
    readonly toolsSame?: boolean;
    readonly sysChanged?: string;
    readonly curLen?: number;
}

function sysChunkDiff(prev: ManifestSummary, cur: ManifestSummary): string {
    if (prev.sysChunks.length === 0 || cur.sysChunks.length === 0) return '';
    const changed: string[] = [];
    const n = Math.max(prev.sysChunks.length, cur.sysChunks.length);
    for (let i = 0; i < n; i += 1) {
        const a = prev.sysChunks[i];
        const b = cur.sysChunks[i];
        if (a === undefined || b === undefined || a.label !== b.label || a.sha !== b.sha) {
            changed.push((b ?? a)?.label ?? '?');
        }
    }
    return changed.join('+');
}

/** 上一条 → 这一条的 manifest 比较（messages 是否纯追加 + tools 是否一致） */
export function compareManifests(prev: ManifestSummary, cur: ManifestSummary): ManifestCompare {
    const p = prev.msgShas;
    const c = cur.msgShas;
    const n = Math.min(p.length, c.length);
    let diffAt = -1;
    for (let i = 0; i < n; i += 1) {
        if (p[i] !== c[i]) {
            diffAt = i;
            break;
        }
    }
    const toolsSame = prev.toolsShas === cur.toolsShas;
    if (diffAt === -1 && c.length >= p.length) {
        return {
            state: toolsSame ? 'append' : 'tools-changed',
            appended: c.length - p.length,
            toolsSame,
            prevLen: p.length,
        };
    }
    if (diffAt === -1) {
        return { state: 'shrunk', prevLen: p.length, curLen: c.length, toolsSame };
    }
    return {
        state: 'changed',
        diffAt,
        prevLabel: prev.msgLabels[diffAt] ?? '?',
        curLabel: cur.msgLabels[diffAt] ?? '?',
        prevLen: p.length,
        curLen: c.length,
        toolsSame,
        sysChanged: diffAt === 0 ? sysChunkDiff(prev, cur) : '',
    };
}

/** 比较结论 → 人话（写进数据行的「第一处变化」） */
export function diffTextOf(cmp: ManifestCompare | null): string {
    if (cmp === null) return '';
    if (cmp.state === 'changed') {
        if (cmp.diffAt === 0 && cmp.sysChanged !== undefined && cmp.sysChanged !== '') {
            return `system.${cmp.sysChanged} 变${cmp.toolsSame === true ? '' : ' +tools'}`;
        }
        return `#${String(cmp.diffAt)} ${cmp.prevLabel ?? '?'}→${cmp.curLabel ?? '?'}${cmp.toolsSame === true ? '' : ' +tools'}`;
    }
    if (cmp.state === 'shrunk') return `${String(cmp.prevLen ?? 0)}→${String(cmp.curLen ?? 0)} 条消息`;
    if (cmp.state === 'tools-changed') return 'tools 变';
    return '';
}

/**
 * 单条请求的归因：
 *   · 命中 → hit；
 *   · 没 trace → unknown；
 *   · 纯追加（append，tools 也同）→ 服务商侧（provider）；
 *   · 前缀变了 + 有**已登记的换段**（knownResetKind 非空）→ known-reset（不算 bug）；
 *   · 前缀变了 + 没有任何换段记录 → self（未发现的破坏缓存 = 真 bug）。
 */
export function attributeOf(
    kind: 'hit' | 'partial' | 'miss',
    cmp: ManifestCompare | null,
    knownResetKind?: string | null,
): CostAttr {
    if (kind === 'hit') return 'hit';
    if (cmp === null) return 'unknown';
    if (cmp.state === 'append') return 'provider';
    if (knownResetKind !== undefined && knownResetKind !== null) return 'known-reset';
    return 'self';
}

/** 请求账里存的整请求摘要预检判定（`prefix_verdict` JSON） */
export interface PrefixVerdictRecord {
    readonly kind: 'append' | 'known-reset' | 'unexpected';
    readonly reason?: string;
    readonly text?: string;
}

/** `agent_turn_requests.prefix_verdict` → 判定；老行 NULL / 坏 JSON ⇒ null（归因退回 manifest 自算） */
export function parsePrefixVerdict(raw: unknown): PrefixVerdictRecord | null {
    if (typeof raw !== 'string' || raw === '') return null;
    try {
        const parsed = JSON.parse(raw) as { kind?: unknown; reason?: unknown; text?: unknown };
        if (parsed.kind !== 'append' && parsed.kind !== 'known-reset' && parsed.kind !== 'unexpected') return null;
        return {
            kind: parsed.kind,
            ...(typeof parsed.reason === 'string' ? { reason: parsed.reason } : {}),
            ...(typeof parsed.text === 'string' ? { text: parsed.text } : {}),
        };
    } catch {
        return null;
    }
}

/** 有预检判定时直接按它归因（u11）：append → 服务商侧；known-reset → 已知换段；unexpected → 我们破坏缓存 */
export function attributeOfVerdict(kind: 'hit' | 'partial' | 'miss', verdict: PrefixVerdictRecord): CostAttr {
    if (kind === 'hit') return 'hit';
    if (verdict.kind === 'append') return 'provider';
    if (verdict.kind === 'known-reset') return 'known-reset';
    return 'self';
}

export function kindOf(hitRatio: number): 'hit' | 'partial' | 'miss' {
    if (hitRatio >= 0.8) return 'hit';
    if (hitRatio >= 0.3) return 'partial';
    return 'miss';
}

// ---------- 读盘 ----------

interface IdxEntry {
    readonly at: number;
    readonly turnId: string;
    readonly seq: number;
    readonly start: number;
    readonly end: number;
    readonly day: string;
}

interface DbRow {
    readonly id: number;
    readonly chat_id: string;
    readonly bot_id: string;
    readonly turn: number;
    readonly turn_id: string;
    readonly step: number;
    readonly kind: string | null;
    readonly model_key: string | null;
    /** B1（迁移 155）：模型账号稳定身份；老库 / 旧行可为 NULL 或缺列 */
    readonly account_id?: string | null;
    readonly input_tokens: number;
    readonly output_tokens: number;
    readonly cache_read_tokens: number | null;
    readonly cache_write_tokens: number | null;
    readonly cost: number;
    readonly duration_ms: number | null;
    readonly status: string | null;
    readonly finish_reason: string | null;
    readonly at: number;
    /** 请求起始时刻（迁移 158 加的列；老库 / 老 fixture 可能没有这一列或为 NULL） */
    readonly started_at?: number | null;
    readonly app_version?: string | null;
    /** 整请求摘要的预检判定（u11）：JSON `{kind, reason?, text}`；旧行为 NULL */
    readonly prefix_verdict?: string | null;
}

function parseModelKey(modelKey: string | null): { account: string; provider: string; model: string } {
    const s = modelKey ?? '';
    const at = s.indexOf('@');
    const account = at >= 0 ? s.slice(0, at) : '';
    const rest = at >= 0 ? s.slice(at + 1) : s;
    const slash = rest.indexOf('/');
    const provider = slash >= 0 ? rest.slice(0, slash) : rest;
    const model = slash >= 0 ? rest.slice(slash + 1) : '';
    return { account, provider, model };
}

class ManifestStore {
    private readonly idxByTurn = new Map<string, IdxEntry[]>();
    private readonly handles = new Map<string, Awaited<ReturnType<typeof open>>>();
    private readonly pathByDay = new Map<string, string>();

    constructor(
        private readonly home: string,
        turnIds: ReadonlySet<string>,
    ) {
        this.turnIds = turnIds;
    }

    private readonly turnIds: ReadonlySet<string>;

    async loadIndex(): Promise<void> {
        const dir = join(this.home, 'content', 'requests');
        const names = await readdir(dir).catch(() => [] as string[]);
        for (const name of names) {
            const match = /^(\d{4}-\d{2}-\d{2})\.idx\.jsonl$/.exec(name);
            if (match === null) continue;
            const day = match[1] as string;
            const text = await readFile(join(dir, name), 'utf8').catch(() => '');
            for (const line of text.split('\n')) {
                if (line.trim() === '') continue;
                try {
                    const j = JSON.parse(line) as { turnId?: string; at?: number; seq?: number; start?: number; end?: number };
                    if (j.turnId === undefined || !this.turnIds.has(j.turnId)) continue;
                    let arr = this.idxByTurn.get(j.turnId);
                    if (arr === undefined) this.idxByTurn.set(j.turnId, (arr = []));
                    arr.push({
                        at: Number(j.at ?? 0),
                        turnId: j.turnId,
                        seq: Number(j.seq ?? 0),
                        start: Number(j.start ?? 0),
                        end: Number(j.end ?? 0),
                        day,
                    });
                } catch {
                    /* 坏行跳过 */
                }
            }
            this.pathByDay.set(day, join(dir, `${day}.jsonl.zst`));
        }
        for (const arr of this.idxByTurn.values()) arr.sort((a, b) => a.at - b.at || a.seq - b.seq);
    }

    /** 给一条请求找最近的 manifest（turnId 相同 + |at 差| ≤ 60s），读出摘要；找不到 = null */
    async summaryAt(turnId: string, at: number): Promise<ManifestSummary | null> {
        const cands = this.idxByTurn.get(turnId);
        if (cands === undefined || cands.length === 0) return null;
        let best: IdxEntry | null = null;
        let bestDiff = Infinity;
        for (const c of cands) {
            const d = Math.abs(c.at - at);
            if (d < bestDiff) {
                bestDiff = d;
                best = c;
            }
        }
        if (best === null || bestDiff > 60_000) return null;
        const text = await this.frameText(best);
        if (text === null) return null;
        try {
            const raw = JSON.parse(text) as { segments?: RawSegment[] };
            return summarizeSegments(raw.segments ?? []);
        } catch {
            return null;
        }
    }

    private async frameText(entry: IdxEntry): Promise<string | null> {
        const path = this.pathByDay.get(entry.day);
        if (path === undefined) return null;
        try {
            let handle = this.handles.get(entry.day);
            if (handle === undefined) {
                handle = await open(path, 'r');
                this.handles.set(entry.day, handle);
            }
            const len = Math.max(0, entry.end - entry.start);
            const buf = Buffer.alloc(len);
            const { bytesRead } = await handle.read(buf, 0, len, entry.start);
            if (bytesRead !== len) return null;
            const out = decompressZstdFrame(buf, { start: 0, end: len });
            return out.toString('utf8');
        } catch {
            return null;
        }
    }

    async close(): Promise<void> {
        for (const handle of this.handles.values()) await handle.close().catch(() => undefined);
        this.handles.clear();
    }
}

// ---------- 主入口 ----------

const cache = new Map<string, { signature: string; data: CostAnalysis }>();

/**
 * manifest 摘要跨调用记忆（`turnId\0startedAt` → 摘要）。
 *
 * 为什么不能只在一次 readCostAnalysis 里缓存：新请求一落库签名就变 → 整份重算，
 * 历史未命中行会再把 manifest 帧全读一遍（总统计越用越慢的根因之一）。manifest 帧写完即不可变，
 * 按 (turnId, 起始时刻) 记忆是安全的；有上限防无界增长。
 */
const summaryMemo = new Map<string, ManifestSummary>();
const SUMMARY_MEMO_LIMIT = 20_000;

function memoSet(key: string, value: ManifestSummary): void {
    if (summaryMemo.size >= SUMMARY_MEMO_LIMIT) {
        const first = summaryMemo.keys().next().value;
        if (first !== undefined) summaryMemo.delete(first);
    }
    summaryMemo.set(key, value);
}

export function clearCostAnalysisCache(): void {
    cache.clear();
    summaryMemo.clear();
}

/** 请求起始时刻：优先 started_at，老行用 at - duration_ms 近似（标 estimated） */
function requestStartedAtOf(row: Pick<DbRow, 'at' | 'duration_ms' | 'started_at'>): {
    startedAt: number;
    estimated: boolean;
} {
    if (typeof row.started_at === 'number' && Number.isFinite(row.started_at)) {
        return { startedAt: row.started_at, estimated: false };
    }
    return { startedAt: Math.max(0, Number(row.at) - Number(row.duration_ms ?? 0)), estimated: true };
}

export async function readCostAnalysis(options: CostAnalysisOptions): Promise<CostAnalysis> {
    const { db, home, scope } = options;
    const chatId = scope === 'chat' ? (options.chatId ?? '') : '';
    if (scope === 'chat' && chatId === '') throw new Error('scope=chat 需要 chatId', { cause: { code: 'cost-analysis/chat-required' } });

    const sigRow = (await (scope === 'chat'
        ? db
              .prepare('SELECT COUNT(*) AS n, COALESCE(MAX(id), 0) AS m FROM agent_turn_requests WHERE cost IS NOT NULL AND chat_id = ?')
              .get(chatId)
        : db.prepare('SELECT COUNT(*) AS n, COALESCE(MAX(id), 0) AS m FROM agent_turn_requests WHERE cost IS NOT NULL').get())) as {
        n: number;
        m: number;
    };
    // 压缩结算行也要进签名：一次压缩落地后即使没有新请求，切段结果也变了（压完换段）
    let compactionSig = '0:0';
    try {
        const cs = (await (scope === 'chat'
            ? db
                  .prepare('SELECT COUNT(*) AS n, COALESCE(MAX(id), 0) AS m FROM agent_context_compactions WHERE chat_id = ?')
                  .get(chatId)
            : db.prepare('SELECT COUNT(*) AS n, COALESCE(MAX(id), 0) AS m FROM agent_context_compactions').get())) as {
            n: number;
            m: number;
        };
        compactionSig = `${String(cs.n)}:${String(cs.m)}`;
    } catch {
        /* 旧库 / 单测 fixture 没这张表：按无压缩签名 */
    }
    // appVersion / buildCommit 不进签名的话，换了版本还拿旧缓存（currentVersion 会不对）
    const signature = `${String(sigRow.n)}:${String(sigRow.m)}:${compactionSig}:${options.appVersion ?? ''}:${options.buildCommit ?? ''}`;
    const env: NodeJS.ProcessEnv =
        options.modelConfigPath === undefined
            ? (options.env ?? process.env)
            : { ...(options.env ?? process.env), DIY_MODEL_CONFIG: options.modelConfigPath };
    const ratesCache = new Map<string, ReturnType<typeof modelRatesOf>>();
    const ratesOf = (modelKey: string | null): ReturnType<typeof modelRatesOf> => {
        if (modelKey === null) return undefined;
        if (!ratesCache.has(modelKey)) ratesCache.set(modelKey, modelRatesOf(modelKey, env));
        return ratesCache.get(modelKey);
    };

    const cacheKey = `${scope}:${chatId}`;
    const hit = cache.get(cacheKey);
    if (hit !== undefined && hit.signature === signature) {
        return options.backtestFilter === undefined
            ? hit.data
            : { ...hit.data, backtest: backtestOf(hit.data.requests, options, ratesOf) };
    }

    // 老 fixture / 旧库可能缺列（prefix_verdict 是迁移 138、account_id 是迁移 155）：
    // 没这列就只读旧列（归因退回 manifest 自算；账号身份退回 model_key 快照解析）
    // ⚠️ `db` 可能是异步端口（store.db = AsyncDbWriter）—— `.all()` 返回 Promise，必须 await（见 await-required 规范）
    const columns = await (async (): Promise<Set<string>> => {
        try {
            const cols = (await db.prepare('PRAGMA table_info(agent_turn_requests)').all()) as Array<{ name?: unknown }>;
            return new Set(cols.map((col) => String(col.name ?? '')));
        } catch {
            return new Set<string>();
        }
    })();
    const verdictColumn = columns.has('prefix_verdict') ? ', prefix_verdict' : '';
    const accountColumn = columns.has('account_id') ? ', account_id' : '';
    const startedColumn = columns.has('started_at') ? ', started_at' : '';
    const extraColumns = `${accountColumn}${verdictColumn}${startedColumn}`;
    const rows = (await (scope === 'chat'
        ? db
              .prepare(
                  'SELECT id, chat_id, bot_id, turn, turn_id, step, kind, model_key, input_tokens, output_tokens, ' +
                      `cache_read_tokens, cache_write_tokens, cost, duration_ms, status, finish_reason, at, app_version${extraColumns} ` +
                      'FROM agent_turn_requests WHERE cost IS NOT NULL AND chat_id = ? ORDER BY chat_id, at, id',
              )
              .all(chatId)
        : db
              .prepare(
                  'SELECT id, chat_id, bot_id, turn, turn_id, step, kind, model_key, input_tokens, output_tokens, ' +
                      `cache_read_tokens, cache_write_tokens, cost, duration_ms, status, finish_reason, at, app_version${extraColumns} ` +
                      'FROM agent_turn_requests WHERE cost IS NOT NULL ORDER BY chat_id, at, id',
              )
              .all())) as unknown as DbRow[];

    const store = new ManifestStore(home, new Set(rows.map((r) => r.turn_id)));
    await store.loadIndex();

    // 换段记录（known reset）读自 `agent_session_state.context_state.resets`（按 bot 分组）
    const resetsByBot = new Map<string, readonly ResetRecord[]>();
    try {
        const stateRows = (await db
            .prepare('SELECT bot_id, context_state FROM agent_session_state WHERE context_state IS NOT NULL')
            .all()) as Array<{ bot_id: string; context_state: string }>;
        for (const stateRow of stateRows) {
            try {
                const parsed = JSON.parse(stateRow.context_state) as { resets?: unknown };
                if (Array.isArray(parsed.resets)) {
                    resetsByBot.set(stateRow.bot_id, parsed.resets as ResetRecord[]);
                }
            } catch {
                /* 坏 JSON 当无记录 */
            }
        }
    } catch {
        /* 单测的老库可能没这张表：当无记录 */
    }

    // 摘要按 row id 缓存：未命中的行要它自己和前一条的
    const summaryCache = new Map<number, ManifestSummary | null>();
    const summaryOf = async (row: DbRow): Promise<ManifestSummary | null> => {
        const existing = summaryCache.get(row.id);
        if (existing !== undefined) return existing;
        // manifest 的 `at` 是请求**开始**（写请求体时），而 DB 的 `at` 是响应**结束**。
        // 以前直接拿 `row.at` 配最近帧：长耗时请求会被下一请求的 manifest 吸走（2026-12-20 20413 实际
        // 配到了同轮 step1 的 seq2，而不是自己的 seq1）。现在优先用 started_at，老行回退 at - duration_ms。
        const startAt = requestStartedAtOf(row).startedAt;
        const memoKey = `${row.turn_id}\u0000${String(startAt)}`;
        const memo = summaryMemo.get(memoKey);
        if (memo !== undefined) {
            summaryCache.set(row.id, memo);
            return memo;
        }
        const value = await store.summaryAt(row.turn_id, startAt);
        if (value !== null) memoSet(memoKey, value);
        summaryCache.set(row.id, value);
        return value;
    };

    const requests: CostRequest[] = [];
    /** 每个 bot 的上一条：row + 它的起始时刻（间隔口径用「起始−起始」，不用结束 at） */
    const prevByBot = new Map<string, { row: DbRow; startedAt: number }>();
    /** 已用过的换段记录（`bot\0at\0kind`）—— 同一条 reset 只归一次（不重复匹配多条非 append 行） */
    const usedResets = new Set<string>();
    for (const row of rows) {
        // 同一 bot 的上一行才是可比的上一条（同房间可能多个 bot 交错，拿别的 bot 的 manifest 比会误判）
        const prevEntry = prevByBot.get(row.bot_id) ?? null;
        const prevRow = prevEntry === null ? null : prevEntry.row;
        const { startedAt, estimated: startedAtEstimated } = requestStartedAtOf(row);
        const inputTokens = Number(row.input_tokens ?? 0);
        const outputTokens = Number(row.output_tokens ?? 0);
        const cacheReadTokens = Number(row.cache_read_tokens ?? 0);
        const cacheWriteTokens = Number(row.cache_write_tokens ?? 0);
        const cost = Number(row.cost ?? 0);
        const hitRatio = inputTokens > 0 ? cacheReadTokens / inputTokens : 0;
        const kind = kindOf(hitRatio);

        // 整请求摘要的预检判定（u11）：有它就直接用它，不再拿 manifest 另算一套
        const verdict = parsePrefixVerdict(row.prefix_verdict);
        let cmp: ManifestCompare | null = null;
        if (verdict === null && kind !== 'hit' && prevRow !== null) {
            const cur = await summaryOf(row);
            if (cur !== null) {
                const prev = await summaryOf(prevRow);
                if (prev !== null) cmp = compareManifests(prev, cur);
            }
        }
        /*
         * 已知换段（known reset）：只在该行与上一条之间的时间窗里找（换段发生在这一请求**开始**之前）；
         * 窗口取 [prev.at - 1s, startedAt + 1s]（prev.at 是上一条完成时刻；本次起始用 started_at）。
         */
        const resets = resetsByBot.get(row.bot_id) ?? [];
        const resetWindowStart = (prevRow?.at ?? startedAt) - 1_000;
        // 时间窗内**最后一条**还没被消费的换段（reset 发生在该请求之前）；
        // 旧实现 `find()` 拿最早的、且同一条 reset 能被多条非 append 行重复匹配（窗口边缘重叠）
        const matchedReset =
            cmp !== null && cmp.state !== 'append'
                ? resets
                      .filter(
                          (r) =>
                              r.at >= resetWindowStart &&
                              r.at <= startedAt + 1_000 &&
                              !usedResets.has(`${row.bot_id}\u0000${String(r.at)}\u0000${r.kind}`),
                      )
                      .at(-1)
                : undefined;
        if (matchedReset !== undefined) {
            usedResets.add(`${row.bot_id}\u0000${String(matchedReset.at)}\u0000${matchedReset.kind}`);
        }
        const knownResetKind = matchedReset === undefined ? null : `${matchedReset.kind}${matchedReset.detail === undefined ? '' : ` · ${matchedReset.detail}`}`;
        const attr =
            verdict === null
                ? attributeOf(kind, kind === 'hit' || prevRow === null ? null : cmp, knownResetKind)
                : attributeOfVerdict(kind, verdict);

        // 命中本该花多少：按模型价目、把输入全算成 cacheRead（同口径成本，峰谷倍率按当时时刻）
        // 时刻用 row.at（落账时刻）—— 与实际 cost 的计价时刻（usage 回调里的 Date.now()）同一口径，
        // 别拿 startedAt 算峰谷倍率，否则 hitCost 与 cost 跨峰谷边界时会拿来两个倍率。
        const rates = ratesOf(row.model_key);
        let hitCost: number | null = null;
        if (rates?.cost !== undefined) {
            const ctx = {
                providerId: rates.providerId,
                modelId: rates.modelId,
                at: new Date(row.at),
            };
            const computed = options.pricing.costOf(
                rates.cost,
                {
                    inputTokens,
                    outputTokens,
                    cacheReadTokens: inputTokens,
                    cacheWriteTokens: 0,
                },
                ctx,
            );
            hitCost = computed === undefined ? null : computed;
        }
        const wasted = hitCost === null ? null : Math.max(0, cost - hitCost);

        const { account, provider, model } = parseModelKey(row.model_key);
        const accountId =
            typeof row.account_id === 'string' && row.account_id !== '' ? row.account_id : undefined;
        // 间隔口径（#272）：同一 bot 本次**请求起始** − 上次**请求起始**（不是 at−at：那会被本次耗时拉长）
        const gapMin = prevEntry === null ? null : (startedAt - prevEntry.startedAt) / 60_000;
        requests.push({
            id: row.id,
            chatId: row.chat_id,
            botId: row.bot_id ?? '',
            turn: row.turn,
            turnId: row.turn_id,
            step: row.step,
            kind: row.kind === 'vision' ? 'vision' : row.kind === 'summary' ? 'summary' : 'main',
            modelKey: row.model_key,
            account,
            ...(accountId === undefined ? {} : { accountId }),
            provider,
            model,
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheWriteTokens,
            cost,
            durationMs: Number(row.duration_ms ?? 0),
            status: row.status ?? '',
            finishReason: row.finish_reason ?? '',
            at: row.at,
            startedAt,
            ...(startedAtEstimated ? { startedAtEstimated: true } : {}),
            hitRatio,
            attr,
            ...(attr === 'known-reset' ? { knownReset: knownResetKind ?? verdict?.reason ?? 'known-reset' } : {}),
            ...(attr === 'known-reset' && matchedReset !== undefined ? { knownResetKind: matchedReset.kind } : {}),
            ...(typeof row.app_version === 'string' && row.app_version !== '' ? { appVersion: row.app_version } : {}),
            cmpState: verdict !== null ? verdict.kind : (cmp?.state ?? (kind === 'hit' ? 'hit' : 'unknown')),
            diffText: verdict !== null ? (verdict.text ?? '') : diffTextOf(cmp),
            gapMin: gapMin === null ? null : Math.round(gapMin * 1000) / 1000,
            sameTurn: prevRow !== null && prevRow.turn_id === row.turn_id,
            appended: cmp?.appended ?? null,
            prevLen: cmp?.prevLen ?? null,
            hitCost,
            wasted,
        });
        prevByBot.set(row.bot_id, { row, startedAt });
    }
    await store.close();

    // 房间名：任务 `#号 标题` / 项目名（与 demo 同口径）
    const nameById = new Map<string, string>();
    try {
        for (const r of (await db.prepare('SELECT id, number, title FROM work_works').all()) as Array<{
            id: string;
            number: number;
            title: string;
        }>) {
            nameById.set(String(r.id), `#${String(r.number)} ${r.title}`);
        }
    } catch {
        /* 空库 / 单测里没有任务表：名字退回 id */
    }
    try {
        for (const r of (await db.prepare('SELECT id, name FROM work_projects').all()) as Array<{
            id: string;
            name: string;
        }>) {
            if (typeof r.id === 'string' && typeof r.name === 'string') nameById.set(r.id, r.name);
        }
    } catch {
        /* 同上 */
    }
    const chats: Array<{ id: string; name: string }> = [];
    const seenChat = new Set<string>();
    for (const req of requests) {
        if (seenChat.has(req.chatId)) continue;
        seenChat.add(req.chatId);
        chats.push({ id: req.chatId, name: nameById.get(req.chatId) ?? req.chatId });
    }

    const byVersion = aggregateByVersion(
        requests,
        options.appVersion === undefined ? {} : { currentVersion: options.appVersion },
    );
    // 上下文段维度（cost-by-context）：拿已读好的请求 + 压缩结算行切段
    let compactions: ContextCompactionRow[] = [];
    try {
        const compRows = (await (scope === 'chat'
            ? db
                  .prepare(
                      `SELECT ${CONTEXT_COMPACTION_COLUMNS} FROM agent_context_compactions WHERE chat_id = ? ORDER BY at, id`,
                  )
                  .all(chatId)
            : db
                  .prepare(`SELECT ${CONTEXT_COMPACTION_COLUMNS} FROM agent_context_compactions ORDER BY at, id`)
                  .all())) as Array<Record<string, unknown>>;
        compactions = compRows.map(parseContextCompactionRow);
    } catch {
        /* 旧库 / 单测 fixture 没这张表：按无压缩（每 (chat, bot) 一段） */
        compactions = [];
    }
    const byContext: ContextSegment[] = segmentRequestsByContext(
        requests.map((r) => ({
            chatId: r.chatId,
            botId: r.botId,
            at: r.at,
            cost: r.cost,
            inputTokens: r.inputTokens,
            outputTokens: r.outputTokens,
            cacheReadTokens: r.cacheReadTokens,
            cacheWriteTokens: r.cacheWriteTokens,
        })),
        compactions,
    );

    const backtest = simulateCompactionBacktest(requests, { pricing: options.pricing, ratesOf });
    const data: CostAnalysis = {
        generatedAt: Date.now(),
        scope,
        chatId: scope === 'chat' ? chatId : null,
        chats,
        requests,
        byVersion,
        byContext,
        ...(options.appVersion === undefined ? {} : { currentVersion: options.appVersion }),
        ...(options.buildCommit === undefined ? {} : { currentCommit: options.buildCommit }),
        backtest,
    };
    cache.set(cacheKey, { signature, data });
    return options.backtestFilter === undefined ? data : { ...data, backtest: backtestOf(requests, options, ratesOf) };
}

/** 回测的请求筛选（时间窗 / 供应商 / 模型 / 版本）—— 纯函数，可单测 */
export function filterBacktestRequests(
    requests: readonly CostRequest[],
    f: NonNullable<CostAnalysisOptions['backtestFilter']>,
): CostRequest[] {
    return requests.filter((r) => {
        if (f.from !== undefined && r.at < f.from) return false;
        if (f.to !== undefined && r.at > f.to) return false;
        if (f.provider !== undefined && r.provider !== f.provider) return false;
        if (f.model !== undefined && r.modelKey !== f.model) return false;
        if (f.version !== undefined) {
            const key = r.appVersion === undefined || r.appVersion === '' ? '__none' : r.appVersion;
            if (key !== f.version) return false;
        }
        return true;
    });
}

/** 回测（按 backtestFilter 筛请求后重放虚拟策略） */
function backtestOf(
    requests: readonly CostRequest[],
    options: CostAnalysisOptions,
    ratesOf: (modelKey: string | null) => ReturnType<typeof modelRatesOf>,
): CompactionBacktest {
    const f = options.backtestFilter;
    const list = f === undefined ? requests : filterBacktestRequests(requests, f);
    return simulateCompactionBacktest(list, { pricing: options.pricing, ratesOf });
}
