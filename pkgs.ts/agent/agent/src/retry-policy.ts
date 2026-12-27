// retry-policy.ts —— 「这一轮要不要重试 / 退避多久 / 第几次」的**唯一判据**（2026-12-06）。
//
// 为什么单独一个文件：以前这套判断散在 session.ts 的三个 if 里（transport 2 次、stall 2 次、
// overflow 1 次），每个 if 自带一套常量与文案，于是「界面要显示第几次」这件事在三个地方
// 各写一遍就必然漂。现在收成一处：**判据、预算、退避、人话**都从这里出。
//
// ## WorkItem（2026-12-06 用户原话）
//
//   「无法识别的错误就不要重试了，直接停下报错，但提供重试按钮供人去点即可，
//     重试策略可以指数退避策略重试 5 次，但需要显性化 UI 体现，比如『第 1 次重试...』
//     这种，并且显示特殊标志，代表并未出错退出，还在重试」
//
// 三条落在这里：
//   ① **无法识别 = 不重试**（`app/unknown` → `retryable: false`，判据本来就在 `errors.ts`）；
//   ② 可重试的五类共用一个预算：网络 / 429 / 408 / 5xx / 上下文超窗（压完再发也算一次）；
//   ③ 退避是指数（2s 起翻倍），**每一次都要能被界面说成「第 N 次」**。
//
// ## 为什么 stall（首包停摆）也进这个预算
//
// 它的可重试性与 transport 完全同源（`emittedInCall === false` ⇒ 一个字没发出去 ⇒ 重发安全），
// 分开算的结果是「同一个上游，网络错重试 5 次、超时重试 2 次」—— 人得记两套数。
// 合并后只有一个问题「还能不能再来一次」，界面也只有一种「重试中」。

import type { ErrorFacts } from './types';

/**
 * 一轮最多重试几次（**不含**第一次尝试）。
 *
 * 5 次 × 2s 起翻倍 = 2 + 4 + 8 + 16 + 32 ≈ 62s 的纯等待。这个数要能覆盖「网关抖 1 分钟」
 * 这种最常见的长尾，又不能长到「用户以为卡死了」—— 62s 是实测下来两端都还站得住的位置。
 */
export const MAX_RETRIES = 5;

/** 第一次退避（毫秒）；之后每次翻倍 */
export const BASE_BACKOFF_MS = 2_000;

/**
 * 单次退避的上限（毫秒）。
 *
 * 2026-12-06 评审后改成 32s：原值 30s 把第 5 次从 32s 悄悄截成 30s，
 * 与用户拍板的「5 次 × 2s 起翻倍，总等待 ≈ 62s」不一致（`backoffMsOf(5)` 返回 30000）。
 * 改回真正的 32s 之后，5 次的退避就是 2/4/8/16/32 = 62s，与裁定的数字逐个对上 ——
 * 「封顶」这件事本身留着（防止以后调大 `MAX_RETRIES` 时出现 8 分钟的等待），
 * 只是不让它去改当前这套预算的实际值。
 *
 * 判据：`backoffMsOf(MAX_RETRIES)` 必须等于 `BASE_BACKOFF_MS × 2 ** (MAX_RETRIES - 1)`
 * （单测 `retry-policy.test.ts` 锁住了这条 —— 否则「预算 5 次 / 总 62s」只是注释里的说法）。
 */
export const MAX_BACKOFF_MS = BASE_BACKOFF_MS * 2 ** (MAX_RETRIES - 1);

/** 这一轮为什么重试（也决定 UI 那句人话，见 `retryReasonText`） */
export type RetryCause = 'network' | 'gateway' | 'rate-limit' | 'overflow' | 'prefix' | 'stall';

/** 上次失败的可重试事实（None = 不要重试） */
export interface RetryDecision {
    readonly cause: RetryCause;
    /** 机器码（`gateway/500` / `network/EPIPE` / `context/overflow` / `stall/first`） */
    readonly code: string;
}

/**
 * 失败事实 → 要不要重试。
 *
 * **判据只有一条**：`facts.retryable`。它不是「猜的」—— `errors.ts` 的 `errorFactsOf`
 * 已经按「先确定的、后模糊的」把类别分好了，并明确写着「宁愿说不认识，也不要把 401
 * 说成可重试」（那会让人对着一个永远不会成功的请求反复点重试）。
 *
 * 所以这里**不再自己看错误文案**：多一处正则就多一处与 `errors.ts` 漂开的机会。
 */
