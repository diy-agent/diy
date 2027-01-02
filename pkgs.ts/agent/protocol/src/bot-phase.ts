// bot-phase.ts —— 「这个席位此刻处在哪一相位」的唯一派生点（##43，2026-11-29）。
//
// ## 先说清关系：bot 没有自己的状态机
//
// 用户 2026-11-29：「bot==session 其实就是轮次关系」。对 —— 一个席位在某个房间里
// 同一时刻最多有一轮在跑，所以它的相位是**三样现成事实的投影**，不是另起一套状态：
//
//   ① 有没有活跃轮次      ← `session.busy`（内存，`runningBots()` 给出）
//   ② 有没有 pending 提问  ← `asks.state = 'pending'`（不阻塞：问的时候那一轮早就结束了）
//   ③ 最后一轮的结局       ← `turn_facts` + 轮级事实（`turnLookup()`）
//
//                  ① 有活跃轮次
//      ┌───────────────────────────────┐
//      ▼                               │ 结束（收尾）
//   running  ──结局 ok────────────▶ idle │
//      │      └─结局 需继续────▶ needs-attention
//      │      └─结局 失败──────▶ needs-attention
//      │
//      └─（不在跑时）②有 pending 提问 ──▶ asking
//
// 三个判据的**优先级是 running > asking > needs-attention > idle**：
// 跑着的时候哪怕上一轮是错的也不催你（它自己会接着干，跑完还错下一轮才冒出来）。
//
// ## 为什么不把「排队」算进来
//
// 投递的 `pending`（排队）是**消息**的状态，不是席位的状态：一个正在跑的席位可以同时
// 排着下一条。`BotRow.queued` 是它的附带计数，不参与上面这条优先级（见 delivery.ts）。

import type { BotOutcome, BotPhase } from './types';

/**
 * 轮次结局的**几类**（供"要不要人动手"用；与 `BotOutcome` 的 7 个细值不冲突）。
 *
 * 为什么需要这一层：`BotOutcome` 是"怎么结束的"（事实），而 bot 相位要回答的是
 * "我要不要管"（判断）。两者混用就会出现「用户自己按停也算你出错」这种事。
 *
 * `needs-intervention` 与 `failure` 分开：不是运行故障（重试没用），而是**活没干完、
 * 要人响应才消解**（撞步数上限 —— 说「继续」接着干，或把任务拆小）。
 */
export type TurnOutcomeClass = 'ok' | 'user-stopped' | 'resumable' | 'needs-intervention' | 'failure';

const OUTCOME_CLASS: Readonly<Record<BotOutcome, TurnOutcomeClass>> = {
    // 正常说完
    done: 'ok',
    // 人按的停：事实，不是故障（`end-reason.ts` 的原话），所以单独一类 —— 不该跟失败并列
    interrupted: 'user-stopped',
    // 说「继续」能接着干（模型没说完）
    truncated: 'resumable',
    // 撞步数上限：活没干完 → 异常/待干预（不是可续的截断，要人响应才消解）
    'max-steps': 'needs-intervention',
    // 要人处理：查网关 / 补工具结果 / 换说法
    filtered: 'failure',
    'tool-mismatch': 'failure',
    failed: 'failure',
    // 看门狗判的超时 = 要人管（查网关 / 重发），不是"正常"
    stalled: 'failure',
};

/** 结局归类（没有结局 = 从没跑过，按 ok 处理：没东西要你看） */
export function outcomeClassOf(outcome: BotOutcome | undefined): TurnOutcomeClass {
    return outcome === undefined ? 'ok' : OUTCOME_CLASS[outcome];
}

/** 这个结局要不要占「要你看」的名额（`user-stopped` 与 `ok` 都不占） */
export function needsAttentionOutcome(outcome: BotOutcome | undefined): boolean {
    const outcomeClass = outcomeClassOf(outcome);
    return outcomeClass === 'resumable' || outcomeClass === 'needs-intervention' || outcomeClass === 'failure';
}

/**
 * 这个结局是「异常/待干预」：活没干完、要人响应才消解（撞步数上限）。
 *
 * 与 `needsAttentionOutcome` 分开：那个还包含可续的截断与运行故障；这一条只给
 * 「跨轮也要留着等人管」的判据用（见 `bot-status.ts` 的 `factOf`）。
 */
export function needsInterventionOutcome(outcome: BotOutcome | undefined): boolean {
    return outcomeClassOf(outcome) === 'needs-intervention';
}

/**
 * 席位相位 —— 唯一派生点。
 *
 * 三个输入都是现成事实，这里只做优先级，不做任何推断：
 *   · `running`  ← `runningBots()`（内存）
 *   · `asking`   ← `pendingAskRequests()` 里属于这个席位的那张
 *   · `outcome`  ← `turnLookup()`（与侧栏红图标同源）
 *
 * **注意 `needs-attention` 不包含 `interrupted`**（用户自己按停不算要你管）——
 * 这一条与 `chat.list.broken` 的旧口径不同，见 `apps/diy/server/app.ts` 那段注释。
 */
export function botPhaseOf(input: {
    running: boolean;
    asking: boolean;
    outcome?: BotOutcome | undefined;
}): BotPhase {
    if (input.running) return 'running';
    if (input.asking) return 'asking';
    if (needsAttentionOutcome(input.outcome)) return 'needs-attention';
    return 'idle';
}
