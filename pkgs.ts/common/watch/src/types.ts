// types.ts —— 巡检的最小公共类型：Finding（一条发现）+ WatchRule<S>（纯函数规则）。
//
// 口径（Work #338 u1）：
//   · 本包业务无关：不 import agent / protocol / work / app 任何包（只依赖 node 与 common 同级）。
//   · 规则 check(snapshot, ctx) 是**纯函数**：不读盘、不取当前时间、不存状态 —— 时间在 ctx.now。
//   · Finding 是规则的输出、也是账本 / metrics / 通知的统一输入；key 是同一件事的稳定身份
//     （去重 / 冷却 / 消解都按 key 认）。

/** 一条发现的严重度（给排序 / metrics 标签 / 通知级别用） */
export type FindingSeverity = 'info' | 'warn' | 'error';

/** 一条发现（巡检的输出） */
export interface Finding {
    /** 同一件事的稳定身份（去重 / 冷却 / 消解按它认；同 key 一次扫描只能留一条） */
    key: string;
    /** 规则种类（同一类问题的归类；metrics 按 kind 计数） */
    kind: string;
    /** 主体（谁出的问题：会话 / Work / 机器名…；给人看也用于日志） */
    subject: string;
    severity: FindingSeverity;
    /** 一句人话（通知 / 账本正文） */
    text: string;
    /** 证据（结构化，给日志 / 排障 / UI；不进 text） */
    evidence?: Record<string, unknown>;
    /** 建议动作（只建议不执行） */
    suggestedAction?: string;
}

/** 一次扫描的上下文（由 watcher 注入；规则只读它，不自己取时钟） */
export interface WatchRuleContext {
    /** 本次扫描时刻（epoch ms，与 watcher 的 now() 同源） */
    now: number;
    /** watcher 名（finding 的 subject / key 可以带它） */
    watcher: string;
    /** watcher 标称扫描周期（ms） */
    everyMs: number;
    /** 距上一次扫描过去多久（ms）；首次扫描 = null —— 睡眠 / 时钟跳变判据用它 */
    sinceLastScanMs: number | null;
}

/** 一条巡检规则：纯函数 check(snapshot, ctx) → 这一轮发现的问题 */
export interface WatchRule<S> {
    /** 规则种类（与 Finding.kind 同词） */
    kind: string;
    /** 纯函数：吃一份快照 + 扫描上下文，吐这一轮发现（空数组 = 这轮没问题） */
    check(snapshot: S, ctx: WatchRuleContext): readonly Finding[];
}
