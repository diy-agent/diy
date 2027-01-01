// @diy-agent/watch —— 公共巡检引擎（common 包群，业务无关）。
//
//   Finding{key,kind,subject,severity,text,evidence?,suggestedAction?}
//   WatchRule<S>.check(snapshot, ctx)   纯函数规则
//   createWatcher({name,everyMs,now?,readSnapshot,rules,cooldownMs?,onFinding,onResolved?})
//     → {start,stop,scanOnce,status}   周期扫描 + seen 去重 + 冷却 + 消解
//   clockGapRule(...)                  通用内置规则（睡眠 / 时钟跳变）
//
// 边界：不 import agent / protocol / work / app 任何包 —— 规则与组合根都在各自包群，
// 这里只提供引擎与形状。业务规则见 agent-watch / work；装配见 apps/diy 的 watch-wiring。

export type { Finding, FindingSeverity, WatchRule, WatchRuleContext } from './types.js';
export { createWatcher } from './watcher.js';
export type {
    WatchScanResult,
    WatchStatus,
    Watcher,
    WatcherError,
    WatcherFindingInfo,
    WatcherOptions,
    WatcherResolvedInfo,
} from './watcher.js';
export { clockGapRule, DEFAULT_CLOCK_GAP_THRESHOLD_MS } from './builtin.js';
export type { ClockGapRuleOptions } from './builtin.js';