export function retryCauseOf(facts: ErrorFacts | undefined): RetryDecision | undefined {
    if (facts === undefined) return undefined;
    // 超窗是个特例：`errors.ts` 把它的 `retryable` 标成 false（**原意**是「别再原样重发」——
    // 那句话对，原样重发确实还是超窗）。2026-12-06 用户裁：压掉一段历史再发算一次重试，
    // 也走同一个可见机制 —— 所以这里单认 `context/overflow`，其余仍只看 `retryable`。
    if (facts.origin === 'context' && facts.code === 'context/overflow') {
        return { cause: 'overflow', code: facts.code };
    }
    if (facts.retryable !== true) return undefined;
    const cause: RetryCause =
        facts.origin === 'network' ? 'network' : facts.httpStatus === 429 ? 'rate-limit' : 'gateway';
    return { cause, code: facts.code };
}

/**
 * 首包停摆 → 要不要重试。
 *
 * 与上面分开是因为它没有 `ErrorFacts`（停摆不是「上游回了个错」，是「上游什么都没回」，
 * 事实只有时长与时段）。安全性判据仍是那条：**这次尝试一个字都没发出去**。
 */
export function stallRetryCauseOf(
    stall: { phase: string; emittedInCall?: boolean } | undefined,
): RetryDecision | undefined {
    if (stall === undefined) return undefined;
    // 工具时段重跑会重复副作用；已经吐过字重发会出现两遍话 —— 两者都不重试
    if (stall.phase === 'tool') return undefined;
    if (stall.emittedInCall !== false) return undefined;
    return { cause: 'stall', code: `stall/${stall.phase}` };
}

/**
 * 第 `attempt` 次重试前该等多久（`attempt` 从 1 起）。
 *
 * 2s → 4s → 8s → 16s → 32s（封顶 30s 时第 5 次是 30s）。指数退避是标准做法：
 * 上游过载时，所有客户端同时重试会把恢复中的服务再打崩一次（thundering herd）。
 */
export function backoffMsOf(attempt: number, baseMs: number): number {
    const ms = baseMs * 2 ** Math.max(0, attempt - 1);
    return Math.min(ms, MAX_BACKOFF_MS);
}

/** 现在还能不能再来一次（`used` = 已经重试过几次） */
export function canRetry(used: number, max: number): boolean {
    return used < max;
}

/**
 * 「本来会重发、但这一轮已经有产出 ⇒ 没重发」时的失败文案。
 *
 * `friendlyError()` 是通用句（它在错误层，不知道整轮有没有产出），对传输失败直接写
 * 「会重发一次」。而重发的安全性只看「本次尝试一个字都没发出去」：一圈跑过 26 次工具
 * 之后 EPIPE，重发会把 26 次工具重跑一遍 —— 不能重发。两句口径打架时以**真发生的事**为准
 * （2026-12-13 自查 turn-mxlp2uc6：页面写「会重发一次」，而 `turns.reason` 里 retries 是 0）。
 */
export function declinedResendText(cause: RetryCause): string {
    return `${retryReasonText(cause)}，但这一轮已经跑过工具（重发会重复执行），所以没有自动重发 —— 说「继续」接着来。`;
}

/** 重试的人话（结算行 / 失败卡 / 日志共用一句，避免三处各写一版） */
export function retryReasonText(cause: RetryCause): string {
    switch (cause) {
        case 'network':
            return '请求没送达';
        case 'rate-limit':
            return '上游限流';
        case 'gateway':
            return '上游服务端错误';
        case 'overflow':
            return '上下文超窗（压完重发）';
        case 'prefix':
            return '缓存前缀预检未过（换段重建后重发）';
        case 'stall':
            return '上游没有响应';
    }
}

/*
 * 这里**不拼「第 N/M 次重试 · …」那一行的完整文案**（2026-12-06 评审后删）。
 *
 * 写过一版 `retryProgressText` / `retryExhaustedText`，结果一个调用方都没有 ——
 * 因为那一行要的是「还剩几秒」而不是「等多久」：界面上秒数每秒自走，
 * 服务端只能在发起重试那一刻给一个静态的 `delayMs`，拼出来的字符串当场就会过期。
 * 所以真正的拼接只能发生在客户端（`chat-core/src/retry.ts` 的 `retryLineOf`），
 * 这里留一份平行实现就是两份真源，迟早漂开（评审实测：界面说「上游服务端错误」，
 * 这份说「上游限流」—— 因为输入一个是 code 一个是 cause）。
 *
 * 服务端只管给**事实**：次数 / 上限 / 机器码 / 人话原因 / 等待时长（`retryReasonText`
 * 就够，它是 `TurnRetry.reason` 的唯一出处）。怎么排版是界面的决定。
 */
