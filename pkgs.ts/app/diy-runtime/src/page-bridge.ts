// page-bridge.ts —— 服务端「页面桥」：按需向浏览器下发页面命令（取页面快照 / 指路高亮 / 真操作）。
//
// 与页面侧 `usePageBridge`（@diy-agent/agent-ui）配对（长轮询，不依赖 CDP / Playwright）：
//   ① 页面循环 GET poll?caps=…&tabId=…&visible=0|1 → 领一条它能处理的命令 {id, method, params}；
//   ② 服务端 tool 调 snapshot() / guide() / act() → 挂一条命令（有兼容页面试着等就立刻回给它）；
//   ③ 页面执行完 → POST reply {requestId, result}；
//   ④ 服务端把 result resolve 给 tool。页面不在 / 已关 → 超时并说清楚。
//
// 命令与能力（caps，页面在 poll 里自报；没报 = 不领任何命令——旧版页面不会抢它不认识的命令）：
//   · a11y.snapshot ← snapshot —— 页面用 @smidge/sightline 取 a11y 大纲（role / 名称 / 状态 / [ref=eN]）
//   · page.guide    ← guide    —— 页面用 driver.js 高亮 + 气泡（单步 / 多步 tour）
//   · page.act      ← act      —— 页面按稳定目标（agentId / role+name+within / text / ref）执行 click / input / select；
//                                旧 `index`（快照编号）保留兼容；scroll 按屏
//   · cap.list / cap.call ← capabilities / callCapability —— 页面 CapabilityRegistry：列能力 / 调能力（确认在页面里弹）
//   · page.eval       ← evalPage —— opt-in 的浏览器内 JS（Playwright evaluate 形状）：
//                                页面自报 `eval` 能力（页面助手标题栏/头像开关开）才发；页面内先确认，
//                                执行后回 JSON 结果（有结果预算）；开关没报时 evalPage 快速报「开关未开启」
//
// 多标签页：页面在 poll 里带 tabId + visible（document.visibilityState）。**只把命令发给前台可见的
// 那个标签页**（最近一次 visible=1 的 poll 的 tabId = 活跃 tab）；后台标签 / 旧版本页面不领命令。
// 批 10 踩过「命令被旧页抢走」的坑（caps 协商 + 活跃 tab 一起兜住）。

import { randomUUID } from 'node:crypto';

import { PAGE_EVAL_LIMITS } from '@diy-agent/protocol';

/**
 * 单条页面命令的缺省等待（毫秒）：**至少覆盖一个轮询周期（10s）+ 余量**。
 * 2026-12-23 实测教训：工具超时 8s < 页面轮询 10s，标签页切回前台时还挂在（visible=0）的旧 poll 上 →
 * 命令排在队里 8s 就报「页面没有响应」，页面明明就在眼前。
 */
export const PAGE_COMMAND_TIMEOUT_MS = 12_000;

/** 标签页多久没来 poll 视为已断开（轮询周期 10s 的 2.5 倍，留出网络抖动余量） */
const TAB_STALE_MS = 25_000;

/** 同时在途（已下发未回包 + 排队）的命令上限 */
const MAX_IN_FLIGHT = 32;

export interface PageCommand {
    id: string;
    method: string;
    params: Record<string, unknown>;
}

export interface PageBridgeReply {
    requestId: string;
    result?: unknown;
    error?: string;
}

export interface PageGuideResult {
    found: boolean;
    matched?: string;
    steps?: Array<{ badge: string; found: boolean; matched?: string }>;
}

export interface PageActInput {
    action: 'click' | 'input' | 'select' | 'scroll';
    /** 稳定目标（批 15）：agentId → role+name(+within) → text → ref；不给则用旧 index */
    target?: PageActTarget;
    /** 旧快照编号（兼容；快照换 Sightline 后不再产生编号，建议用 target.ref / target） */
    index?: number;
    /** input：要填的文字 */
    text?: string;
    /** select：选项文字 */
    option?: string;
    /** scroll：true 向下（缺省）/ false 向上 */
    down?: boolean;
    /** scroll：几屏 */
    pages?: number;
}

/** 稳定寻址条件（页面里按 page-target.ts 同一套语义解析） */
export interface PageActTarget {
    agentId?: string;
    role?: string;
    name?: string;
    text?: string;
    /** 观察引用：read_page 快照里的 `[ref=eN]`（短命） */
    ref?: string;
    /** 语境限定（只支持一层） */
    within?: Omit<PageActTarget, 'within'>;
}

