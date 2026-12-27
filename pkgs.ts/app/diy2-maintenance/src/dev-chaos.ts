// dev-chaos.ts —— 模型请求的故障注入（2026-12-06；2026-12-21 用户：prod 也可用，
// 由 `createDiy2App` 缺省装配，不再只在 `server/dev.ts`）。
//
// ## 为什么不再用 dev 仓那个独立代理
//
// 原先的做法（`~/git/diy/dev` 的 `@diy-agent/dev-chaos`）是一个**独立进程**的 HTTP 代理：
// 起代理 → 把 lab 数据根 `model.yaml` 的 baseURL 指到 `127.0.0.1:4517` → 才有故障。
// 两个代价都很实在：
//   · 验证要开两个 app / 两个进程，还要记得「代理没起时这个 lab 是全挂的」（实测踩过）；
//   · 那一跳把 baseURL 改了，`model.yaml` 就成了「被实验污染过」的状态，容易忘着改回去。
//
// 现在这一跳就落在 **diy2 dev 自己的进程里**：provider 的 fetch 上包一层，按剧本造故障。
// 一个 app、一个端口、一个窗口，`./sha.sh lab --app diy2` 里发一句话就能看见重试。
//
// ## 契约不另写一份
//
// 场景的类型 / 解析 / 匹配 / 预算全在 `@diy-agent/test-llm` 的 `scenario.ts`，执行器是它的
// `createFaultFetch`。那个文件头写得很清楚：**契约在测试包，dev 的代理是它的第二个执行器，
// 两边不许各写一份**（否则「吐 5 帧断流」在两边行为不同，回归就白写了）。
// 这里只做三件 dev 独有的事：持有剧本状态、挂/摘装饰器、给人看的描述。
//
// ## 纪律
//
//   · 入口传了自己的就复用入口那份，没传由 `createDiy2App` 缺省建一份（prod 同样有效）；
//   · 默认**不注入**（`enabled=false` 时把原 fetch 原样返回，不包一层）—— 不开就不多一次函数调用；
//   · 带 `maxHits` / `ttlMs` 的自动失效，防「开了忘了关，以为产品坏了」。

import { createFaultFetch, describeFault, parseFault, type FaultAction, type Scenario } from '@diy-agent/test-llm';

/** 面板 / CLI 能看到的一份快照（每次 `state()` 现算） */
export interface ChaosState {
    /** 现在有几个剧本生效 */
    enabled: boolean;
    cites: string[];
    /** 人话描述（每行一条） */
    description: string[];
    /** 到目前为止命中了几次（「注入真的生效了吗」的唯一证据） */
    hits: number;
    /** 最近一次触发（哪个模型 / 哪条路径） */
    last?: { at: number; fault: string; model?: string; path: string };
}

export interface DevChaos {
    /** 交给 `modelOf` 的 fetch 装饰器（通过 `BotRuntimeDeps.decorateFetch` 一路透传） */
    decorate: (next: typeof globalThis.fetch) => typeof globalThis.fetch;
    /** 换剧本：`['status=500']` / `['epipe']` / `['mid-stream-reset@5', ...]`；空数组 = 关掉 */
    apply: (lines: readonly string[]) => { state: ChaosState; rejected: string[] };
    /** 关掉注入（继续纯转发） */
    off: () => ChaosState;
    state: () => ChaosState;
}

/** 一行剧本 → `Scenario`；认不出来返回 undefined（命令行配错不该让实例起不来） */
function scenarioOf(line: string): Scenario | undefined {
    const action = parseFault(line);
    return action === undefined ? undefined : { name: line, action };
}

/** 面板上能点的几条预设（点一下就是一次 apply） */
export const CHAOS_PRESETS: ReadonlyArray<{
    id: string;
    label: string;
    faults: readonly string[];
    note: string;
    /** 分类（面板过滤用）：network / context */
    category?: string;
    /** 适用的页面视图 key（`room:chat` / `room:next-request` / `settings:dev` …） */
    views?: readonly string[];
}> = [
    {
        category: 'network',
        views: ['room:chat', 'room:trace', 'settings:dev'],
        id: 'gateway-500',
        label: '上游 500（3 次后恢复）',
        faults: ['status=500'],
        note: '验「重试救回来了」：第 1~3 次重试会失败，第 4 次成功 —— 底行能看到第 3/5 次',
    },
    {
        category: 'network',
        views: ['room:chat', 'room:trace', 'settings:dev'],
        id: 'rate-limit',
        label: '一直限流 429',
        faults: ['status=429'],
        note: '验「用尽 5 次后报错」：底行走完 5 次 → 错误卡列出 5 条 rate-limit + 「重试」按钮',
    },
    {
        category: 'network',
        views: ['room:chat', 'room:trace', 'settings:dev'],
        id: 'unknown-error',
        label: '400 无法识别的错误',
        faults: ['status=400'],
        note: '验WorkItem第一句：**一次都不重试**，直接报错 + 「重试」按钮（重试一百次也不会成功）',
    },
    {
        category: 'network',
        views: ['room:chat', 'room:trace', 'settings:dev'],
        id: 'epipe',
        label: '请求没送达（EPIPE）',
        faults: ['epipe'],
        note: '验传输重试：请求根本没到上游，重发安全',
    },
    {
        category: 'network',
        views: ['room:chat', 'room:trace', 'settings:dev'],
        id: 'mid-stream',
        label: '吐 3 帧后断流',
        faults: ['mid-stream-reset@3'],
        note: '验「已经吐过字」的那一类：安全边界判定为不重试（重发会出现两遍话）',
    },
    {
        category: 'network',
        views: ['room:chat', 'room:trace', 'settings:dev'],
        id: 'slow-first-byte',
        label: '首包拖 30s',
        faults: ['headers-delay=30s'],
        note: '验首包停摆重试 + 「疑似卡住」档位（斩杀线 300s，这里只让人看见慢，不判死）',
    },
];

