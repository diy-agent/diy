// chat-view —— 从 entity-chat legacy ShadcnSurface 提取出的聊天渲染层（批 19 / u63-a，单一实现）。
//
// 渲染件（ProcessGroup / ReasoningBlock / ToolText / ToolRow）与纯函数（runsOf / displayOf /
// format / yaml）原样搬来；域 IO 与域组件经 ChatViewPorts 注入（legacy / 共享面 / demo 各自适配）。
export * from './agent-timeline';
export * from './ansi';
export * from './composer';
export * from './slash-sheet';
export * from './entry';
export * from './format';
export * from './live-status';
export * from './loop-commands';
export * from './markdown';
export * from './message-list';
export * from './ports';
export * from './process';
export * from './shared';
export * from './surface';
export * from './turn-footer';
export * from './yaml';