export type PageActStatus = 'found' | 'not-found' | 'ambiguous' | 'stale' | 'not-actionable';

export interface PageActResult {
    ok: boolean;
    /** 寻址结果（target 路径给；index / scroll 路径不给） */
    status?: PageActStatus;
    message?: string;
    error?: string;
    /** 命中元素的一句描述（role 「name」(agentId)） */
    matched?: string;
    /** ambiguous：几个候选 */
    ambiguousCount?: number;
}
export interface PageGuideInput {
    /** 单步目标文字 */
    text?: string;
    note?: string;
    /** 多步（长页面）：按顺序 1、2、3… 标多个焦点 */
    steps?: readonly { text: string; note?: string; badge?: string }[];
    /** 多步时从第几步开始（0 起） */
    focus?: number;
}

/** 页面能力清单项（与 agent-ui 的 PageCapabilitySummary 同形状） */
export interface PageCapabilityInfo {
    name: string;
    description: string;
    inputSchema?: Record<string, unknown>;
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
    needsConfirm: boolean;
}

export type PageCapabilityCallStatus = 'ok' | 'confirm-required' | 'denied' | 'error';

export interface PageCapabilityCallInput {
    name: string;
    input?: unknown;
}

export interface PageCapabilityCallResult {
    status: PageCapabilityCallStatus;
    name: string;
    result?: unknown;
    /** confirm-required：页面确认文案 */
    prompt?: string;
    error?: string;
}

/** 页面内 JS 执行入参（opt-in；仅在页面自报 eval 能力时可用 —— 开关在页面助手标题栏 / 头像图标） */
export interface PageEvalInput {
    code: string;
    /** 最多等多久（毫秒；含页面确认与执行；缺省 15s） */
    timeoutMs?: number;
}

export interface PageEvalResult {
    ok: boolean;
    /** 返回值（JSON 可序列化且未超字符预算时） */
    value?: unknown;
    /** 结果超过字符预算 → 只给 preview */
    truncated?: boolean;
    preview?: string;
    /** 截断时原 JSON 的字符数 */
    chars?: number;
    error?: string;
    /** 页面内执行超时（同步死循环无法被中断） */
    timedOut?: boolean;
    /** 用户取消页面确认 */
    denied?: boolean;
    /** 从进入命令到回包的耗时 */
    durationMs?: number;
    /** 脚本内 console 输出（截断后） */
    logs?: string[];
}

export interface PagePollOptions {
    /** 标签页 id（页面生成，同一标签页固定）；缺省 = 不做活跃 tab 过滤 */
    tabId?: string;
    /** 该页此刻是否前台可见（document.visibilityState === 'visible'）；缺省 = true */
    visible?: boolean;
    /** 该页此刻是否有焦点（document.hasFocus()）—— 多窗口都可见时用它选活跃页；缺省 = 沿用上次/ false */
    focused?: boolean;
    /**
     * 距该页最近一次用户交互（点击 / 按键 / 滚轮 / 焦点 / 可见性变化）多久（毫秒，客户端算的相对值）。
     * 为什么还要它（2026-12-24 生产 review）：多个 tab 都报 focused=true（document.hasFocus 不区分），
     * 只靠「谁最近 poll」会随机投到另一个窗口；有了它就优先投给用户最近真动过的那个 tab。
     */
    activeAgoMs?: number;
    /**
     * 客户端断开（标签页关了 / 重载 / effect 被 StrictMode 重跑 abort 了旧的 fetch）：
     * 立刻把这个 waiter 从队列里摘掉，否则下一条命令会发给这个死连接、白等 8s 超时
     * （2026-12-22 实测：lab 里刷新后第一条 act_page/read_page 必报「页面没有响应」）。
     */
    signal?: AbortSignal;
}

