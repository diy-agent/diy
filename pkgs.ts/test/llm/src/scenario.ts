// scenario.ts —— 「故障场景」的唯一契约：类型、解析、匹配、预算。
//
// 为什么真源放在测试包里：自动测试要造 HTTP 级故障（首包静默 / 断流 / EPIPE / 429 / 空响应），
// 而 dev 那边的手工实验也要造同一批东西。两边各写一份的下场是可预期的 —— 一边按字节算、
// 一边按帧算，同一句「吐 5 块断流」在两边行为不同，回归就白写了。
//
// 所以：**契约在这里（纯函数、无 IO、CI 可跑）**，执行器有两个 ——
//   · `fault-fetch.ts`：进程内包一层 fetch（单测 / 意图测试用，不占端口）
//   · dev 仓的 chaos 代理：跨进程（真实例 / 手工实验 / 录 case 用）
// 两个执行器都只认这份场景，不许自带私货。

/** 一次注入的动作（与代理那边的剧本一一对应） */
export type FaultAction =
    /** 读请求体之前就掐连接 ⇒ 客户端拿到 `EPIPE` / `ECONNRESET`（请求没送达） */
    | { kind: 'epipe' }
    /** 拖这么久才给响应头（首包长尾） */
    | { kind: 'headers-delay'; ms: number }
    /** 吐够 N 个 SSE 帧后断流 */
    | { kind: 'mid-stream-reset'; afterFrames: number }
    /** 直接回一个 HTTP 错误（429 / 500 / 401 …） */
    | { kind: 'status'; status: number }
    /** 200 但一个字节都不给（空响应） */
    | { kind: 'empty' }
    /** 帧与帧之间拖这么久（流的「吐着吐着哑了」） */
    | { kind: 'slow-chunks'; betweenMs: number };

/** 只对满足条件的请求生效（缺省 = 全中） */
export interface ScenarioMatch {
    /** provider 的会话路由键（diy2 是 `x-opencode-session`，值 = bot id） */
    readonly session?: string;
    /** 请求体里的 `model` */
    readonly model?: string;
    /** URL 路径子串（如 `/chat/completions`） */
    readonly path?: string;
    /** 每 N 个请求命中一次（缺省每个都命中） */
    readonly everyNth?: number;
}

/** 自动失效：防「开了注入忘了关」，也防测试里一个场景泄漏到别的用例 */
export interface ScenarioBudget {
    /** 最多命中多少次 */
    readonly maxHits?: number;
    /** 从第一次命中起多久后失效（毫秒） */
    readonly ttlMs?: number;
}

export interface Scenario {
    readonly name: string;
    readonly action: FaultAction;
    readonly match?: ScenarioMatch;
    readonly budget?: ScenarioBudget;
}

/** 一次请求的画像（匹配与预算都基于它） */
export interface RequestContext {
    readonly url: string;
    readonly session?: string;
    readonly model?: string;
    /** 第几个请求（0 基），用于 `everyNth` */
    readonly index: number;
    /** 当前时刻（毫秒），用于 `ttlMs` */
    readonly at: number;
}

const DURATION = /^(\d+(?:\.\d+)?)(ms|s)?$/i;
const FAULT = /^(epipe|headers-delay|mid-stream-reset|status|empty|slow-chunks)(?:[=@](.+))?$/;

/** `120s` / `250ms` / `120000` → 毫秒 */
export function parseDuration(text: string): number | undefined {
    const m = DURATION.exec(text.trim());
    if (m === null) return undefined;
    const value = Number(m[1]);
    if (!Number.isFinite(value) || value < 0) return undefined;
    return m[2]?.toLowerCase() === 's' ? Math.round(value * 1000) : Math.round(value);
}

/**
 * 一行字 → 动作。认不出来返回 `undefined`（调用方决定是报错还是忽略）。
 *
 * 形状与 dev 仓的手工工具**逐字相同**：`epipe` / `headers-delay=120s` /
 * `mid-stream-reset@5` / `status=429` / `empty` / `slow-chunks=800ms`。
 */
export function parseFault(raw: string): FaultAction | undefined {
    const m = FAULT.exec(raw.trim());
    if (m === null) return undefined;
    const [, kind, arg] = m;
    if (kind === 'epipe') return { kind: 'epipe' };
    if (kind === 'empty') return { kind: 'empty' };
    if (arg === undefined) return undefined;
    if (kind === 'status') {
        const status = Number(arg);
        return Number.isInteger(status) && status >= 400 && status <= 599 ? { kind: 'status', status } : undefined;
    }
    if (kind === 'headers-delay') {
        const ms = parseDuration(arg);
        return ms === undefined ? undefined : { kind: 'headers-delay', ms };
    }
    if (kind === 'slow-chunks') {
        const betweenMs = parseDuration(arg);
        return betweenMs === undefined ? undefined : { kind: 'slow-chunks', betweenMs };
    }
    const frames = Number(arg);
    return Number.isFinite(frames) && frames >= 1 ? { kind: 'mid-stream-reset', afterFrames: Math.floor(frames) } : undefined;
}

