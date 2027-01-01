// ask-escalation.ts —— ask 卡超时升级（Work #331 u2 / D1+D3 统一机制）的纯判据与状态机。
//
// 事故（2026-12-31）：gh 401 的 ask 卡在房间里 3h45 没人看见，5 次空转烧钱。
// 根因不是「卡片不显示」，是**没有任何人/机制在等久了之后提醒人**。
//
// 口径：
//   · 服务端扫描 pending ask（真源：chat_asks），按等待时长分级升级：
//       - 第一次（`firstMs` 之后）：普通提醒（level 1）
//       - 第二次（`secondMs` 之后）：升级提醒（level 2 = 置顶/强提醒）
//       - 之后每 `repeatMs` 再提醒一次（仍是 level 2，`repeat: true`）
//   · 判据是**时间 + 已通知到第几级**（无持久化：进程重启后从时长重新算，最坏重提醒一次）；
//   · 「合入后待重启」也走同一套：它就是一个 ask（同一扫描、同一升级）。
//
// 纯函数 + tracker 分开放：策略（常量 / 注入）可以被测试直接钉住。

/** 升级策略（毫秒） */
export interface AskEscalationPolicy {
    /** 多久之后第一次提醒（缺省 5 分钟） */
    firstMs: number;
    /** 多久之后升级为强提醒（缺省 15 分钟；≥ firstMs） */
    secondMs: number;
    /** 强提醒之后每隔多久重复（缺省 30 分钟） */
    repeatMs: number;
    /** 扫描间隔（缺省 60s，与 work-steps 扫描器同档） */
    scanMs: number;
}

// default-params-ok: 纯内部调优（ask 超时提醒阈值 / 后台扫描间隔）
export const DEFAULT_ASK_ESCALATION_POLICY: AskEscalationPolicy = {
    firstMs: 5 * 60_000,
    secondMs: 15 * 60_000,
    repeatMs: 30 * 60_000,
    scanMs: 60_000,
};

/** 一条待答提问（扫描输入；来自 `store.reads.pendingAsks()`） */
export interface PendingAsk {
    askId: string;
    chatId: string;
    at: number;
    question: string;
    owner?: string;
}

/** 一次升级提醒（扫描输出） */
export interface AskEscalation {
    askId: string;
    chatId: string;
    question: string;
    /** 等了多少毫秒 */
    ageMs: number;
    /** 1 = 提醒；2 = 强提醒（置顶/二次提醒） */
    level: 1 | 2;
    /** 同一级内的重复提醒（不是升级） */
    repeat: boolean;
}

/**
 * 这一条 pending ask 此刻要不要提醒 / 升级（纯函数；不读时钟、不存状态）。
 *
 * `state` 是这个 ask 上次通知到哪一级（0 = 还没提醒过）与上次提醒时刻。
 * 返回 undefined = 这次扫描不提醒。
 */
export function escalationDecision(input: {
    ageMs: number;
    state: { level: number; lastNotifiedAt?: number };
    now: number;
    policy: AskEscalationPolicy;
}): { level: 1 | 2; repeat: boolean } | undefined {
    const { ageMs, state, now, policy } = input;
    const second = Math.max(policy.secondMs, policy.firstMs);
    if (state.level <= 0) {
        if (ageMs >= second) return { level: 2, repeat: false };
        if (ageMs >= policy.firstMs) return { level: 1, repeat: false };
        return undefined;
    }
    if (state.level === 1) {
        if (ageMs >= second) return { level: 2, repeat: false };
        return undefined;
    }
    // 已经到过 level 2：按 repeatMs 重复强提醒（同一级）
    const last = state.lastNotifiedAt ?? 0;
    return now - last >= policy.repeatMs ? { level: 2, repeat: true } : undefined;
}

/**
 * 升级状态机：扫一批 pending ask，给出本轮该发的提醒，并更新「已通知到第几级」。
 *
 * 不在 pending 里了（被答 / 被撤）→ 状态自动清掉（不会无限涨）。
 */
export class AskEscalationTracker {
    private readonly state = new Map<string, { level: number; lastNotifiedAt: number }>();
    private readonly policy: AskEscalationPolicy;

    constructor(policy: AskEscalationPolicy = DEFAULT_ASK_ESCALATION_POLICY) {
        this.policy = policy;
    }

    /** 扫一遍；返回本轮要提醒的条目 */
    scan(pending: readonly PendingAsk[], now: number = Date.now()): AskEscalation[] {
        const live = new Set(pending.map((ask) => ask.askId));
        for (const askId of [...this.state.keys()]) {
            if (!live.has(askId)) this.state.delete(askId);
        }
        const out: AskEscalation[] = [];
        for (const ask of pending) {
            const ageMs = Math.max(0, now - ask.at);
            const prev = this.state.get(ask.askId) ?? { level: 0, lastNotifiedAt: 0 };
            const decision = escalationDecision({
                ageMs,
                state: { level: prev.level, lastNotifiedAt: prev.lastNotifiedAt },
                now,
                policy: this.policy,
            });
            if (decision === undefined) continue;
            this.state.set(ask.askId, { level: decision.level, lastNotifiedAt: now });
            out.push({
                askId: ask.askId,
                chatId: ask.chatId,
                question: ask.question,
                ageMs,
                level: decision.level,
                repeat: decision.repeat,
            });
        }
        return out;
    }

    /** 已经通知到的级别（测试 / 排障读） */
    levelOf(askId: string): number {
        return this.state.get(askId)?.level ?? 0;
    }

    /** 忘掉某条（如已答） */
    forget(askId: string): void {
        this.state.delete(askId);
    }

    reset(): void {
        this.state.clear();
    }
}

import type { AskInput } from '@diy-agent/agent-tools-contracts';

/**
 * 「已合入待重启」的 ask 卡片（Work #331 u2 / D1+D3 统一）：合入后生产进程仍是旧代码，
 * 需要人手动重启才生效。它就是一个普通 pending ask —— 走同一张卡、同一套超时升级扫描。
 *
 * 选项不自动重启（重启只能人手动，见 rule/dev 与 dev-flow-pr-review）；回答只供记录。
 */
export function pendingRestartAskInput(input: { commit?: string; note?: string } = {}): AskInput {
    const commit = input.commit?.trim() ?? '';
    const suffix = commit === '' ? '' : `（${commit}）`;
    const note = input.note?.trim() ?? '';
    return {
        questions: [
            {
                id: 'q1',
                kind: 'choice',
                question: `新代码已合入${suffix}，需要重启 diy 生产实例后才生效。现在重启吗？`,
                options: [
                    { value: 'restart', label: '我去重启' },
                    { value: 'later', label: '稍后再说' },
                ],
            },
        ],
        note: note === '' ? '[pending-restart] 合入后待重启' : `[pending-restart] ${note}`,
    };
}

/** 升级提醒的文案（服务端拼标题/正文，与 UI 通知口径一致） */
export function escalationText(escalation: AskEscalation): { title: string; body: string } {
    const minutes = Math.max(1, Math.round(escalation.ageMs / 60_000));
    const head = escalation.repeat ? '仍在等你回答' : escalation.level === 2 ? '提问升级提醒' : '提问等待提醒';
    const title = `${head}（已等 ${String(minutes)} 分钟）`;
    const body = escalation.question === '' ? '有一条提问还没回答' : escalation.question;
    return { title, body };
}