export interface PageA11yBridge {
    /** 页面长轮询：领一条自己能处理的命令（caps 是页面自报的能力：snapshot / guide / act）或超时（null） */
    poll(timeoutMs: number, caps?: readonly string[], opts?: PagePollOptions): Promise<PageCommand | null>;
    /** 页面回包（result 或 error）；requestId 不认识（已超时 / 重复）返回 false */
    reply(reply: PageBridgeReply): boolean;
    /** 取一次当前页面快照（超时 / 回包不对抛错） */
    snapshot(timeoutMs?: number): Promise<string>;
    /** 让页面把元素滚动 + 高亮 + 气泡提示（单步 text / 多步 steps + focus） */
    guide(input: PageGuideInput, timeoutMs?: number): Promise<PageGuideResult>;
    /** 让页面执行一个动作（target 稳定寻址；旧 index 兼容；scroll 按屏） */
    act(input: PageActInput, timeoutMs?: number): Promise<PageActResult>;
    /** 列页面注册的业务能力（CapabilityRegistry） */
    capabilities(timeoutMs?: number): Promise<PageCapabilityInfo[]>;
    /** 按名调用页面能力（需确认的能力在页面里弹确认；取消 → denied） */
    callCapability(input: PageCapabilityCallInput, timeoutMs?: number): Promise<PageCapabilityCallResult>;
    /** 取当前页面的语义树快照（workbench page → area → view → view 声明的业务节点；只读） */
    semantics(timeoutMs?: number): Promise<unknown>;
    /** 在页面主世界执行一段 JS（opt-in；页面内先弹确认，结果有字符预算） */
    evalPage(input: PageEvalInput, timeoutMs?: number): Promise<PageEvalResult>;
    /** 当前页面桥状态（诊断用：各标签页的 visible/focused/caps、排队与在途命令、挂着的 poll） */
    status(): PageBridgeStatus;
}

/** 一个标签页在页面桥里的登记状态（每次 poll 都刷新；不再是 poll 发起那一刻的一次性快照） */
export interface PageTabState {
    tabId: string;
    visible: boolean;
    focused: boolean;
    caps: string[];
    /** 最近一次 poll 到达的时间（ms） */
    lastSeenAt: number;
    /** 最近一次用户交互的服务端估算时间（ms；没报过 = 0，退化为按 lastSeenAt 排） */
    lastActiveAt: number;
}

export interface PageBridgeStatus {
    activeTabId?: string;
    tabs: Array<{
        tabId: string;
        visible: boolean;
        focused: boolean;
        caps: string[];
        lastSeenAgoMs: number;
        /** 距最近一次用户交互多久（ms）；页面没报过 = null */
        lastActiveAgoMs: number | null;
        waitingPoll: boolean;
    }>;
    queued: Array<{ method: string; queuedMs: number }>;
    inFlight: Array<{ method: string; deliveredTo?: string; ageMs: number }>;
    waitingPolls: number;
}

/** 未回包超时的原因分类（报错 cause.code = `page-bridge/<code>`） */
export type PageBridgeTimeoutCode =
    | 'no-page'
    | 'page-hidden'
    | 'tab-not-polling'
    | 'capability-missing'
    | 'no-reply'
    | 'too-busy';

interface PendingCommand {
    command: PageCommand;
    createdAt: number;
    /** 是否已交给某个 poll（没交出去 = 还在排队） */
    delivered: boolean;
    deliveredTo?: string;
    deliveredAt?: number;
    timer?: ReturnType<typeof setTimeout>;
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
}

interface PollWaiter {
    caps: readonly string[];
    tabId: string | undefined;
    visible: boolean;
    settle: (command: PageCommand | null) => void;
}

/** 命令需要的能力名（页面在 poll 的 caps 里自报） */
function capabilityOf(method: string): string {
    if (method === 'a11y.snapshot') return 'snapshot';
    if (method === 'page.guide') return 'guide';
    if (method === 'page.act') return 'act';
    if (method === 'cap.list' || method === 'cap.call') return 'cap';
    if (method === 'semantic.snapshot') return 'semantic';
    if (method === 'page.eval') return 'eval';
    return method;
}

const ACT_STATUSES: readonly PageActStatus[] = ['found', 'not-found', 'ambiguous', 'stale', 'not-actionable'];
function isActStatus(value: unknown): value is PageActStatus {
    return typeof value === 'string' && (ACT_STATUSES as readonly string[]).includes(value);
}

/** 从 Error 的 cause 里取 { code, diagnostics, … }（没有则空对象） */
function errorCauseOf(error: unknown): Record<string, unknown> {
    if (!(error instanceof Error)) return {};
    const cause = (error as { cause?: unknown }).cause;
    return cause !== null && typeof cause === 'object' ? (cause as Record<string, unknown>) : {};
}

/** 把 target 里非空白的字段透传给页面（只留约定的 6 个键；within 一层） */
function cleanTarget(target: PageActTarget): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const key of ['agentId', 'role', 'name', 'text', 'ref'] as const) {
        const value = target[key];
        if (typeof value === 'string' && value.trim() !== '') out[key] = value;
    }
    const within = target.within;
    if (within !== undefined) {
        const inner: Record<string, unknown> = {};
        for (const key of ['agentId', 'role', 'name', 'text', 'ref'] as const) {
            const value = within[key];
            if (typeof value === 'string' && value.trim() !== '') inner[key] = value;
        }
        if (Object.keys(inner).length > 0) out['within'] = inner;
    }
    return out;
}

