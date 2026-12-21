// context-chaos.ts —— 上下文 / 缓存链路的**混沌故障注入**（2026-12-21 起 prod 也可用：
// `createDiy2App` 缺省装配，不再只在 dev 入口）。
//
// 与 `dev-chaos.ts`（模型请求故障）同一套用法：设置 → 故障注入 里点一条预设或写一行剧本。
// 剧本行都以 `ctx:` 开头，由 `dev.apply` 分流到本注入器（另一类走模型 fetch 注入器）。
//
// 能注入的语义（都**不改业务数据** —— 不再像早期实验那样改任务标题造假）：
//   · `ctx:strategy=help-in-system` / `all-in-first-user` / `envelope-in-system`
//       切换上下文呈现策略（换段：known reset = strategy-changed）
//   · `ctx:uncontrolled`   注入「我们发现的不可控前缀变更」→ 自动压缩 0 轮 + known reset（不报 bug）
//   · `ctx:help-changed`   注入「help 段变了」→ 换段 + known reset（help-changed）
//   · `ctx:compact`        注入一次压缩换段（known reset = compact）
//   · `ctx:undetected-break` 注入一次「未检出的前缀破坏」（**不留 reset 记录**）→ 成本归因应判成 bug（self）
//
// 纪律同 dev-chaos：没注入时恒为不注入；one-shot 项用掉即空；`off()` 全清（防「开了忘了关」）。

import type { PresentationStrategy } from '@diy-agent/context';
import type { ContextFaultAction, ContextFaultDigest } from '@diy-agent/entity-runtime';

export interface ContextChaosState {
    readonly enabled: boolean;
    readonly strategy: PresentationStrategy;
    readonly description: readonly string[];
    readonly hits: number;
    readonly last?: { readonly at: number; readonly fault: string };
}

export interface ContextChaos extends ContextFaultDigest {
    apply(lines: readonly string[]): { state: ContextChaosState; rejected: string[] };
    off(): ContextChaosState;
    state(): ContextChaosState;
}

export interface ContextChaosPreset {
    readonly id: string;
    readonly label: string;
    readonly faults: readonly string[];
    readonly note: string;
    /** 分类（面板过滤用）：network / context */
    readonly category?: string;
    /** 适用的页面视图 key */
    readonly views?: readonly string[];
}

/** 面板预设（与模型故障预设拼在同一个列表里；`faults` 带 `ctx:` 前缀由 `dev.apply` 分流） */
export const CONTEXT_CHAOS_PRESETS: readonly ContextChaosPreset[] = [
    {
        category: 'context',
        views: ['room:chat', 'room:next-request', 'settings:dev'],
        id: 'ctx-strategy-help',
        label: '策略切换：help 进 system（vars 初始进首条 user）',
        faults: ['ctx:strategy=help-in-system'],
        note: '验「切换呈现策略 = 换段（known reset: strategy-changed）」：下一轮自动压缩 0 轮 + 八维自查；成本归因不算 bug',
    },
    {
        category: 'context',
        views: ['room:chat', 'room:next-request', 'settings:dev'],
        id: 'ctx-strategy-user',
        label: '策略切换：全部进首条 user 消息（不用 system）',
        faults: ['ctx:strategy=all-in-first-user'],
        note: '验同一条语义的另一实现：内容全在首条 user 消息里，段内仍只追加增量',
    },
    {
        category: 'context',
        views: ['room:chat', 'room:next-request', 'settings:dev'],
        id: 'ctx-strategy-default',
        label: '策略切回：envelope-in-system（缺省）',
        faults: ['ctx:strategy=envelope-in-system'],
        note: '回到缺省策略（help+vars 合一份进 system）',
    },
    {
        category: 'context',
        views: ['room:chat', 'room:next-request', 'room:trace', 'settings:dev'],
        id: 'ctx-uncontrolled',
        label: '不可控前缀变更（已发现）',
        faults: ['ctx:uncontrolled'],
        note: '验「我们发现了不可控变更 → 自动压缩 0 轮 + 八维自查」：下一轮有「已折叠 + 自查指令」，并记 known reset（不算 bug）',
    },
    {
        category: 'context',
        views: ['room:chat', 'room:next-request', 'room:trace', 'settings:dev'],
        id: 'ctx-help-changed',
        label: 'help 段变了（已发现）',
        faults: ['ctx:help-changed'],
        note: '验 help 变化 → 换段 + known reset（help-changed）',
    },
    {
        category: 'context',
        views: ['room:chat', 'room:next-request', 'room:trace', 'settings:dev'],
        id: 'ctx-compact',
        label: '压缩换段（known reset）',
        faults: ['ctx:compact'],
        note: '验普通压缩换段也会被归为 known-reset（不报 bug）',
    },
    {
        category: 'context',
        views: ['room:chat', 'room:next-request', 'settings:dev'],
        id: 'ctx-undetected-break',
        label: '未检出的前缀破坏（真 bug 路径）',
        faults: ['ctx:undetected-break'],
        note: '验「没发现的破坏缓存」：下一次请求 system 带后缀且无 reset 记录 → 成本归因应为 self（红点 / 报告 bug）',
    },
];

