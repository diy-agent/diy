// end-footer.ts —— 消息页脚那一行「这一轮是怎么停的」。
//
// 分工（别合并）：
//   · **页脚** = 事实的短标签，一行，稳定（`completed` 不显示 —— 正常不必说）；
//   · **notice / error 条目** = 人的解释与"该做什么"，可能多条，且会落库。
// 判据在 runtime（`entity-runtime/end-reason.ts`），这里只把判定翻成给人看的字。
//
// 放在 chat-core 而不是各 surface 里：三个 surface 显示同一句话，才谈得上"一个语义"。

import { elapsedText } from './progress';
import type { TurnEndReason } from './types';

export interface EndFooter {
    /** 短标签（一行内看完） */
    label: string;
    /**
     * 补一句：该做什么 / 上游原文。**不铺在页面上**，只作悬停提示 ——
     * 需要展开说的话由 notice / error 条目承担，页脚只留一行短标签。
     */
    detail?: string;
    /** 颜色语义：muted=人自己停的；warn=模型没说完；bad=不知道为什么停或真失败 */
    tone: 'muted' | 'warn' | 'bad';
}

/**
 * 这一轮要不要在页脚说话，说什么。
 *
 * `completed` 返回 `undefined`：**正常收尾不占页脚** —— 每条消息都挂一行"完成"
 * 只会变成噪声，而"没有那行"本身就是正常的信号。
 */
export function endFooterOf(reason: TurnEndReason | undefined): EndFooter | undefined {
    if (reason === undefined) return undefined;

    switch (reason.type) {
        case 'completed':
            return undefined;
        case 'interrupted':
            return { label: '本轮已停止', detail: '你按的停 —— 说「继续」接着来', tone: 'muted' };
        case 'context-watermark':
            return {
                label: '上下文到水位线，本轮被打断',
                detail: '系统会自动压缩后接着干（不用你说「继续」）',
                tone: 'muted',
            };
        case 'max-tokens':
            return {
                label: '被输出上限截断',
                detail: `max_tokens=${reason.maxOutputTokens ?? '?'} —— 说「继续」可接上`,
                tone: 'warn',
            };
        case 'max-steps':
            return {
                label: '撞到步数上限',
                detail: `max_steps=${reason.maxSteps ?? '?'} —— 说「继续」可接上`,
                tone: 'warn',
            };
        case 'filtered':
            return { label: '被内容策略拦截', detail: '换个说法再问，或换个模型', tone: 'warn' };
        case 'tool-mismatch':
            return { label: '工具结果没回来', detail: '说「继续」重跑这一步', tone: 'warn' };
        // 失联：我们**知道**在等谁、空了多久（与 `unknown` 区分：那个是不知道）
        case 'stalled':
            return { label: '本轮失联', detail: stalledDetail(reason), tone: 'bad' };
        case 'error':
            return { label: '本轮失败', detail: undefined, tone: 'bad' };
        case 'unknown':
            return { label: '不明原因中断', detail: unknownDetail(reason), tone: 'bad' };
        default:
            return { label: '本轮结束（未知状态）', tone: 'bad' };
    }
}

/** 「等 X 时 N 秒没进展」——两件事都是运行时真的知道的（progress.ts） */
function stalledDetail(reason: TurnEndReason): string {
    const what = reason.awaiting === undefined ? '一路' : awaitingLabel(reason.awaiting);
    const idle = reason.idleMs === undefined ? '' : ` ${Math.round(reason.idleMs / 1000)}s`;
    return `${what}${idle} 没进展，已中止 —— 点「重试」重发这一句；总在这一步断就查网关超时`;
}

/** 机器码 → 短标签（与 entity-runtime 的 `awaiting` 一一对应；两边不共享代码，只共享词汇） */
function awaitingLabel(awaiting: string): string {
    if (awaiting === 'model-stream') return '等模型回话';
    if (awaiting === 'compact') return '压缩上下文';
    if (awaiting.startsWith('tool:')) return `${awaiting.slice('tool:'.length)} 在跑`;
    return awaiting;
}

