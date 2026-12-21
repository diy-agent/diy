// view.ts —— 会话区看**哪一面**：对话（Chat）还是执行（Trace）。
//
// 用户 2026-12-09：
//   「可以做成 dsh 类似的 Chat/Trajectory 2 个 view，我们可以叫 **trace**，
//     然后用技术监控的形式表现会话，更贴近实际运行机制」
//
// 为什么这里是**一个 prop**、不是一个 store（第一版做错过）：
// 这排 tab 属于宿主（工作台的**区域视图**）—— `pages.tsx` 里 `对话` / `产物` 早已是
// `defineView({ area: 'conversation' })`，标题栏按 area 自动生成 tab。
// 我起初另写了一个 `ViewTabs` 模块 store 挂进标题栏，结果同一行出现了两组
// 「对话」：`对话 | 产物` + `对话 | 执行`（用户 2026-12-09 当场指出）。
//
// 交给宿主的好处不只是「少一组 tab」：切 tab = **导航**，于是后退 / 刷新 / 贴链接
// 全都不用额外写（这就是 `SettingsBody` 那排段 tab 的做法）。
// 所以这一层只声明「有哪两种看法」，选哪个由宿主的地址决定。

/** 会话区的看法：对话 / 执行（已发生） / 下次请求（预估） / debug（trace span 树） / 原始消息 */
export type ConversationView = 'chat' | 'trace' | 'next' | 'debug' | 'messages';

export const DEFAULT_CONVERSATION_VIEW: ConversationView = 'chat';