/**
 * 造一个 a dev 的注入器。
 *
 * `now` 可注入：单测里拿假时钟验「预算用完 / TTL 到期」那条路，不必真等。
 */
export function createDevChaos(options: { now?: () => number; log?: (line: string) => void } = {}): DevChaos {
    const now = options.now ?? (() => Date.now());
    const log = options.log ?? (() => {});
    let lines: readonly string[] = [];
    let scenarios: readonly Scenario[] = [];
    /**
     * 执行器：**每次 apply 都换一个新的**。
     *
     * `ScenarioRunner` 的命中计数是有状态的 —— 换剧本时不换执行器，新剧本的 `maxHits`
     * 会带着上一个剧本的计数继续算（`hits >= maxHits` 一上来就成立，注入等于没开）。
     *
     * 它**懒建**：`createFaultFetch` 要拿到真正的底层 fetch，而那个只有 `decorate` 的时候才知道
     * （`modelOf` 传进来的 `next`）。`applied` 是「剧本代数」—— 变一次就重建一次。
     */
    let applied = 0;
    let fault: { at: number; runner: ReturnType<typeof createFaultFetch> } | undefined;

    const stateOf = (): ChaosState => {
        const faults = scenarios.map((scenario) => describeFault(scenario.action));
        const hits = fault?.runner.runner.hitCount ?? 0;
        return {
            enabled: scenarios.length > 0,
            cites: [...lines],
            description: scenarios.map((scenario, index) => `第 ${String(index + 1)} 条：${faults[index] ?? ''}`),
            hits,
            ...(last === undefined ? {} : { last }),
        };
    };
    let last: ChaosState['last'];

    return {
        decorate: (next: typeof globalThis.fetch): typeof globalThis.fetch => {
            // 没开注入就**原样返回**：产品路径不该为一件没发生的事付任何代价（连一次函数调用都不多）
            if (scenarios.length === 0) return next;
            return (input, init) => {
                // 执行器按「剧本代数 + 底层 fetch」懒建：`next` 每次可能是同一个函数，
                // 但第一次进来时必须用它建（否则会绕回 `globalThis.fetch` —— 生产入口之外还有别的包装层）
                if (fault === undefined || fault.at !== applied) {
                    const created = createFaultFetch(next, scenarios, {
                        // 会话路由头：diy2 的 provider 按 bot id 发它（见 providers.ts 的 sessionId）
                        sessionHeader: 'x-opencode-session',
                        now,
                    });
                    fault = { at: applied, runner: created };
                }
                const before = fault.runner.runner.hitCount;
                const result = fault.runner.fetch(input, init);
                if (fault.runner.runner.hitCount > before) {
                    const url = input instanceof Request ? input.url : String(input);
                    last = {
                        at: now(),
                        fault: scenarios[0] === undefined ? '' : describeFault(scenarios[0].action),
                        path: url.replace(/^https?:\/\/[^/]+/, ''),
                    };
                }
                return result;
            };
        },
        apply: (next: readonly string[]) => {
            const rejected: string[] = [];
            const parsed: Scenario[] = [];
            for (const line of next) {
                const trimmed = line.trim();
                if (trimmed === '') continue;
                const scenario = scenarioOf(trimmed);
                if (scenario === undefined) {
                    rejected.push(trimmed);
                    continue;
                }
                parsed.push(scenario);
            }
            lines = parsed.map((scenario) => scenario.name);
            scenarios = parsed;
            last = undefined;
            // 代数 +1：执行器跟着剧本一起换（命中计数 / 预算都属于「这一份剧本」）
            applied += 1;
            fault = undefined;
            log(`chaos：${parsed.length === 0 ? '已关闭注入' : `注入 ${String(parsed.length)} 条剧本`}`);
            return { state: stateOf(), rejected };
        },
        off: () => {
            lines = [];
            scenarios = [];
            applied += 1;
            fault = undefined;
            last = undefined;
            log('chaos：已关闭注入');
            return stateOf();
        },
        state: stateOf,
    };
}

/** 给 RPC 入参用的类型（zod schema 在 server 侧声明，这里只给形状） */
export interface ChaosApplyInput {
    faults: readonly string[];
}

export type { FaultAction };
