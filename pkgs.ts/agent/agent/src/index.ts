// index.ts —— @diy-agent/agent 的公开出口：最小 agent 组（对话循环 / 会话 / 上下文 / 压缩 / 投影）。
//
// 2026-12-14（#73）从 entity-runtime 切出来：本包**不认识** task / unit / batch / tools（域与工具在
// `@diy-agent/work`、装配方注入）；对外只暴露这 26 个核心模块的符号 + 几个端口类型。
// 其中 `safe-bot` 是「安全模式（内存）Bot」的公开装配面（宿主注入身份 / 工具 / 上下文，
// 唯一外部输入是模型配置）—— 别的 app 要嵌一个小对话直接 `createSafeBot`。
//
// ⚠️ 这个 `.` 入口是给**浏览器安全**的：只导出不碰 node:* 的纯模块（宿主要落文件就走子路径）。
// 现在**不在 `.` 入口里**的 IO 模块（各自在 `package.json` `exports` 里有子路径）：
//   · `@diy-agent/agent/output-store`    —— output-store.ts（node:fs）
//   · `@diy-agent/agent/session-journal` —— session-journal.ts（node:fs / node:sqlite）
//   · `@diy-agent/agent/timeline-log`    —— timeline-log.ts（纯，但跟 IO 一组走子路径）
//   · `@diy-agent/agent/case-capture`    —— case-capture.ts（node:fs；agent.ts 不静态引它，
//      失败留 case 走 `RunOptions.onFailureCase` 注入）

export * from './agent';
export * from './compaction';
export * from './context-guard';
export * from './context-tree';
export * from './end-reason';
export * from './envelope';
export * from './errors';
export * from './llm-content';
export * from './media-scrub';
export * from './output-budget';
export * from './progress';
export * from './projection';
export * from './raw-capture';
export * from './request-digest';
export * from './retry-policy';
export * from './safe-bot';
export * from './self-value';
export * from './session-images';
export * from './stall-watchdog';
export * from './tool-hard-timeout';
export * from './tracing';
export * from './turn-engine';
export * from './types';
export * from './user-envelope';
export * from './usage-raw';
