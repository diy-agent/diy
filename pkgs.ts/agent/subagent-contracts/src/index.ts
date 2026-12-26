// subagent-contracts —— 子 agent 基础设施的中立契约（类型 + 端口）。
//
// 用户拍板（2026-12-25）：
//   · 子 agent 是更基础的 module：本包不出现上层概念，上层贴的 `meta` 只透传、不解释；
//   · 依赖倒置：下层（@diy-agent/subagent 实现）与上层调用方都只依赖本包；
//     上层通过实现端口（policy / context / resolver / event sink）给下层注入「附加值 + 控制」；
//     由组合根（apps/diy2）装配，两层不互相 import 实现；
//   · 本包只放类型与纯函数，不放运行时代码（与 agent-tools-contracts 同一套路）。
export * from './types.js';
export * from './ports.js';
