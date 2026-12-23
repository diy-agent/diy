// presentation.ts —— **呈现策略**：同一份上下文内容，放到请求的哪个位置。
//
// 为什么单独一层（2026-12-18 用户）：
//   · 内容层（provider / help / vars / chat）只回答「上下文是什么」——它不该知道 system / user；
//   · 把「放 system 还是首条 user 消息」做成可切换的策略：切换后内容不变、只是落点变，
//     用来验证上下文树本身对两种形态都成立，而且**都不破坏前缀缓存**。
//
// 三个策略（段内都满足：首次布局固定不变、后续变化只走 user 增量）：
//   · `envelope-in-system`（现行缺省）：`help:` + `vars:` 合成一份信封 → system；无首条 user。
//   · `help-in-system`：`help:` 段 → system；`vars:` 全量 → **段首首条 user 消息**；变化走 user 增量。
//   · `all-in-first-user`：system 不贡献上下文；`help:` + `vars:` 全量 → 段首首条 user 消息；
//     变化仍走 user 增量。（agent 层的静态段不归这里管。）
//
// ⚠️ 缓存契约：策略是段的身份之一 —— 切换策略 = 换段（必须走压缩/重置），不能在段中间换；
//   同一策略下 help 段变了也必须换段（`helpSig` 是复用判据，见 session.ts::open）。

import type { Delivery } from './delivery.js';
import { parseEnvelopeObject } from './envelope.js';

export type PresentationStrategy = 'envelope-in-system' | 'help-in-system' | 'all-in-first-user';

/** 全部可选策略（测试参数化 / 配置校验共用这一份） */
export const PRESENTATION_STRATEGIES: readonly PresentationStrategy[] = [
    'envelope-in-system',
    'help-in-system',
    'all-in-first-user',
];

/** 缺省 = 现行行为（help+vars 合一份进 system） */
export const DEFAULT_PRESENTATION_STRATEGY: PresentationStrategy = 'envelope-in-system';

export function isPresentationStrategy(value: unknown): value is PresentationStrategy {
    return typeof value === 'string' && (PRESENTATION_STRATEGIES as readonly string[]).includes(value);
}

export interface PresentOpenInput {
    readonly strategy: PresentationStrategy;
    /** context 的静态前置段（`instructions`，已 trim；可空） */
    readonly prelude: string;
    readonly delivery: Delivery;
}

export interface PresentOpenOutput {
    /** 放进 system 参数的上下文片段（空串 = 这段上下文不贡献 system） */
    readonly system: string;
    /** 段首需要附加的**首条 user 消息**（null = 没有） */
    readonly initialUser: string | null;
    /** 帮助段指纹（+ prelude）：重启复用判据 —— 同值 ⇒ 同段可逐字复用 */
    readonly helpSig: string;
}

function joinParts(...parts: string[]): string {
    return parts.filter((part) => part !== '').join('\n\n');
}

/**
 * system 是**一份可解析的 JSON 对象**（wire = 紧凑 JSON）：prelude（静态段）与信封各是一个 JSON 对象，
 * 两者合到一个对象里（不能拿 `\n\n` 拼 —— 拼出的是两个对象、不是合法 JSON）。
 * 任一段不是 JSON 对象（宿主给了普通文本）→ 退回拼接。
 */
function mergeSystem(...parts: string[]): string {
    const filtered = parts.filter((part) => part.trim() !== '');
    if (filtered.length === 0) return '';
    if (filtered.length === 1) return filtered[0]!;
    const objs = filtered.map((p) => parseEnvelopeObject(p));
    if (objs.every((o) => o !== null)) {
        const merged: Record<string, unknown> = {};
        for (const o of objs) for (const [k, v] of Object.entries(o!)) merged[k] = v;
        return JSON.stringify(merged);
    }
    return filtered.join('\n\n');
}

/** 段首布局：内容 → (system 片段, 首条 user 消息, help 指纹) */
export function presentOpen(input: PresentOpenInput): PresentOpenOutput {
    const { strategy, prelude, delivery } = input;
    // help 指纹 = prelude + help 段原文（与策略无关：help 变了任何策略都该重建）
    const helpSig = joinParts(prelude, delivery.help.text);
    switch (strategy) {
        case 'envelope-in-system':
            return { system: mergeSystem(prelude, delivery.text.text), initialUser: null, helpSig };
        case 'help-in-system':
            return {
                system: mergeSystem(prelude, delivery.help.text),
                initialUser: delivery.vars.text.trim() === '' ? null : delivery.vars.text,
                helpSig,
            };
        case 'all-in-first-user':
            return {
                system: '',
                initialUser: mergeSystem(prelude, delivery.text.text),
                helpSig,
            };
    }
}

/** 变更永远走 user 增量（三种策略一致）：渲染成一条 user 信封文本；空串 = 不注入 */
export function presentDelta(deltaText: string): string | null {
    return deltaText === '' ? null : deltaText;
}
