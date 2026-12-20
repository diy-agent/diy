// index.ts —— @diy-agent/agui-compat：AG-UI 1.0 兼容层（探针）。
//
// 三块：
//   · agui-types —— AG-UI 1.0 wire 类型子集（与 spec/1.0/schema.json 对齐）
//   · projection —— AgentEvent → AG-UI 事件投影（有状态：START/END 配对、首条 RUN_STARTED、diy 特有走 CUSTOM）
//   · command    —— RunAgentInput → diy AgentCommand（parser + commandsOf）
//   · handler    —— HTTP+SSE 标准 binding 的 WHATWG handler（POST /agui）
//
// 核心不改：agent-protocol / agent-runtime 的既有协议照旧；本包只是**多一条出口**。

export * from './agui-types';
export * from './projection';
export * from './command';
export * from './handler';
