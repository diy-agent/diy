// event-kinds.ts —— 事件类型的**登记表**（2026-12-10，u235 步 E-2）。
//
// 为什么要有它：用户 2026-12-10 定的判据是「**有读端才许落**」（会话里要看到的才进事件流）。
// 但代码里「落一条事件」只是一行 `appendEvent`，谁都能随手加一个 kind —— 加了没人读，
// 事件流就又多一种「只是历史噪声」的东西。实测生产那 13 种事件里已经有一批是这么来的。
//
// 所以这里把「现在有哪些 kind、各自谁在读」写在一处：
//   · `appendEvent` 遇到未登记的 kind 会打一行 warn（不拦写入 —— 数据的价值高于守卫，
//     但作者会在测试输出里立刻看到它，然后来这里登记或重新想想要不要落）；
//   · 测试 `event-kinds.test.ts` 钉住「当前生产者的清单」与「每种都写了读端」。

/**
 * 已登记的事件类型 → **谁在读它**（一句话，写不出读端就别加）。
 *
 * 键用**完整 kind**；带变量的那几类（日志按实体类型、账本、投递、提问）在下面单独列。
 */
export const EVENT_KINDS: Readonly<Record<string, string>> = {
    // ── 投递：只有异常终态（2026-12-10 用户裁：中间态是投递自己的账，不参与会话） ──
    'delivery.failed': '侧栏「投递失败」与排障时的送达事实（生产 3256 条里 17 条）',
    'delivery.cancelled': '同上；撤回/被顶掉时的终态',

    // ── 提问：事件流是唯一真源（asks 表已删，迁移 071） ──
    'ask.asked': '`deriveAsks` / `pendingAsksByRoom`（会话里的提问卡片与侧栏 ? 角标）',
    'ask.answered': '`deriveAsks`（回答过的提问卡片）',
    'ask.cancelled': '`deriveAsks`（过期 / 撤回的提问卡片）',

    // ── 账本：账本页与 `unit_history` 工具 ──
    'task.unit.added': '账本页 / `unit_history` 工具 / 产物归属回溯',
    'task.unit.updated': '同上',
    'task.unit.dropped': '同上',

    // ── 日志：UI「日志」栏（`journalOf`）与 agent 的上下文（`journal.entries`） ──
    // 2026-12-11（u242 ④）：以前按实体类型分 `task/project/workflow.journal` 三种，
    // 但读端只按 `subject` 取、类型对读者没有信息量 —— 合成一个 `journal`（历史行由迁移 087 归一）。
    journal: '「日志」栏（`journalOf`）+ 下一轮 system 的 `journal` 节（三处实体类型共用一个 kind）',
};

/**
 * 认不认识这个 kind。
 *
 * 目前没有「插件事件」（`<plugin_id>/<kind>`）的调用方 —— 真出现时在这里放行，
 * 而不是放宽成「任意带点的字符串」，那样登记表就白写了。
 */
export function isKnownEventKind(kind: string): boolean {
    return Object.prototype.hasOwnProperty.call(EVENT_KINDS, kind);
}

/** 测试用：断言「这几种 kind 全部登记过」（把生产者清单写进测试里，改一处就红一次） */
export function unknownKindsOf(kinds: readonly string[]): string[] {
    return kinds.filter((kind) => !isKnownEventKind(kind));
}
