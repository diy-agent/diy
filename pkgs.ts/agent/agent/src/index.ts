// index.ts —— @diy-agent/agent 的公开出口：最小 agent 组（对话循环 / 会话 / 上下文 / 压缩 / 投影）。
//
// 2026-12-14（#73）从 entity-runtime 切出来：本包**不认识** task / unit / batch / tools（域与工具在
// `@diy-agent/work`、装配方注入）；对外只暴露这 25 个核心模块的符号 + 几个端口类型。

export * from './agent';
export * from './case-capture';
export * from './compaction';
export * from './context-guard';
export * from './context-tree';
export * from './end-reason';
export * from './envelope';
export * from './errors';
export * from './llm-content';
export * from './media-scrub';
export * from './output-budget';
export * from './output-store';
export * from './progress';
export * from './projection';
export * from './raw-capture';
export * from './retry-policy';
export * from './self-value';
export * from './session-images';
export * from './session-journal';
export * from './stall-watchdog';
export * from './timeline-log';
export * from './tracing';
export * from './turn-engine';
export * from './types';
export * from './user-envelope';

// `safeName` 在 output-store / session-journal 各有一份同实现（文件名归一）—— 显式指向一份，消歧
export { safeName } from './output-store';