/** 人话（日志、面板、测试失败信息都用它） */
export function describeFault(action: FaultAction): string {
    switch (action.kind) {
        case 'epipe':
            return '掐连接（请求没送达）';
        case 'headers-delay':
            return `响应头延迟 ${String(action.ms)}ms`;
        case 'mid-stream-reset':
            return `吐 ${String(action.afterFrames)} 帧后断流`;
        case 'status':
            return `直接回 HTTP ${String(action.status)}`;
        case 'empty':
            return '回一个空响应体';
        case 'slow-chunks':
            return `帧之间拖 ${String(action.betweenMs)}ms`;
    }
}

/** 场景的人话：`偶发断流｜吐 5 帧后断流｜session=abc` */
export function describeScenario(scenario: Scenario): string {
    const cond = [
        scenario.match?.session === undefined ? undefined : `session=${scenario.match.session}`,
        scenario.match?.model === undefined ? undefined : `model=${scenario.match.model}`,
        scenario.match?.everyNth === undefined ? undefined : `每 ${String(scenario.match.everyNth)} 个`,
    ].filter((item): item is string => item !== undefined);
    const budget = [
        scenario.budget?.maxHits === undefined ? undefined : `最多 ${String(scenario.budget.maxHits)} 次`,
        scenario.budget?.ttlMs === undefined ? undefined : `${String(Math.round(scenario.budget.ttlMs / 1000))}s 后失效`,
    ].filter((item): item is string => item !== undefined);
    return [scenario.name, describeFault(scenario.action), ...cond, ...budget].join('｜');
}

/**
 * 这个请求命中吗？（不含预算 —— 预算是有状态的，见 `ScenarioRunner`）
 *
 * 判定顺序固定：路径 → 会话 → 模型 → 序号。**先判便宜的、再判需要解析的**；
 * 任何一条不满足就返回 false（宁可少注入，也别误伤别的请求）。
 */
export function matchesScenario(scenario: Scenario, context: RequestContext): boolean {
    const match = scenario.match;
    if (match === undefined) return true;
    if (match.path !== undefined && !context.url.includes(match.path)) return false;
    if (match.session !== undefined && context.session !== match.session) return false;
    if (match.model !== undefined && context.model !== match.model) return false;
    if (match.everyNth !== undefined && match.everyNth > 1 && context.index % match.everyNth !== 0) return false;
    return true;
}

/**
 * 带状态的「场景 → 这次请求要不要坏」。
 *
 * 预算的两条语义（两条都会**自动失效**，这是刻意的：忘了关注入是最常见的人为事故）：
 *   · `maxHits`：命中够次数就不再坏；
 *   · `ttlMs`：从**第一次命中**起计时（不是从创建起 —— 否则场景在还没被用到时就过期了）。
 */
export class ScenarioRunner {
    private hits = 0;
    private firstHitAt: number | undefined;

    constructor(
        private readonly scenarios: readonly Scenario[],
        private readonly now: () => number = Date.now,
    ) {}

    /** 这次该返回哪个动作（没有 = 放行） */
    next(context: RequestContext): FaultAction | undefined {
        for (const scenario of this.scenarios) {
            if (!matchesScenario(scenario, context)) continue;
            if (this.exhausted(scenario, context.at)) continue;
            this.hits += 1;
            this.firstHitAt ??= context.at;
            return scenario.action;
        }
        return undefined;
    }

    /** 到目前为止命中了几次（测试与面板都要显示「还剩几次」） */
    get hitCount(): number {
        return this.hits;
    }

    /** 手动清零（测试的 beforeEach / 面板的 off） */
    reset(): void {
        this.hits = 0;
        this.firstHitAt = undefined;
    }

    private exhausted(scenario: Scenario, at: number): boolean {
        const budget = scenario.budget;
        if (budget === undefined) return false;
        if (budget.maxHits !== undefined && this.hits >= budget.maxHits) return true;
        if (budget.ttlMs !== undefined && this.firstHitAt !== undefined && at - this.firstHitAt >= budget.ttlMs) return true;
        // `now` 不用在这里：预算以**请求上下文的时间**为准（回放/假时钟下也一致）
        void this.now;
        return false;
    }
}
