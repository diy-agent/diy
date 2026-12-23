// index.ts — @diy-agent/work：高层应用逻辑（任务 / 需求账本 / 批次）。
//
// 2026-12-14（#73）从 `entity-runtime` 切出来的第一块域：它是**纯派生**（无 IO、无 store 调用），
// 所以能独立成包。切它的目的是让核心（对话循环 / 会话 / 上下文）**不认识** task / requirement / batch ——
// 核心要能 copy 出去当 lib，域不能跟着走。
export * from './requirements.js';
export * from './artifacts.js';
export * from './flows.js';