function unknownDetail(reason: TurnEndReason): string {
    switch (reason.note) {
        case 'no-finish':
            return '没收到结束信号（流被掐断 / 进程被杀），已按失败处理 —— 点「重试」重发这一句';
        case 'empty-output':
            return '模型一个字都没说就结束了，已按失败处理 —— 点「重试」重发这一句';
        default:
            return `上游给的收尾原因我们不认识（${reason.note ?? '无'}），已按失败处理`;
    }
}

// ─── 轮次底部行：结算摘要 ───────────────────────────────────────
//
// 用户 2026-11-24 的诉求：一轮的「状态 → 结算」只说一次，位置在**轮次最下面一行**，
// 和「开始于 / 已用」是同一段时间的两种说法。此前它散在三处：消息头的时刻、正文末尾的
// 「执行中 Ns」、页脚的结局标签 —— 于是同一轮在屏幕上有三个时间、两处状态。
//
// 这一行的结构（两个 surface 都照它画，2026-12-21 紧凑化）：
//   `<图标>·<紧凑事实…>·YYYY-MM-DD HH:mm`（如 `<✓>·2m16s·870k·$0.044·2026-12-21 11:20`）
// 完整事实（`N tokens` / 步数 / 工具次数 / 重试）放悬停 title（`settleFactsOf`）。
// 标签与文案的唯一实现在这里；颜色（tone）与图标由 surface 决定。

/** 结算行左侧的标签：正常收尾也要一个词（`完成`），因为这一行本来就只属于「结束了的轮」 */
export interface TurnSettle {
    label: string;
    detail?: string;
    tone: 'muted' | 'warn' | 'bad';
}

/**
 * 这一轮结束了吗、结束得怎么样。
 *
 * `undefined` = 还在跑（没有 `endedAt`）—— 调用方该画「正在调用 bash… 44s」而不是结算行。
 * 注意 `endFooterOf(completed)` 返回 undefined（页脚不说话），但结算行**要**说「完成」：
 * 那是"这一轮到此为止"的分界，没有它，用户看到的就是一段话孤零零停在那里。
 */
export function turnSettleOf(
    turn: { endedAt?: number; reason?: TurnEndReason; handedOff?: boolean } | undefined,
): TurnSettle | undefined {
    if (turn?.endedAt === undefined) return undefined;
    // step_next 交接：这一轮正常结束、已安排下一轮 —— 别写「完成」，那会读成「整个活干完了」
    if (turn.handedOff === true && (turn.reason === undefined || turn.reason.type === 'completed')) {
        return { label: '已交接下一轮', tone: 'muted' };
    }
    const footer = endFooterOf(turn.reason);
    return footer ?? { label: '完成', tone: 'muted' };
}

/**
 * 结算行的事实片段（不含标签）：耗时 / tokens / 步数 / 工具次数。
 *
 * 只写**真的有数**的那几项：拿 0 占位会让「步数 0」和「不知道步数」长得一样，
 * 而这一行的每条信息都该是能拿来说事的（用户原话：拿 step 数看本轮跑了多少）。
 */
export function settleFactsOf(
    turn:
        | {
              startedAt?: number;
              endedAt?: number;
              usage?: { inputTokens: number; outputTokens: number };
              /** 本轮花费（USD）；缺失 = 模型无价目 / 没报用量，不写 $0 */
              cost?: number;
              /** 计价快照：有它就能区分「未定价」与「这轮没记」 */
              pricing?: { readonly rates?: unknown };
              toolCalls?: number;
              /** 本轮重试记录（缺省 = 没重试过；`used > 0` 才写进事实片段） */
              retries?: { readonly used: number };
              reason?: TurnEndReason;
          }
        | undefined,
): string[] {
    if (turn?.endedAt === undefined) return [];
    const facts: string[] = [];
    if (turn.startedAt !== undefined) facts.push(elapsedText(turn.endedAt - turn.startedAt));
    const usage = turn.usage;
    if (usage !== undefined) {
        const total = usage.inputTokens + usage.outputTokens;
        // 全 0 视为没报（有的网关 steps 里不报 usage）：别写「0 tokens」冒充事实
        if (total > 0) facts.push(`${tokenText(total)} tokens`);
    }
    // 钱紧跟 tokens：两个数说的是同一件事（这一轮用了多少），分开看会对不上。
    // 三种情形分开说：有金额 / 有计价快照但没价目（未定价）/ 老数据没记过（什么都不说）
    if (turn.cost !== undefined) facts.push(moneyText(turn.cost));
    else if (turn.pricing !== undefined && turn.pricing.rates === undefined) facts.push('未定价');
    const steps = turn.reason?.steps;
    if (steps !== undefined && steps > 0) facts.push(`${steps} 步`);
    const calls = turn.toolCalls ?? turn.reason?.toolCalls;
    if (calls !== undefined && calls > 0) facts.push(`${calls} 次工具`);
    // 重试次数放在最后：它是「为什么这轮这么久」的解释，不是这一轮干了什么。
    // 只在真重试过时出现 —— 写「重试 0 次」等于给每轮加一行噪音。
    const retries = turn.retries?.used ?? 0;
    if (retries > 0) facts.push(`重试 ${String(retries)} 次`);
    return facts;
}

