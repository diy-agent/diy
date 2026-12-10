// retry.ts —— 「重发这一轮」要的那句话从哪来。
//
// 失败卡上的「重试」= 把**这一轮人说的话**再发一遍（不是重放工具调用、不是回滚历史）：
// 上游 429 / 连接超时 / 停摆这类失败，重发同一句是唯一有意义的动作。
//
// 归属：消息列表在 chat-core 里就是 `TimelineEntry[]`，所以「往前找最近一条 user」这件事
// 放在这里 —— 两面（shadcn / 以后的其它面）都该拿到同一句，不能各找各的。

import type { TimelineEntry } from './timeline';

/** 一条条目的正文（text part 拼起来）—— 与 surface 里的拼法一致 */
function textOf(entry: TimelineEntry): string {
    return entry.parts.map((part) => (part.kind === 'text' ? part.text : '')).join('').trim();
}

/**
 * 某条 bot 消息之前**最近一条人话**的正文（重发用）。
 *
 * 找不到（历史被裁到只剩 bot 消息 / 老数据）返回 `undefined` —— 调用方据此**不显示重试按钮**：
 * 给一个点了没反应的按钮，比没有按钮更糟。
 */
export function retryTextOf(entries: readonly TimelineEntry[], key: string): string | undefined {
    const index = entries.findIndex((entry) => entry.key === key);
    if (index < 0) return undefined;
    for (let i = index - 1; i >= 0; i -= 1) {
        const entry = entries[i]!;
        if (entry.kind !== 'user') continue;
        const text = textOf(entry);
        // 只有附件、没有文字的那一轮：重发会把图丢了 —— 宁可不出按钮（说清楚在 title 里）
        return text === '' ? undefined : text;
    }
    return undefined;
}

// ── 「还在重试」的显示算术（2026-12-06）─────────────────────────────
//
// 放在 chat-core 而不是组件里：这两个函数是「界面显示得准不准」的**全部依据**，
// 它们要能被直测（不挂 React、不挂假时钟）。组件只负责画。

import type { TurnRetryState } from './reduce';

/**
 * 还剩多少毫秒到下一次重发。
 *
 * 为 0 = 已经该重发了（可能服务端正在发请求，下一条事实还没到）；负数夹到 0 ——
 * 界面上出现「-3s 后」比不显示更糟。
 */
export function retryRemainMsOf(retry: TurnRetryState, now: number): number {
    return Math.max(0, retry.at + retry.delayMs - now);
}

/**
 * 「还在重试」的**显示窗口**：`at + delayMs` 之后这次退避就走完了、服务端已经开始重发，
 * 再挂着「第 N 次重试 · 0s 后」就是在说假话 —— 而它还会一直挂到这一轮结束
 * （store 只在 `turn.end` 清 `retrying`），一轮跑几分钟，人就以为卡在「第 1 次」上不动。
 *
 * 2026-12-11 用户报：「第 1/5 次重试 … 重试后如果继续，状态并没有消失」。实测那个任务的
 * journal：第 1 次重试之后这一轮继续跑了 3 分半（正常产出 + 用量在涨），界面上那行
 * 却整段都在 —— 不是「还在重试」，是「显示没关」。
 *
 * 宽限 1.5s：`at` 是客户端收到时刻，服务端从发出那一刻起等 `delayMs`，两边差几百毫秒
 * 会让窗口过早关闭，界面闪一下「执行中」再回到「重试中」。
 */
export const RETRY_WINDOW_GRACE_MS = 1_500;

/** 这次退避的窗口何时关（epoch ms） */
export function retryWindowEndOf(retry: TurnRetryState): number {
    return retry.at + retry.delayMs + RETRY_WINDOW_GRACE_MS;
}

/**
 * 此刻还该显示「重试中」吗。
 *
 * 判据 = 还在这次退避的窗口内。窗口过了就是三种之一：重发已发出（在等首字）、
 * 又失败（下一条 `retry` 事实会带着更大的 `attempt` 到）、或这一轮已经结束
 * （`turn.end` 已经清掉它）—— 三种都不该再写「第 N 次重试 · 还要等几秒」。
 *
 * **不在这里删 store 里的状态**：它仍是「这一轮重试过」的事实（窗口过期 ≠ 没发生），
 * 只是不该继续当「正在进行」画出来（结算行的「重试 N 次」读的是另一份数据）。
 */
export function isRetryingAt(retry: TurnRetryState | undefined, now: number): boolean {
    return retry !== undefined && now < retryWindowEndOf(retry);
}

/**
 * 倒计时的文案：`4s` / `1s` / `0s`。
 *
 * **向上取整**：还剩 200ms 时显示「1s」而不是「0s」—— 后者看起来像卡住了。
 * 也只有秒级：重试的等待是 2~32s 量级，用 `elapsedText` 那套 `1m03s` 档位是杀鸡用牛刀。
 */
export function retryCountdownText(remainMs: number): string {
    return `${String(Math.ceil(Math.max(0, remainMs) / 1000))}s`;
}