const STRATEGIES: readonly PresentationStrategy[] = ['envelope-in-system', 'help-in-system', 'all-in-first-user'];

export function isContextFaultLine(line: string): boolean {
    return line.trim().startsWith('ctx:');
}

export function createContextChaos(options: { now?: () => number } = {}): ContextChaos {
    const now = options.now ?? (() => Date.now());
    let strategy: PresentationStrategy = 'envelope-in-system';
    const queue: ContextFaultAction[] = [];
    let undetectedBreaks = 0;
    let hits = 0;
    let last: { at: number; fault: string } | undefined;

    const enabled = (): boolean => strategy !== 'envelope-in-system' || queue.length > 0 || undetectedBreaks > 0;

    const descriptionOf = (): string[] => {
        const lines: string[] = [];
        if (strategy !== 'envelope-in-system') lines.push(`呈现策略 = ${strategy}（下一轮起生效，= 换段）`);
        for (const action of queue) lines.push(`待注入：${action.detail}`);
        if (undetectedBreaks > 0) lines.push(`待注入：未检出的前缀破坏 ×${String(undetectedBreaks)}（不留 reset 记录）`);
        return lines;
    };

    const state = (): ContextChaosState => ({
        enabled: enabled(),
        strategy,
        description: descriptionOf(),
        hits,
        ...(last === undefined ? {} : { last }),
    });

    return {
        strategy: () => strategy,
        take: (_botId: string): ContextFaultAction | null => {
            const action = queue.shift();
            if (action === undefined) return null;
            hits += 1;
            last = { at: now(), fault: action.detail };
            return action;
        },
        takeUndetectedBreak: (_botId: string): boolean => {
            if (undetectedBreaks <= 0) return false;
            undetectedBreaks -= 1;
            hits += 1;
            last = { at: now(), fault: '未检出的前缀破坏（system 加后缀，不留 reset 记录）' };
            return true;
        },
        apply: (lines) => {
            const rejected: string[] = [];
            for (const raw of lines) {
                const line = raw.trim();
                if (line === '') continue;
                if (line.startsWith('strategy=')) {
                    const value = line.slice('strategy='.length) as PresentationStrategy;
                    if (!STRATEGIES.includes(value)) {
                        rejected.push(raw);
                        continue;
                    }
                    strategy = value;
                    hits += 1;
                    last = { at: now(), fault: `呈现策略 → ${value}` };
                    continue;
                }
                if (line === 'uncontrolled') {
                    queue.push({ kind: 'uncontrolled-change', detail: 'chaos: uncontrolled-change（注入的不可控前缀变更）' });
                    continue;
                }
                if (line === 'help-changed') {
                    queue.push({ kind: 'help-changed', detail: 'chaos: help-changed（注入的 help 段变更）' });
                    continue;
                }
                if (line === 'compact') {
                    queue.push({ kind: 'compact', detail: 'chaos: compact（注入的压缩换段）' });
                    continue;
                }
                if (line === 'undetected-break') {
                    undetectedBreaks += 1;
                    continue;
                }
                rejected.push(raw);
            }
            return { state: state(), rejected };
        },
        off: () => {
            strategy = 'envelope-in-system';
            queue.splice(0, queue.length);
            undetectedBreaks = 0;
            hits = 0;
            last = undefined;
            return state();
        },
        state,
    };
}
