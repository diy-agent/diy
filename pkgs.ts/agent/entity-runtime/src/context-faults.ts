// context-faults.ts —— 上下文 / 缓存链路的**可注入故障**（typed，只给测试与 dev 混沌面板）。
//
// 为什么要有它（2026-12-18 用户）：
//   · 混沌测试要能注入「我们发现的不可控变更 / help 变 / 压缩换段 / 未检测到的前缀破坏」；
//   · 以前拿改任务标题之类的**业务数据**去伪造，等于把 bug 当混沌测试用（脏了真数据、还验的不是同一回事）。
//   · 这个接口只让宿主在「本来就有的接缝」上按剧本改行为（不改数据、不改代码路径）：
//       - take()：下一轮按某种 known 换段处理（不可控前缀 / help 变 / 压缩）；
//       - takeUndetectedBreak()：下一次请求的 system 故意带个后缀（**不留 reset 记录**）——
//         它模拟的就是「我们没发现的破坏缓存」，成本归因应把它判成 bug；
//       - strategy()：切换呈现策略（换段语义）。
//
// 缺省（生产 / 普通测试）= 不注入：`strategy()` undefined、`take()` null、`takeUndetectedBreak()` false。

import type { PresentationStrategy } from '@diy-agent/context';

export interface ContextFaultAction {
    /** 已知换段的语义（都会被记为 known reset） */
    readonly kind: 'uncontrolled-change' | 'help-changed' | 'compact';
    readonly detail: string;
}

export interface ContextFaultDigest {
    /** 注入的呈现策略；undefined = 不注入（用宿主缺省 / 配置） */
    strategy(): PresentationStrategy | undefined;
    /** 取走一次针对该 bot 的上下文故障（one-shot，下一轮生效） */
    take(botId: string): ContextFaultAction | null;
    /** 一次性：污染下一次请求的 system（未检出的前缀破坏，不留 reset 记录） */
    takeUndetectedBreak(botId: string): boolean;
}

/** 不注入任何故障（生产 / 普通测试缺省） */
export const NO_CONTEXT_FAULTS: ContextFaultDigest = {
    strategy: () => undefined,
    take: () => null,
    takeUndetectedBreak: () => false,
};