/**
 * 「重试中」那一行的**完整文案**（界面唯一出处）。
 *
 * 形状照用户原话（「第 1 次重试...」）：`第 2/5 次重试 · 上游限流 · 4s 后`。
 * 三个信息缺一不可 —— 第几次（还要忍多久）/ 为什么（是不是我配错了）/ 等多久（要不要现在走开）。
 *
 * **为什么在客户端拼**（2026-12-06 评审后定的）：这一行里的秒数每秒自走，
 * 而服务端只在发起重试那一刻给一个静态的 `delayMs`。服务端拼出来的字符串当场就过期，
 * 所以真正的拼接只能在这里；服务端只给事实（`TurnRetry`：次数 / 上限 / code / reason / delayMs）。
 *
 * `remainMs` 传当前还剩多少（`retryRemainMsOf` 算），不是 `delayMs` ——
 * 两者只在刚发起时相等，之后一个变一个不变。
 */
export function retryLineOf(retry: TurnRetryState, remainMs: number): string {
    const label = `第 ${String(retry.attempt)}/${String(retry.max)} 次重试`;
    // 倒计时归零 ≠ 立刻重发：退避等完了，请求**已经发出去**、在等首字 —— 这时写「0s 后」
    // 读起来像卡住（2026-12-11 用户报的就是这一格）。
    const wait =
        retry.delayMs > 0 ? (remainMs > 0 ? `${retryCountdownText(remainMs)} 后` : '正在重发') : '立刻重发';
    return `${label} · ${retry.reason} · ${wait}`;
}

/**
 * 失败卡上要不要给「重试」按钮。
 *
 * **判据只有一条：有没有可重发的人话**（`retryText !== undefined`）。
 * 与 `facts.retryable` 无关 —— 那一条管的是**自动**重试。
 *
 * 2026-12-06 用户裁（需求原话）：「无法识别的错误就不要重试了，直接停下报错，
 * **但提供重试按钮供人去点即可**」。自动重试拿不准的事，人可能拿得准：
 * `app/unknown` 也许只是上游抖了一下，也许是我们没认出来的可自愈错误 ——
 * 这时给他一个按钮，让他自己决定，比替他关掉这条路好。
 *
 * 反过来，没有可重发的原文时（纯附件轮 / 历史被裁到只剩 bot 消息）**不给**：
 * 一个点了没反应的按钮比没有按钮更糟（`retryTextOf` 已为此返回 undefined）。
 *
 * 为什么把它放在这里而不是内联在 JSX 里：这是一条**产品判据**，内联的话
 * 只能在整棵 Surface 里测（要造 store / 房间 / 条目），实测就被迫靠肉眼。抽出来之后
 * 两个 surface（现在的 shadcn、以后别的）也必须调它 —— 判据只有一份。
 */
export function canManualRetry(retryText: string | undefined): boolean {
    return retryText !== undefined && retryText.trim() !== '';
}

/**
 * 这颗「重试」到底该不该出现 —— 在 `canManualRetry` 之上再加**这条错值不值得重发**。
 *
 * 用户 2026-12-10：「有些失败不需要重试，直接失败，比如额度不足 / 429 本来就是访问太多了」。
 * 这些情况下按钮点了也是同样的错：额度要等重置、429 要等退避 —— 给按钮等于教人撞墙。
 *
 * 不重发的三类（其余一律给，含 `app/unknown`：人可能比判据拿得准，见 `canManualRetry`）：
 *   · 429 / 上游限流 —— 是「等一等」不是「再试一次」
 *   · 额度不足 —— 要换模型 / 等重置，重发不会好
 *   · 上下文超窗（`origin === 'context'`）—— 重发还是同一份超长上下文
 */
export function shouldOfferRetry(
    facts: { readonly code: string; readonly origin: string; readonly httpStatus?: number } | undefined,
    message: string,
    retryText: string | undefined,
): boolean {
    if (!canManualRetry(retryText)) return false;
    if (facts?.httpStatus === 429 || facts?.code === 'gateway/429') return false;
    if (facts?.origin === 'context') return false;
    if (/额度|配额不足|quota|insufficient[_-]?quota|balance/i.test(message)) return false;
    return true;
}

/*
 * 这里**没有**「已重试 N 次仍未成功」那种整句（2026-12-06 评审后删）。
 *
 * 写过一版 `retryExhaustedText`，只有测试引用 —— 因为界面上**没有一个地方要这句话**：
 *   · 结算行写的是「重试 N 次」（`settleFactsOf` 的事实片段，不是句子）；
 *   · 失败卡按用户裁定不列重试史，只有一句人话 + 「重试」按钮；
 *   · 底行那行「第 N/M 次重试 · …」在成功后就消失了（过程不上墙）。
 * 留一份没人调的字符串函数，就是等着它和界面漂开 —— 同一类问题这一轮已经踩过一次
 * （服务端那份 `retryProgressText` 与界面各拼一套、措辞已不一致）。
 * 真需要「试了 N 次都不行」的那句话时再加，那时它会有调用方。
 */
