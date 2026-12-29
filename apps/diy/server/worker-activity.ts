// worker-activity.ts —— 按 Work 投影 worker 会话的活动（u85）。
//
// 蜂窝（侧栏）要一格看出这个 Work 的 worker 是不是在跑 / 排队 / 待答 / 出错。
// 这些事实散在几处真源（runs 在内存、queued / asks / unread 在库、上一轮结局在 turn 查表），
// 而 worker 会话又**不进 `chat.list`**（不进侧栏）—— 界面自己拼不出来。
// 所以在 `workerLeases.list` 的服务端出口统一按 Work 投影一份 `activity`（key = workId）：
//   · 每个 Work 只认**最新**那张租约（fencing token 每 Work 单调 +1，同 token 退 createdAt）；
//   · 五项事实各归最新的 worker 会话，口径与侧栏行（`queued` / `pendingAsks` / `unread` /
//     `broken`）同源 —— 不另算一套；
//   · 没有任何租约就返回空对象，一次库都不查。

import { needsAttentionOutcome, type BotOutcome } from '@diy-agent/protocol';

export interface WorkerLeaseLite {
    workId: string;
    workerBotId: string;
    sessionId: string;
    status?: string;
    fencingToken?: number;
    createdAt?: number;
}

/** 一个 Work 的 worker 会话活动（投影字段，界面的小格 / 丰富格都读这一份） */
export interface WorkerActivity {
    /** 此刻 worker 会话有 turn 在跑 */
    running: boolean;
    /** 排队中的投递数（含重启待续跑） */
    queued: number;
    /** 待答提问数（等回答） */
    pendingAsks: number;
    /** 未读条数 */
    unread: number;
    /** 上一轮要人管（needsAttentionOutcome：失败 / 截断 / 超时…；interrupted 不算） */
    broken: boolean;
}

export interface WorkerActivityDeps {
    isRunning(chatId: string, botId: string): Promise<boolean>;
    queuedByChat(): Promise<Record<string, number>>;
    pendingAsksByChat(): Promise<Record<string, string[]>>;
    unreadByChat(): Promise<Record<string, number>>;
    outcomeOf(chatId: string, botId: string): Promise<BotOutcome | undefined>;
}

function rankOf(lease: WorkerLeaseLite): readonly [number, number] {
    return [lease.fencingToken ?? 0, lease.createdAt ?? 0];
}

function isNewer(next: WorkerLeaseLite, current: WorkerLeaseLite): boolean {
    const [nextToken, nextAt] = rankOf(next);
    const [curToken, curAt] = rankOf(current);
    return nextToken > curToken || (nextToken === curToken && nextAt >= curAt);
}

/** 每个 Work 只留最新一张租约（同 Work 重派时 token 更大 / 时间更晚的胜出） */
export function latestLeaseByWork<T extends WorkerLeaseLite>(leases: readonly T[]): Map<string, T> {
    const latest = new Map<string, T>();
    for (const lease of leases) {
        const prev = latest.get(lease.workId);
        if (prev === undefined || isNewer(lease, prev)) latest.set(lease.workId, lease);
    }
    return latest;
}

/**
 * 按 Work 投影最新 worker 会话的活动。
 *
 * 返回 `{ [workId]: WorkerActivity }`：没有租约的 Work 不出键（界面按「未开工」画）。
 */
export async function workerActivityByWork(
    leases: readonly WorkerLeaseLite[],
    deps: WorkerActivityDeps,
): Promise<Record<string, WorkerActivity>> {
    const latest = latestLeaseByWork(leases);
    if (latest.size === 0) return {};
    const [queued, pendingAsks, unread] = await Promise.all([
        deps.queuedByChat(),
        deps.pendingAsksByChat(),
        deps.unreadByChat(),
    ]);
    // 逐个 Work **并发**取 running / outcome：串行 await 时 200 个 Work 就是 200 轮
    // 主进程↔store-worker 往返（每轮 ~0.7ms 起，排队时更长），并发把总时长从「和」变成「最大值」。
    const entries = await Promise.all(
        [...latest].map(async ([workId, lease]): Promise<[string, WorkerActivity]> => {
            const [running, outcome] = await Promise.all([
                deps.isRunning(lease.sessionId, lease.workerBotId),
                deps.outcomeOf(lease.sessionId, lease.workerBotId),
            ]);
            return [
                workId,
                {
                    running,
                    queued: queued[lease.sessionId] ?? 0,
                    pendingAsks: (pendingAsks[lease.sessionId] ?? []).length,
                    unread: unread[lease.sessionId] ?? 0,
                    broken: needsAttentionOutcome(outcome),
                },
            ];
        }),
    );
    return Object.fromEntries(entries);
}