/**
 * 结算行**可见**的紧凑事实：耗时 / tokens（`870k`，不带 `tokens` 后缀）/ 金额（或`未定价`）。
 *
 * 2026-12-21 用户裁：结算行收成 `<图标>·2m16s·870k·$0.044·2026-12-21 11:20` ——
 * 步数 / 工具次数 / 重试不进可见行，只在悬停 title 里（`settleFactsOf` 给完整那份）。
 */
export function settleCompactFactsOf(
    turn: Parameters<typeof settleFactsOf>[0],
): string[] {
    if (turn?.endedAt === undefined) return [];
    const facts: string[] = [];
    if (turn.startedAt !== undefined) facts.push(elapsedText(turn.endedAt - turn.startedAt));
    const usage = turn.usage;
    if (usage !== undefined) {
        const total = usage.inputTokens + usage.outputTokens;
        if (total > 0) facts.push(tokenText(total));
    }
    if (turn.cost !== undefined) facts.push(moneyText(turn.cost));
    else if (turn.pricing !== undefined && turn.pricing.rates === undefined) facts.push('未定价');
    return facts;
}

/**
 * 轮次**还在跑**时的用量事实：tokens 与金额（2026-12-08 用户要求）。
 *
 * 与 `settleFactsOf` 的区别：那个要求 `endedAt` 已到（结算才能写耗时 / 步数），
 * 这里只报「到现在已经花了多少」—— 每一刻都是一个已经发生的真数（服务端每步推一次），
 * 所以它可以在轮次没跑完时显示。
 */
export function liveUsageFactsOf(
    turn: { usage?: { inputTokens: number; outputTokens: number }; cost?: number } | undefined,
): string[] {
    const facts: string[] = [];
    const usage = turn?.usage;
    if (usage !== undefined) {
        const total = usage.inputTokens + usage.outputTokens;
        // 全 0 = 网关没报（不是「没用」）——别写「0 tokens」冒充事实（与 settleFactsOf 同一判据）
        if (total > 0) facts.push(`${tokenText(total)} tokens`);
    }
    if (turn?.cost !== undefined) facts.push(moneyText(turn.cost));
    return facts;
}

/**
 * 金额文本（USD，models.dev 原生币种，不换汇）。
 *
 * 按量级换档（结算行只有一格宽）：
 *   `$0` / `<$0.0001` / `$0.0031` / `$0.031` / `$1.23`
 * 小于 1/10000 美元写「<$0.0001」而不是「$0.0000」—— 后者看起来像免费，其实是「有花费但太小」。
 */
export function moneyText(cost: number): string {
    if (!Number.isFinite(cost) || cost < 0) return '—';
    if (cost === 0) return '$0';
    if (cost < 0.0001) return '<$0.0001';
    if (cost < 0.01) return `$${cost.toFixed(4)}`;
    if (cost < 1) return `$${cost.toFixed(3)}`;
    return `$${cost.toFixed(2)}`;
}

/** `980` / `12.4k` / `1.2M` —— 结算行只有一格宽，五位以上数字读起来没意义 */
export function tokenText(n: number): string {
    if (n < 1000) return String(Math.round(n));
    if (n < 1_000_000) {
        const k = n / 1000;
        // 100k 以上不再留小数点：`12.4k` 是给人看的量级，`125.3k` 只是噪音
        return `${k >= 100 ? Math.round(k) : k.toFixed(1)}k`;
    }
    return `${(n / 1_000_000).toFixed(1)}M`;
}
