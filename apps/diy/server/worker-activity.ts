// worker-activity.ts —— 按 Work 投影执行者会话的活动（u85；2026-12-30 v3：executor = worker_bot_id ?? owner_bot_id）。
//
// 蜂窝（侧栏）要一格看出这个 Work 的 worker 是不是在跑 / 排队 / 待答 / 出错。
// 这些事实散在几处真源（runs 在内存、queued / asks / unread 在库、上一轮结局在 turn 查表），
// 而 worker 会话又**不进 `chat.list`**（不进侧栏）—— 界面自己拼不出来。
// 所以在 `works.worker.list` 的服务端出口统一按 Work 投影一份 `activity`（key = workId）：
//   · 每个 Work 的执行者就是 Work 行上的那一个（1:1；状态派生，不看生命周期列）；
//   · 五项事实各归最新的 worker 会话，口径与侧栏行（`queued` / `pendingAsks` / `unread` /
//     `broken`）同源 —— 不另算一套；
//   · 没有任何租约就返回空对象，一次库都不查。

import { needsAttentionOutcome, type BotOutcome } from '@diy-agent/protocol';

export interface WorkerLite {
    workId: string;
    workerBotId: string;
    sessionId: string;
    fencingToken?: number;
    /**
     * Work 是否已归档（closed）：归档 Work 不算活动（界面只给进行中 Work 画在跑 / 出错 / 待答）。
     * 服务端兜底（#309）：哪怕调用方把几十上百个 closed Work 都拿来要 activity，这里也直接跳过 ——
     * 否则每个 closed worker 都要一轮上一轮结局点查（生产一次扇出 147 个 turnLookup）。
     */
    closed?: boolean;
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

/**
 * 按 Work 投影最新 worker 会话的活动。
 *
 * 返回 `{ [workId]: WorkerActivity }`：没有租约的 Work 不出键（界面按「未开工」画）。
 */
export async function workerActivityByWork(
    workers: readonly WorkerLite[],
    deps: WorkerActivityDeps,
): Promise<Record<string, WorkerActivity>> {
    const latest = new Map(
        workers.filter((worker) => worker.closed !== true).map((worker) => [worker.workId, worker] as const),
    );
    if (latest.size === 0) return {};
    const [queued, pendingAsks, unread] = await Promise.all([
        deps.queuedByChat(),
        deps.pendingAsksByChat(),
        deps.unreadByChat(),
    ]);
    // 逐个 Work **并发**取 running / outcome：串行 await 时 200 个 Work 就是 200 轮
    // 主进程↔store-worker 往返（每轮 ~0.7ms 起，排队时更长），并发把总时长从「和」变成「最大值」。
    const entries = await Promise.all(
        [...latest].map(async ([workId, worker]): Promise<[string, WorkerActivity]> => {
            const [running, outcome] = await Promise.all([
                deps.isRunning(worker.sessionId, worker.workerBotId),
                deps.outcomeOf(worker.sessionId, worker.workerBotId),
            ]);
            return [
                workId,
                {
                    running,
                    queued: queued[worker.sessionId] ?? 0,
                    pendingAsks: (pendingAsks[worker.sessionId] ?? []).length,
                    unread: unread[worker.sessionId] ?? 0,
                    broken: needsAttentionOutcome(outcome),
                },
            ];
        }),
    );
    return Object.fromEntries(entries);
}