export function createPageA11yBridge(): PageA11yBridge {
    const waiting = new Map<string, PendingCommand>();
    const polls: PollWaiter[] = [];
    const queued: PendingCommand[] = [];
    /** 按标签页登记的当前状态（visible / focused / caps / 最近 poll 时间） */
    const tabs = new Map<string, PageTabState>();
    /** 旧页面（poll 没带 tabId）的最近一次可见 caps —— evalPage 预检用 */
    let legacyVisibleCaps: readonly string[] | undefined;

    const pruneTabs = (now = Date.now()): void => {
        for (const [id, tab] of tabs) {
            if (now - tab.lastSeenAt > TAB_STALE_MS) tabs.delete(id);
        }
    };

    /**
     * 当前活跃标签页：
     *   1. 前台可见里带焦点的优先（多窗口）；
     *   2. 多个都报 focused（生产 4/4 全 true，document.hasFocus 不区分）→ 取用户最近真动过的那个
     *      （lastActiveAt，客户端报的相对时间）；
     *   3. 都没报过交互时间 → 退化为最近一次 poll 的那个。
     */
    const activeTab = (): PageTabState | undefined => {
        pruneTabs();
        const visible = [...tabs.values()].filter((tab) => tab.visible);
        if (visible.length === 0) return undefined;
        const focused = visible.filter((tab) => tab.focused);
        const pool = focused.length > 0 ? focused : visible;
        return pool.reduce((best, tab) => {
            if (tab.lastActiveAt !== best.lastActiveAt) return tab.lastActiveAt > best.lastActiveAt ? tab : best;
            return tab.lastSeenAt >= best.lastSeenAt ? tab : best;
        });
    };

    /** 当前活跃页自报的 caps（evalPage 预检用：没报 eval = 页面开关关着，快速拒掉） */
    const activeCaps = (): readonly string[] | undefined => {
        const active = activeTab();
        return active === undefined ? legacyVisibleCaps : active.caps;
    };

    /** 这个等待者此刻能不能领命令：它的标签页必须前台可见，且是当前活跃页；旧页面（无 tabId）照旧看自己的 visible */
    const deliverable = (waiter: PollWaiter): boolean => {
        if (waiter.tabId === undefined) return waiter.visible;
        const tab = tabs.get(waiter.tabId);
        if (tab === undefined || !tab.visible) return false;
        const active = activeTab();
        return active === undefined || active.tabId === tab.tabId;
    };

    const markDelivered = (entry: PendingCommand, waiter: PollWaiter): void => {
        entry.delivered = true;
        entry.deliveredTo = waiter.tabId;
        entry.deliveredAt = Date.now();
    };

    const waitCapsInclude = (waiter: PollWaiter, method: string): boolean => {
        return waiter.caps.includes(capabilityOf(method));
    };

    /** 从排队的命令里取第一条这个 waiter 能处理的（并记为已送达） */
    const takeQueuedFor = (waiter: PollWaiter): PageCommand | undefined => {
        const index = queued.findIndex((entry) => waitCapsInclude(waiter, entry.command.method));
        if (index < 0) return undefined;
        const [entry] = queued.splice(index, 1);
        if (entry === undefined) return undefined;
        markDelivered(entry, waiter);
        return entry.command;
    };

    const poll = (
        timeoutMs: number,
        caps: readonly string[] = [],
        opts?: PagePollOptions,
    ): Promise<PageCommand | null> => {
        const visible = opts?.visible !== false;
        const tabId = opts?.tabId;
        const now = Date.now();
        if (tabId !== undefined) {
            // 同一标签页来了新 poll：旧 waiter（可能还带着上一轮的 visible 状态）立刻结算掉，不留两个
            for (const old of [...polls]) {
                if (old.tabId === tabId) old.settle(null);
            }
            const prev = tabs.get(tabId);
            const activeAgoMs = opts?.activeAgoMs;
            const lastActiveAt =
                activeAgoMs === undefined || !Number.isFinite(activeAgoMs)
                    ? (prev?.lastActiveAt ?? 0)
                    : now - Math.max(0, activeAgoMs);
            tabs.set(tabId, {
                tabId,
                visible,
                focused: opts?.focused === undefined ? (prev?.focused ?? false) : opts.focused === true,
                caps: [...caps],
                lastSeenAt: now,
                lastActiveAt,
            });
        } else if (visible) {
            legacyVisibleCaps = caps;
        }
        const waiter: PollWaiter = {
            caps,
            tabId,
            visible,
            settle: () => undefined,
        };
        const queuedHit = deliverable(waiter) ? takeQueuedFor(waiter) : undefined;
        if (queuedHit !== undefined) {
            // 刚到的前台页可以领走排队命令，同时把它新登记为活跃页
            return Promise.resolve(queuedHit);
        }
        if (opts?.signal?.aborted === true) return Promise.resolve(null);
        return new Promise((resolve) => {
            let done = false;
            waiter.settle = (command) => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                opts?.signal?.removeEventListener('abort', onAbort);
                const at = polls.indexOf(waiter);
                if (at >= 0) polls.splice(at, 1);
                resolve(command);
            };
            const onAbort = (): void => {
                waiter.settle(null);
            };
            const timer = setTimeout(
                () => {
                    waiter.settle(null);
                },
                Math.max(0, timeoutMs),
            );
            opts?.signal?.addEventListener('abort', onAbort, { once: true });
            polls.push(waiter);
        });
    };

    const reply = ({ requestId, result, error }: PageBridgeReply): boolean => {
        const entry = waiting.get(requestId);
        if (entry === undefined) return false;
        waiting.delete(requestId);
        if (entry.timer !== undefined) clearTimeout(entry.timer);
        if (error !== undefined && error !== '') {
            entry.reject(new Error(`页面处理失败：${error}`, { cause: { code: 'page-bridge/page-error' } }));
            return true;
        }
        entry.resolve(result);
        return true;
    };

    const formatWaitSeconds = (timeoutMs: number): string => {
        const seconds = timeoutMs / 1000;
        return `${Number.isInteger(seconds) ? String(seconds) : seconds.toFixed(1)} 秒`;
    };

    const diagnostics = (): Record<string, number> => {
        pruneTabs();
        const live = [...tabs.values()];
        return {
            tabs: live.length,
            visibleTabs: live.filter((tab) => tab.visible).length,
            waitingPolls: polls.length,
            queued: queued.length,
            inFlight: [...waiting.values()].filter((entry) => entry.delivered).length,
        };
    };

    /** 没发出去（还在排队）的超时原因 */
    const undeliveredCodeOf = (method: string): PageBridgeTimeoutCode => {
        pruneTabs();
        const live = [...tabs.values()];
        const visible = live.filter((tab) => tab.visible);
        const hasLegacyVisiblePoll = polls.some((waiter) => waiter.tabId === undefined && waiter.visible);
        if (live.length === 0 && !hasLegacyVisiblePoll) return 'no-page';
        if (live.length > 0 && visible.length === 0) return 'page-hidden';
        const active = activeTab();
        if (active !== undefined) {
            return active.caps.includes(capabilityOf(method)) ? 'tab-not-polling' : 'capability-missing';
        }
        // 只有旧页面（不带 tabId 的 poll）在：它不是没连，就是不支持这个能力
        return 'capability-missing';
    };

    const timeoutDetailOf = (code: PageBridgeTimeoutCode, method: string): string => {
        switch (code) {
            case 'no-page':
                return '没有页面连着页面桥（页面没打开 / 页面桥没连上）';
            case 'page-hidden':
                return '页面在后台（有标签页连着，但都不在前台）—— 把要用的标签页切回前台再试';
            case 'tab-not-polling':
                return '前台标签页此刻没有在轮询页面桥（可能刚刷新 / 正在加载）';
            case 'capability-missing':
                return `前台页面不支持这条命令需要的能力（${capabilityOf(method)}）—— 页面版本旧，或 page.eval 开关没开`;
            case 'too-busy':
                return '在途命令太多，已到上限';
            case 'no-reply':
                return '命令已送达页面但没回包';
        }
    };

    const timeoutErrorOf = (entry: PendingCommand, timeoutMs: number): Error => {
        const waited = formatWaitSeconds(timeoutMs);
        const stats = diagnostics();
        const suffix =
            `（${String(stats['tabs'] ?? 0)} 个标签页 / ${String(stats['visibleTabs'] ?? 0)} 个前台 / ` +
            `排队 ${String(stats['queued'] ?? 0)} 条）`;
        if (entry.delivered) {
            const where = entry.deliveredTo === undefined ? '页面' : `标签页 ${entry.deliveredTo}`;
            return new Error(
                `页面没有响应：命令已送达${where}，但 ${waited} 内没回包 —— 页面可能在执行，或正在等你确认（page.eval / 需确认的能力）${suffix}`,
                { cause: { code: 'page-bridge/no-reply', diagnostics: stats } },
            );
        }
        const code = undeliveredCodeOf(entry.command.method);
        return new Error(`页面没有响应：${timeoutDetailOf(code, entry.command.method)}${suffix}`, {
            cause: { code: `page-bridge/${code}`, diagnostics: stats },
        });
    };

    const send = (method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> => {
        if (waiting.size >= MAX_IN_FLIGHT) {
            return Promise.reject(
                new Error(`页面没有响应：${timeoutDetailOf('too-busy', method)}`, {
                    cause: { code: 'page-bridge/too-busy', diagnostics: diagnostics() },
                }),
            );
        }
        const id = randomUUID();
        const command: PageCommand = { id, method, params };
        return new Promise((resolve, reject) => {
            const entry: PendingCommand = {
                command,
                createdAt: Date.now(),
                delivered: false,
                resolve,
                reject,
            };
            waiting.set(id, entry);
            entry.timer = setTimeout(() => {
                waiting.delete(id);
                const index = queued.indexOf(entry);
                if (index >= 0) queued.splice(index, 1);
                reject(timeoutErrorOf(entry, timeoutMs));
            }, timeoutMs);
            const cap = capabilityOf(method);
            const at = polls.findIndex((waiter) => deliverable(waiter) && waiter.caps.includes(cap));
            if (at >= 0) {
                const [waiter] = polls.splice(at, 1);
                if (waiter !== undefined) {
                    markDelivered(entry, waiter);
                    waiter.settle(command);
                }
            } else {
                queued.push(entry);
            }
        });
    };

    const status = (): PageBridgeStatus => {
        pruneTabs();
        const now = Date.now();
        const active = activeTab();
        return {
            ...(active === undefined ? {} : { activeTabId: active.tabId }),
            tabs: [...tabs.values()].map((tab) => ({
                tabId: tab.tabId,
                visible: tab.visible,
                focused: tab.focused,
                caps: [...tab.caps],
                lastSeenAgoMs: now - tab.lastSeenAt,
                lastActiveAgoMs: tab.lastActiveAt === 0 ? null : now - tab.lastActiveAt,
                waitingPoll: polls.some((waiter) => waiter.tabId === tab.tabId),
            })),
            queued: queued.map((entry) => ({ method: entry.command.method, queuedMs: now - entry.createdAt })),
            inFlight: [...waiting.values()]
                .filter((entry) => entry.delivered)
                .map((entry) => ({
                    method: entry.command.method,
                    ...(entry.deliveredTo === undefined ? {} : { deliveredTo: entry.deliveredTo }),
                    ageMs: now - entry.createdAt,
                })),
            waitingPolls: polls.length,
        };
    };

    const snapshot = async (timeoutMs = PAGE_COMMAND_TIMEOUT_MS): Promise<string> => {
        const result = await send('a11y.snapshot', {}, timeoutMs);
        if (typeof result !== 'string') {
            throw new Error('页面回包缺 snapshot', { cause: { code: 'page-bridge/empty-reply' } });
        }
        return result;
    };

    const guide = async (input: PageGuideInput, timeoutMs = PAGE_COMMAND_TIMEOUT_MS): Promise<PageGuideResult> => {
        const params: Record<string, unknown> = {};
        if (input.text !== undefined) params['text'] = input.text;
        if (input.note !== undefined) params['note'] = input.note;
        if (input.focus !== undefined) params['focus'] = input.focus;
        if (input.steps !== undefined) {
            params['steps'] = input.steps.map((step) => ({
                text: step.text,
                ...(step.note === undefined ? {} : { note: step.note }),
                ...(step.badge === undefined ? {} : { badge: step.badge }),
            }));
        }
        const result = await send('page.guide', params, timeoutMs);
        if (
            result === null ||
            typeof result !== 'object' ||
            typeof (result as { found?: unknown }).found !== 'boolean'
        ) {
            throw new Error('页面回包缺 guide 结果', { cause: { code: 'page-bridge/empty-reply' } });
        }
        const { found, matched, steps } = result as {
            found: boolean;
            matched?: unknown;
            steps?: unknown;
        };
        const stepsOut = Array.isArray(steps)
            ? steps.flatMap((item) => {
                  if (item === null || typeof item !== 'object') return [];
                  const rec = item as { badge?: unknown; found?: unknown; matched?: unknown };
                  if (typeof rec.badge !== 'string' || typeof rec.found !== 'boolean') return [];
                  return [
                      {
                          badge: rec.badge,
                          found: rec.found,
                          ...(typeof rec.matched === 'string' ? { matched: rec.matched } : {}),
                      },
                  ];
              })
            : undefined;
        return {
            found,
            ...(typeof matched === 'string' ? { matched } : {}),
            ...(stepsOut === undefined ? {} : { steps: stepsOut }),
        };
    };

    const act = async (input: PageActInput, timeoutMs = PAGE_COMMAND_TIMEOUT_MS): Promise<PageActResult> => {
        let params: Record<string, unknown>;
        if (input.action === 'scroll') {
            params = {
                action: 'scroll',
                ...(input.down === undefined ? {} : { down: input.down }),
                ...(input.pages === undefined ? {} : { pages: input.pages }),
            };
        } else {
            params = {
                action: input.action,
                ...(input.target === undefined ? {} : { target: cleanTarget(input.target) }),
                ...(input.index === undefined ? {} : { index: input.index }),
                ...(input.text === undefined ? {} : { text: input.text }),
                ...(input.option === undefined ? {} : { option: input.option }),
            };
        }
        const result = await send('page.act', params, timeoutMs);
        if (result === null || typeof result !== 'object' || typeof (result as { ok?: unknown }).ok !== 'boolean') {
            throw new Error('页面回包缺 act 结果', { cause: { code: 'page-bridge/empty-reply' } });
        }
        const { ok, status, message, error, matched, ambiguousCount } = result as {
            ok: boolean;
            status?: unknown;
            message?: unknown;
            error?: unknown;
            matched?: unknown;
            ambiguousCount?: unknown;
        };
        return {
            ok,
            ...(isActStatus(status) ? { status } : {}),
            ...(typeof message === 'string' ? { message } : {}),
            ...(typeof error === 'string' ? { error } : {}),
            ...(typeof matched === 'string' ? { matched } : {}),
            ...(typeof ambiguousCount === 'number' ? { ambiguousCount } : {}),
        };
    };

    const CAPABILITY_STATUSES: readonly PageCapabilityCallStatus[] = ['ok', 'confirm-required', 'denied', 'error'];

    const capabilities = async (timeoutMs = PAGE_COMMAND_TIMEOUT_MS): Promise<PageCapabilityInfo[]> => {
        const result = await send('cap.list', {}, timeoutMs);
        if (!Array.isArray(result)) {
            throw new Error('页面回包缺能力清单', { cause: { code: 'page-bridge/empty-reply' } });
        }
        return result.flatMap((item) => {
            if (item === null || typeof item !== 'object') return [];
            const rec = item as Record<string, unknown>;
            if (typeof rec['name'] !== 'string' || typeof rec['description'] !== 'string') return [];
            const annotations = rec['annotations'];
            const rawSchema = rec['inputSchema'];
            return [
                {
                    name: rec['name'],
                    description: rec['description'],
                    needsConfirm: rec['needsConfirm'] === true,
                    ...(rawSchema !== null && typeof rawSchema === 'object'
                        ? { inputSchema: rawSchema as Record<string, unknown> }
                        : {}),
                    ...(annotations !== null && typeof annotations === 'object'
                        ? { annotations: annotations as PageCapabilityInfo['annotations'] }
                        : {}),
                },
            ];
        });
    };

    const callCapability = async (
        input: PageCapabilityCallInput,
        timeoutMs = PAGE_COMMAND_TIMEOUT_MS,
    ): Promise<PageCapabilityCallResult> => {
        let result: unknown;
        try {
            result = await send(
                'cap.call',
                { name: input.name, ...(input.input === undefined ? {} : { input: input.input }) },
                timeoutMs,
            );
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (message.startsWith('页面没有响应')) {
                const cause = errorCauseOf(error);
                const seconds = Math.ceil(timeoutMs / 1000);
                const detail =
                    cause['code'] === 'page-bridge/no-reply'
                        ? `命令已送达页面但 ${seconds} 秒内没回包 —— 可能还在等你确认，或页面执行卡住`
                        : message;
                throw new Error(`页面能力「${input.name}」没拿到结果：${detail}`, {
                    cause: {
                        ...cause,
                        code: typeof cause['code'] === 'string' ? cause['code'] : 'page-bridge/no-page',
                    },
                });
            }
            throw error;
        }
        if (
            result === null ||
            typeof result !== 'object' ||
            typeof (result as { status?: unknown }).status !== 'string'
        ) {
            throw new Error('页面回包缺能力调用结果', { cause: { code: 'page-bridge/empty-reply' } });
        }
        const {
            status,
            name,
            result: value,
            prompt,
            error,
        } = result as {
            status: string;
            name?: unknown;
            result?: unknown;
            prompt?: unknown;
            error?: unknown;
        };
        const known = (CAPABILITY_STATUSES as readonly string[]).includes(status)
            ? (status as PageCapabilityCallStatus)
            : 'error';
        return {
            status: known,
            name: typeof name === 'string' ? name : input.name,
            ...(value === undefined ? {} : { result: value }),
            ...(typeof prompt === 'string' ? { prompt } : {}),
            ...(typeof error === 'string' ? { error } : {}),
        };
    };

    const semantics = async (timeoutMs = 8000): Promise<unknown> => {
        return await send('semantic.snapshot', {}, timeoutMs);
    };

    /**
     * 在页主世界执行一段 JS（opt-in）：
     *   · 页面侧先弹确认（用户可取消 → denied），再以 async 函数体执行原代码，回 JSON 结果；
     *   · 结果超字符预算 → truncated + preview（不把 16KB+ 塞进上下文）；
     *   · 服务端等待 = 页面执行预算 + 1.5s（让页面自己的超时回包先到达，报错才说得出「超时」）。
     */
    const evalPage = async (
        input: PageEvalInput,
        timeoutMs = input.timeoutMs ?? PAGE_EVAL_LIMITS.defaultTimeoutMs,
    ): Promise<PageEvalResult> => {
        // 页面开关关着（活跃页登记的 caps 没报 eval）→ 快速报错，别让调用方等 15s 超时
        const caps = activeCaps();
        if (caps !== undefined && !caps.includes('eval')) {
            throw new Error(
                '页面 page.eval 开关未开启：请在页面助手标题栏（或收起的头像辅助图标）打开「脚本」后再调',
                { cause: { code: 'page-bridge/eval-disabled' } },
            );
        }
        const code = input.code;
        if (code.length > PAGE_EVAL_LIMITS.maxCodeChars) {
            throw new Error(`page.eval 脚本过长（${code.length} 字，上限 ${PAGE_EVAL_LIMITS.maxCodeChars}）`, {
                cause: { code: 'page-bridge/code-too-long' },
            });
        }
        const requested = Math.min(Math.max(timeoutMs, 1000), PAGE_EVAL_LIMITS.maxTimeoutMs);
        const waitMs = requested + 1500;
        let raw: unknown;
        try {
            raw = await send(
                'page.eval',
                { code, timeoutMs: requested, maxResultChars: PAGE_EVAL_LIMITS.maxResultChars },
                waitMs,
            );
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (message.startsWith('页面没有响应')) {
                const cause = errorCauseOf(error);
                const seconds = Math.ceil(requested / 1000);
                const detail =
                    cause['code'] === 'page-bridge/no-reply'
                        ? `命令已送达页面但 ${seconds} 秒内没回包 —— 可能还在等你确认，或脚本执行卡住（同步死循环无法中断）`
                        : message;
                throw new Error(`页面 eval 没拿到结果：${detail}`, {
                    cause: {
                        ...cause,
                        code: typeof cause['code'] === 'string' ? cause['code'] : 'page-bridge/no-page',
                    },
                });
            }
            throw error;
        }
        if (raw === null || typeof raw !== 'object' || typeof (raw as { ok?: unknown }).ok !== 'boolean') {
            throw new Error('页面回包缺 eval 结果', { cause: { code: 'page-bridge/empty-reply' } });
        }
        const rec = raw as Record<string, unknown>;
        const out: PageEvalResult = { ok: rec['ok'] === true };
        if (rec['value'] !== undefined) out.value = rec['value'];
        if (rec['truncated'] === true) out.truncated = true;
        if (typeof rec['preview'] === 'string') out.preview = rec['preview'];
        if (typeof rec['chars'] === 'number') out.chars = rec['chars'];
        if (typeof rec['error'] === 'string') out.error = rec['error'];
        if (rec['timedOut'] === true) out.timedOut = true;
        if (rec['denied'] === true) out.denied = true;
        if (typeof rec['durationMs'] === 'number') out.durationMs = rec['durationMs'];
        if (Array.isArray(rec['logs'])) {
            const logs = rec['logs'].filter((line): line is string => typeof line === 'string');
            if (logs.length > 0) out.logs = logs;
        }
        return out;
    };

    return { poll, reply, snapshot, guide, act, capabilities, callCapability, semantics, evalPage, status };
}
