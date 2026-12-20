// index.ts —— @diy-agent/agui-compat：AG-UI 1.0 兼容层（探针）。
//
// 模块：
//   · agui-types —— AG-UI 1.0 wire 类型子集（与 spec/1.0/schema.json 对齐）
//   · projection —— AgentEvent → AG-UI 事件投影（有状态：START/END 配对、首条 RUN_STARTED、diy 特有走 CUSTOM）
//   · command    —— RunAgentInput → diy AgentCommand（parser + commandsOf；含 forwardedProps.command 命令通道）
//   · run        —— 「RunAgentInput → 事件流」的共用 async generator（两个 binding 同一份语义）
//   · handler    —— HTTP+SSE 标准 binding 的 WHATWG handler（POST /agui）
//   · ws         —— AG-UI over WS：diy-rpc 的 WS 通道上的自定义传输（agui.run / agui.snapshot）
//   · reverse    —— AG-UI 事件 → diy AgentEvent（反向投影；给 diy 自己的客户端用）
//   · log        —— AG-UI 事件账本：per-thread seq + 重放（agui.replay；断线补洞）
//   · capabilities —— AG-UI 能力声明（agui.capabilities：方法 / CUSTOM 表 / 命令表 / 未支持项）
//   · client     —— createAguiWsClient：AgentClient 接口的 AG-UI/WS 实现（agent-ui 直接可用）
//
// 核心不改：agent-protocol / agent-runtime 的既有协议照旧；本包只是**多一条出口**。

export * from './agui-types';
export * from './projection';
export * from './command';
export * from './run';
export * from './handler';
export * from './ws';
export * from './log';
export * from './capabilities';
export * from './reverse';
export * from './client';
