// index.ts —— @diy-agent/agent 的公开出口：最小 agent 组（对话循环 / 会话 / 上下文 / 压缩 / 投影）。
//
// 2026-12-14（#73）从 entity-runtime 切出来：本包**不认识** task / unit / batch / tools（域与工具在
// `@diy-agent/work`、装配方注入）；对外只暴露这 26 个核心模块的符号 + 几个端口类型。
// 其中 `safe-bot` 是「安全模式（内存）Bot」的公开装配面（宿主注入身份 / 工具 / 上下文，
// 唯一外部输入是模型配置）—— 别的 app 要嵌一个小对话直接 `createSafeBot`。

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
// output-store / session-journal / timeline-log 另开了子路径入口（`@diy-agent/agent/output-store` 等，
// 见 package.json exports）——新消费者走子路径；这里的 re-export 保留给存量消费者。
export * from './output-store';
export * from './progress';
export * from './projection';
export * from './raw-capture';
export * from './retry-policy';
export * from './safe-bot';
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
