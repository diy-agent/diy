// watch-wiring.ts —— 观测巡检的**装配层**（Work #338 u5；Work #347 u1 · 状态式收件箱 v0 lab 原型）。
//
// 三个 Watcher（引擎 = @diy-agent/watch；规则在各包）：
//   · agent ：@diy-agent/agent-watch 的 4 条规则（会话卡住 / 上一轮失败 / ask 超时 / 连续失败）
//   · work  ：@diy-agent/work 的 3 条规则（Work 停滞 / 待人验收 / 自动验收资格）
//   · wake  ：@diy-agent/watch 内置 clockGapRule（睡眠 / 时钟跳变 → onWake 对账）
//
// 2027-01-01 用户新方向（#347 u1 · 状态式收件箱）：
//   1) **收件箱是状态式、不是消息流**：一条 = 一个当前仍成立的问题（`watch_incidents` 表，
//      身份指纹 = kind + subject，**不含阈值**）；条件消失 → 自动 resolved；
//      status = open | resolved | ignored(reason)。没有 severity / 未读计数。
//   2) **规则归并 3 种 kind**：`stalled`（session-stuck / turn-failed / consecutive-failures /
//      work-stalled 合成一条，差异放 evidence）、`ask_pending`（ask 超时，≥15min）、
//      `ready`（awaiting-accept / work-complete）。
//   3) **Work 加 intent: active | parked**（默认 active）；watch 只扫 open && active 的 Work。
//   4) **OS 通知只发 ask_pending 首次一次**（记 notified_at 防重，落 AlertLedger 弹一次）；
//      其它只进收件箱。不往房间 say、不唤醒任何 bot。
//   5) **删**：lease-heartbeat 规则（租约早废了）、wake 的 actor.say（#1450 已去）。

import { agentWatchRules, type AgentWatchAsk, type AgentWatchSnapshot, type AgentWatchSubject } from '@diy-agent/agent-watch';
import { AlertLedger } from '@diy-agent/attention';
import { recordCounter } from '@diy-agent/diy-observability';
import type {
    ApplyWatchIncidentsInput,
    ApplyWatchIncidentsResult,
    WatchIncidentKind,
    WatchIncidentPresent,
    WatchSubjectKind,
} from '@diy-agent/entity-runtime'; // unit-boundary-ok: app 层巡检装配直接吃 entity-runtime 的收件箱 store 类型
import type { ApprovalMode, BotOutcome, FlowCatalog } from '@diy-agent/protocol';
import { clockGapRule, createWatcher, type WatchScanResult, type Watcher } from '@diy-agent/watch';
import {
    workWatchRules,
    type WorkWatchItem,
    type WorkWatchSnapshot,
    type WorkWatchWork,
    type WorkWatchWorker,
} from '@diy-agent/work';

// ─── 端口（组合根只给读 / 通知的最小面；store 的 AsyncStore 结构满足）──────────

export interface WatchChat {
    id: string;
    botId?: string;
    data?: Record<string, unknown>;
}

export interface WatchWorkRow {
    id: string;
    number: number;
    title: string;
    projectId: string;
    flowId?: string | null;
    flowCurrent?: string | null;
    approvalMode?: ApprovalMode | null;
    status: string;
    closedAt: number | null;
    workerBotId?: string | null;
    ownerBotId?: string | null;
    reviewState?: string;
    updatedAt?: number;
    /** Work 意图（#347 u1）：active（默认）| parked（watch 不扫） */
    intent?: string | null;
}

export interface WatchWorkItemRow {
    id: string;
    number: number;
    workitem: string;
    status: 'open' | 'done' | 'closed';
    updatedAt: number;
}

export interface WatchPendingAskRow {
    askId: string;
    chatId: string;
    at: number;
    question: string;
    owner?: string;
}

export interface WatchWorkLink {
    workId: string;
    workNumber: number | null;
    workTitle: string;
    projectId: string | null;
    sessionId?: string | null;
}

export interface WatchWiringStorePort {
    listChats(): Promise<readonly WatchChat[]>;
    listWorks(): Promise<readonly WatchWorkRow[]>;
    listWorkItems(workId: string): Promise<readonly WatchWorkItemRow[]>;
    lastItemAtByChat(chatIds?: readonly string[]): Promise<Record<string, number>>;
    pendingAsksByChat(): Promise<Record<string, string[]>>;
    queuedByChat(): Promise<Record<string, number>>;
    sessionOfBot(botId: string): Promise<string | null>;
    readonly reads: { pendingAsks(): Promise<readonly WatchPendingAskRow[]> };
    /** 状态式收件箱：同 fingerprint upsert + 本轮消失的 resolve（store 里的 watch_incidents） */
    applyWatchIncidents(input: ApplyWatchIncidentsInput): Promise<ApplyWatchIncidentsResult>;
    markWatchIncidentNotified(fingerprint: string, at: number): Promise<void>;
}

export interface WatchWiringDeps {
    store: WatchWiringStorePort;
    /** 现取的 flow 目录 + 全局审批挡默认 */
    context: () => { catalog: FlowCatalog; approvalMode: ApprovalMode };
    /** 实例级提醒账本（app 的那一份：ask 首次通知 / 轮次失败 / 唤醒共用） */
    alertLedger: () => AlertLedger;
    /** 提醒变了 → 推一次全局活动帧 */
    broadcastActivity: () => void;
    /** 睡眠 / 时钟跳变醒来后的对账（app 的回调） */
    onWake: (gapMs: number, at: number) => void | Promise<void>;
    /** 会话此刻有轮在跑（内存侧；不懒建） */
    runningOf: (chatId: string, botId: string) => Promise<boolean>;
    /** 正在跑的那一轮最近一次活动时刻（epoch ms；无则 undefined） */
    activityAtOf: (chatId: string, botId: string) => number | undefined;
    /** 上一轮结局（cached lookup） */
    turnOf: (chatId: string, botId: string) => Promise<{ outcome?: BotOutcome; at?: number; message?: string } | undefined>;
    /** 执行者会话 activity（running / queued / broken） */
    executorActivityOf: (input: {
        sessionId: string;
        botId: string;
    }) => Promise<{ running: boolean; queued: number; broken: boolean }>;
    /** Work → 它所属的房间（必要时用） */
    workRoomIdOf: (workId: string) => Promise<string | undefined>;
    /** Work 房间内存侧是否有活在跑（只判已激活 actor 的 progressFacts） */
    workRoomRunningOf: (workId: string) => boolean;
    /** 会话（worker session）→ 它所属的 Work 链接信息（可点跳 Work / 显示 Work 标题用） */
    workLinkOfChat?: (chatId: string) => Promise<WatchWorkLink | undefined>;
    now?: () => number;
    log?: (level: 'info' | 'warn', text: string, data?: Record<string, unknown>) => void;
}

export interface WatchWiring {
    /** 起三个 Watcher + ask 扫描（幂等） */
    start(): void;
    /** 停 Watcher + ask 扫描（幂等） */
    stop(): void;
    /** 手动扫一轮（测试 / 对账用）：agent + work */
    scanOnce(): Promise<{ agent: WatchScanResult; work: WatchScanResult }>;
    /** 手动扫一轮 pending ask（≥15min → ask_pending 收件箱条目 + 首次 OS 通知） */
    scanAsks(): Promise<void>;
}

const AGENT_WATCH_INTERVAL_MS = 60_000;
const WORK_WATCH_INTERVAL_MS = 60_000;
const WAKE_WATCH_INTERVAL_MS = 15_000;
const WAKE_GAP_THRESHOLD_MS = 60_000;
const WATCH_STALE_AFTER_MS = 30 * 60_000;
const WATCH_ASK_TIMEOUT_MS = 15 * 60_000;
const WATCH_CONSECUTIVE_FAILURES = 3;
const WATCH_ASK_SCAN_INTERVAL_MS = 60_000;
// 收件箱里 ask_pending 的入箱 + 首次 OS 通知线（≥15min）
const ASK_PENDING_THRESHOLD_MS = 15 * 60_000;

const chatLabelOf = (chat: WatchChat): string => {
    const data = chat.data ?? {};
    if (typeof data['title'] === 'string' && data['title'] !== '') return data['title'];
    if (typeof data['name'] === 'string' && data['name'] !== '') return data['name'];
    return chat.id;
};

const strOf = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);
const numOf = (value: unknown): number | undefined => (typeof value === 'number' ? value : undefined);

const minutesOf = (ms: number): string => {
    const minutes = Math.round(ms / 60_000);
    return minutes >= 1 ? `${String(minutes)} 分钟` : `${String(Math.round(ms / 1000))} 秒`;
};

const workLabelOf = (number: number | null | undefined, title: string): string =>
    typeof number === 'number' ? `#${String(number)} ${title}`.trim() : title;

/** 指纹：kind + subject（**不含阈值**；去重 / 状态认它） */
const fingerprintOf = (kind: WatchIncidentKind, subjectKind: WatchSubjectKind, subjectId: string): string =>
    `${kind}:${subjectKind}:${subjectId}`;

const AGENT_STALLED_KINDS = new Set(['session-stuck', 'turn-failed', 'consecutive-failures']);

export function mountWatchWiring(deps: WatchWiringDeps): WatchWiring {
    // default-params-ok: 只读时钟缺省（纯内部调优；测试注入）
    const now = deps.now ?? Date.now;
    // default-params-ok: 日志缺省空实现（纯内部调优）
    const log = deps.log ?? ((): void => undefined);

    const addAlert = (input: Parameters<AlertLedger['add']>[0]): void => {
        if (deps.alertLedger().add(input) === undefined) return;
        deps.broadcastActivity();
    };
    const removeAlert = (id: string): void => {
        const removed = deps.alertLedger().remove((alert) => alert.id === id);
        if (removed) deps.broadcastActivity();
    };

    // 快照拼装时顺手记下的展示信息（指纹用不到，进收件箱 title / 可点跳）
    const chatLabels = new Map<string, string>();
    const workLinks = new Map<string, WatchWorkLink>();
    /** 这一轮有待答 ask 的 chat（agent 面：同一 chat 有 pending ask 时不再额外报 stalled） */
    const pendingAskChats = new Set<string>();

    // ─── 快照拼装（纯读；规则本身在各包）────────────────────────────

    const buildAgentSnapshot = async (): Promise<AgentWatchSnapshot> => {
        const [chats, queuedByChat, pendingRows] = await Promise.all([
            deps.store.listChats(),
            deps.store.queuedByChat(),
            deps.store.reads.pendingAsks(),
        ]);
        pendingAskChats.clear();
        const asksByChat = new Map<string, AgentWatchAsk[]>();
        for (const row of pendingRows) {
            pendingAskChats.add(row.chatId);
            const list = asksByChat.get(row.chatId) ?? [];
            list.push({
                askId: row.askId,
                at: row.at,
                ...(row.question === '' ? {} : { question: row.question }),
                ...(row.owner === undefined ? {} : { owner: row.owner }),
            });
            asksByChat.set(row.chatId, list);
        }
        const subjects: AgentWatchSubject[] = [];
        for (const chat of chats) {
            const botId = chat.botId ?? '';
            if (botId === '') continue;
            chatLabels.set(chat.id, chatLabelOf(chat));
            const asks = asksByChat.get(chat.id) ?? [];
            const queued = queuedByChat[chat.id] ?? 0;
            const rawRunning = await deps.runningOf(chat.id, botId);
            // parent 小注（u2 review）：等 ask / 排队的会话不算「在跑」—— 防 stuckSession 误报
            const running = rawRunning && asks.length === 0 && queued === 0;
            const lastActivityAt = running ? deps.activityAtOf(chat.id, botId) : undefined;
            const turn = await deps.turnOf(chat.id, botId);
            const lastTurn =
                turn?.outcome === undefined
                    ? undefined
                    : {
                          outcome: turn.outcome,
                          endedAt: turn.at ?? now(),
                          ...(turn.message === undefined || turn.message === '' ? {} : { message: turn.message }),
                      };
            subjects.push({
                subject: chat.id,
                label: chatLabelOf(chat),
                botId,
                running,
                queued,
                ...(lastActivityAt === undefined ? {} : { lastActivityAt }),
                ...(lastTurn === undefined ? {} : { lastTurn }),
                pendingAsks: asks,
            });
        }
        return { at: now(), subjects };
    };

    const buildWorkSnapshot = async (): Promise<WorkWatchSnapshot> => {
        const { catalog, approvalMode } = deps.context();
        const [works, lastItem, pendingAsksByChat, queuedByChat] = await Promise.all([
            deps.store.listWorks(),
            deps.store.lastItemAtByChat(),
            deps.store.pendingAsksByChat(),
            deps.store.queuedByChat(),
        ]);
        // Work #347 u1：只扫 open && intent=active 的 Work（parked 不打扰）
        const open = works.filter(
            (work) =>
                work.status !== 'closed' &&
                work.closedAt === null &&
                (work.intent ?? 'active') !== 'parked',
        );
        const items: WorkWatchWork[] = await Promise.all(
            open.map(async (work): Promise<WorkWatchWork> => {
                const rows = await deps.store.listWorkItems(work.id);
                const workItems: WorkWatchItem[] = rows.map((item) => ({
                    id: item.id,
                    number: item.number,
                    workitem: item.workitem,
                    status: item.status,
                    updatedAt: item.updatedAt,
                }));
                const workerBotId = work.workerBotId ?? null;
                const ownerBotId = work.ownerBotId ?? null;
                const executorBotId = workerBotId ?? ownerBotId;
                const executorSessionId =
                    workerBotId === null ? null : await deps.store.sessionOfBot(workerBotId).catch(() => null);
                workLinks.set(work.id, {
                    workId: work.id,
                    workNumber: work.number,
                    workTitle: work.title,
                    projectId: work.projectId ?? null,
                    sessionId: executorSessionId,
                });
                const live =
                    executorBotId !== null && executorSessionId !== null
                        ? await deps.executorActivityOf({ sessionId: executorSessionId, botId: executorBotId })
                        : undefined;
                const worker: WorkWatchWorker | null =
                    executorBotId === null
                        ? null
                        : {
                              botId: executorBotId,
                              kind: workerBotId === null ? 'owner' : 'worker',
                              sessionId: executorSessionId,
                              reviewState: work.reviewState ?? 'not_requested',
                              ...(live === undefined ? {} : { running: live.running, queued: live.queued }),
                              ...(live?.broken === true ? { broken: true } : {}),
                              updatedAt: work.updatedAt ?? 0,
                          };
                const lastItemAt = lastItem[work.id];
                const askCount = pendingAsksByChat[work.id]?.length ?? 0;
                const queuedCount = queuedByChat[work.id] ?? 0;
                const lastLedgerAt = [
                    ...workItems.map((item) => item.updatedAt),
                    ...(work.updatedAt === undefined ? [] : [work.updatedAt]),
                ].reduce((max, at) => (at > max ? at : max), 0);
                return {
                    id: work.id,
                    number: work.number,
                    title: work.title,
                    flowId: work.flowId ?? null,
                    flowCurrent: work.flowCurrent ?? null,
                    approvalMode: work.approvalMode ?? null,
                    closed: false,
                    workItems,
                    worker,
                    activity: {
                        ...(lastItemAt === undefined ? {} : { lastItemAt }),
                        ...(askCount > 0 ? { pendingAsks: askCount } : {}),
                        ...(queuedCount > 0 ? { queued: queuedCount } : {}),
                        ...(lastLedgerAt > 0 ? { lastLedgerAt } : {}),
                        ...(deps.workRoomRunningOf(work.id) ? { running: true } : {}),
                    },
                };
            }),
        );
        return { catalog, approvalMode, works: items };
    };

    // ─── finding → 收件箱（3 种 kind；同 fingerprint upsert / 消失 resolve）──

    const applyIncidents = async (input: ApplyWatchIncidentsInput): Promise<ApplyWatchIncidentsResult> =>
        deps.store.applyWatchIncidents(input);

    /** agent 面：session-stuck / turn-failed / consecutive-failures → stalled（subject = chat） */
    const handleAgentScan = async (result: WatchScanResult): Promise<void> => {
        if (result.errors.some((error) => error.phase === 'snapshot')) return;
        const grouped = new Map<string, WatchIncidentPresent>();
        for (const finding of result.findings) {
            if (!AGENT_STALLED_KINDS.has(finding.kind)) continue;
            const chatId = finding.subject;
            // 同一 chat 有待答 ask → 交给 ask_pending 收件箱条目（同一根因不重复；
            // Work #347 u1 回归：turn-failed / consecutive-failures 也可能与 pending ask 同时中）
            if (pendingAskChats.has(chatId)) continue;
            const fingerprint = fingerprintOf('stalled', 'chat', chatId);
            const existing = grouped.get(fingerprint);
            const evidence: Record<string, unknown> = { ...(existing?.evidence ?? {}) };
            const sources = Array.isArray(evidence['sources']) ? [...(evidence['sources'] as string[])] : [];
            if (!sources.includes(finding.kind)) sources.push(finding.kind);
            evidence['sources'] = sources;
            if (finding.kind === 'session-stuck') {
                const idleMs = numOf(finding.evidence?.['idleMs']);
                if (idleMs !== undefined) evidence['idleMs'] = idleMs;
                const lastActivityAt = numOf(finding.evidence?.['lastActivityAt']);
                if (lastActivityAt !== undefined) evidence['lastActivityAt'] = lastActivityAt;
            } else if (finding.kind === 'turn-failed') {
                const outcome = strOf(finding.evidence?.['outcome']);
                const endedAt = numOf(finding.evidence?.['endedAt']);
                if (outcome !== undefined) {
                    evidence['lastTurn'] = {
                        outcome,
                        ...(endedAt === undefined ? {} : { endedAt }),
                        ...(strOf(finding.evidence?.['message']) === undefined
                            ? {}
                            : { message: strOf(finding.evidence?.['message']) }),
                    };
                }
            } else if (finding.kind === 'consecutive-failures') {
                const count = numOf(finding.evidence?.['consecutiveFailures']);
                if (count !== undefined) evidence['consecutiveFailures'] = count;
            }
            if (existing === undefined) {
                grouped.set(fingerprint, {
                    fingerprint,
                    kind: 'stalled',
                    subjectKind: 'chat',
                    subjectId: chatId,
                    title: chatLabels.get(chatId) !== undefined ? `房间「${chatLabels.get(chatId)}」` : `会话 ${chatId}`,
                    evidence,
                });
            } else {
                existing.evidence = evidence;
            }
        }
        // 挂到 Work 的会话（worker session）：补 work 链接 + 标题
        const present: WatchIncidentPresent[] = [];
        for (const item of grouped.values()) {
            const link = await deps.workLinkOfChat?.(item.subjectId).catch(() => undefined);
            if (link !== undefined) {
                item.workId = link.workId;
                item.workNumber = link.workNumber;
                item.projectId = link.projectId;
                item.sessionId = item.subjectId;
                item.title = `Work ${workLabelOf(link.workNumber, link.workTitle)}`;
            }
            present.push(item);
        }
        const applied = await applyIncidents({
            at: result.at,
            kinds: ['stalled'],
            subjectKinds: ['chat'],
            present,
        });
        if (applied.changed) deps.broadcastActivity();
    };

    /** work 面：work-stalled → stalled；awaiting-accept / work-complete → ready（subject = work） */
    const handleWorkScan = async (result: WatchScanResult): Promise<void> => {
        if (result.errors.some((error) => error.phase === 'snapshot')) return;
        const grouped = new Map<string, WatchIncidentPresent>();
        for (const finding of result.findings) {
            const ev = finding.evidence ?? {};
            const workId = strOf(ev['workId']) ?? finding.subject;
            const workNumber = numOf(ev['workNumber']) ?? null;
            const workTitle = strOf(ev['workTitle']) ?? '';
            const link = workLinks.get(workId);
            const kind: WatchIncidentKind =
                finding.kind === 'work-stalled' ? 'stalled' : finding.kind === 'awaiting-accept' || finding.kind === 'work-complete' ? 'ready' : 'stalled';
            const fingerprint = fingerprintOf(kind, 'work', workId);
            const title = `Work ${workLabelOf(workNumber ?? link?.workNumber ?? null, workTitle || link?.workTitle || workId)}`;
            const base: WatchIncidentPresent = {
                fingerprint,
                kind,
                subjectKind: 'work',
                subjectId: workId,
                workId,
                workNumber: workNumber ?? link?.workNumber ?? null,
                projectId: link?.projectId ?? null,
                sessionId: link?.sessionId ?? null,
                title,
                evidence: {},
            };
            const evidence: Record<string, unknown> = { ...(grouped.get(fingerprint)?.evidence ?? {}) };
            if (finding.kind === 'work-stalled') {
                const idleMs = numOf(ev['idleMs']);
                if (idleMs !== undefined) evidence['idleMs'] = idleMs;
                if (ev['blockedBy'] !== undefined) evidence['blockedBy'] = ev['blockedBy'];
                evidence['state'] = 'work-stalled';
            } else if (finding.kind === 'awaiting-accept') {
                const doneCount = numOf(ev['doneCount']);
                if (doneCount !== undefined) evidence['doneCount'] = doneCount;
                if (ev['doneItems'] !== undefined) evidence['doneItems'] = ev['doneItems'];
                const idleMs = numOf(ev['idleMs']);
                if (idleMs !== undefined) evidence['idleMs'] = idleMs;
                const pendingAsks = numOf(ev['pendingAsks']);
                if (pendingAsks !== undefined) evidence['pendingAsks'] = pendingAsks;
                if (ev['approvalMode'] !== undefined) evidence['approvalMode'] = ev['approvalMode'];
                if (ev['eligibility'] !== undefined) evidence['eligibility'] = ev['eligibility'];
                evidence['state'] = 'awaiting-accept';
            } else if (finding.kind === 'work-complete') {
                const closed = numOf(ev['closed']);
                if (closed !== undefined) evidence['closed'] = closed;
                if (ev['approvalMode'] !== undefined) evidence['approvalMode'] = ev['approvalMode'];
                if (ev['eligibility'] !== undefined) evidence['eligibility'] = ev['eligibility'];
                evidence['state'] = 'work-complete';
            }
            const existing = grouped.get(fingerprint);
            if (existing === undefined) {
                grouped.set(fingerprint, { ...base, evidence });
            } else {
                existing.evidence = evidence;
            }
        }
        const applied = await applyIncidents({
            at: result.at,
            kinds: ['stalled', 'ready'],
            subjectKinds: ['work'],
            present: [...grouped.values()],
        });
        if (applied.changed) deps.broadcastActivity();
    };

    const buildWatchers = (): { agent: Watcher; work: Watcher; wake: Watcher } => {
        const agent = createWatcher<AgentWatchSnapshot>({
            name: 'agent-watch',
            everyMs: AGENT_WATCH_INTERVAL_MS,
            now,
            readSnapshot: buildAgentSnapshot,
            rules: agentWatchRules({
                stuckAfterMs: WATCH_STALE_AFTER_MS,
                askTimeoutMs: WATCH_ASK_TIMEOUT_MS,
                consecutiveFailureThreshold: WATCH_CONSECUTIVE_FAILURES,
            }),
            cooldownMs: 0,
            onFinding: (finding) => {
                recordCounter('diy_watch_findings_total', [finding.kind, finding.severity]);
            },
            // 状态式账本：每轮都以扫描结果 upsert/resolve（不靠 onFinding 首见，否则持续中的条目不更新）
            onScan: (result) => handleAgentScan(result),
            onError: (error) => log('warn', `[watch] agent 扫描错误（${error.phase}）：${error.message}`),
        });
        const work = createWatcher<WorkWatchSnapshot>({
            name: 'work-watch',
            everyMs: WORK_WATCH_INTERVAL_MS,
            now,
            readSnapshot: buildWorkSnapshot,
            rules: workWatchRules({ staleAfterMs: WATCH_STALE_AFTER_MS }),
            cooldownMs: 0,
            onFinding: (finding) => {
                recordCounter('diy_watch_findings_total', [finding.kind, finding.severity]);
            },
            onScan: (result) => handleWorkScan(result),
            onError: (error) => log('warn', `[watch] work 扫描错误（${error.phase}）：${error.message}`),
        });
        const wake = createWatcher<null>({
            name: 'wake',
            everyMs: WAKE_WATCH_INTERVAL_MS,
            now,
            readSnapshot: () => null,
            rules: [clockGapRule({ thresholdMs: WAKE_GAP_THRESHOLD_MS })],
            onFinding: (finding) => {
                recordCounter('diy_watch_findings_total', [finding.kind, finding.severity]);
                const gapMs =
                    typeof finding.evidence?.['sinceLastScanMs'] === 'number'
                        ? finding.evidence['sinceLastScanMs']
                        : 0;
                void Promise.resolve(deps.onWake(gapMs, now())).catch((error: unknown) => {
                    log('warn', '[watch] wake 对账失败', {
                        error: error instanceof Error ? error.message : String(error),
                    });
                });
            },
            onError: (error) => log('warn', `[watch] wake 扫描错误（${error.phase}）：${error.message}`),
        });
        return { agent, work, wake };
    };

    const watchers = buildWatchers();

    // ─── ask_pending 扫描（≥15min；首次 OS 通知一次）────────────────────

    let askTimer: ReturnType<typeof setInterval> | undefined;

    const scanAsks = async (): Promise<void> => {
        let pending: readonly WatchPendingAskRow[];
        try {
            pending = await deps.store.reads.pendingAsks();
        } catch (error) {
            log('warn', 'ask 扫描读库失败', { error: error instanceof Error ? error.message : String(error) });
            return;
        }
        const at = now();
        const byChat = new Map<string, WatchPendingAskRow[]>();
        for (const row of pending) {
            const ageMs = at - row.at;
            if (ageMs < ASK_PENDING_THRESHOLD_MS) continue;
            const list = byChat.get(row.chatId) ?? [];
            list.push(row);
            byChat.set(row.chatId, list);
        }
        const present: WatchIncidentPresent[] = [];
        const byFingerprint = new Map<string, { present: WatchIncidentPresent; asks: WatchPendingAskRow[] }>();
        for (const [chatId, rows] of byChat) {
            const fingerprint = fingerprintOf('ask_pending', 'chat', chatId);
            const link = await deps.workLinkOfChat?.(chatId).catch(() => undefined);
            const title =
                link !== undefined
                    ? `Work ${workLabelOf(link.workNumber, link.workTitle)}`
                    : chatLabels.get(chatId) !== undefined
                      ? `房间「${chatLabels.get(chatId)}」`
                      : `会话 ${chatId}`;
            const item: WatchIncidentPresent = {
                fingerprint,
                kind: 'ask_pending',
                subjectKind: 'chat',
                subjectId: chatId,
                ...(link === undefined
                    ? {}
                    : {
                          workId: link.workId,
                          workNumber: link.workNumber,
                          projectId: link.projectId,
                          sessionId: chatId,
                      }),
                title,
                evidence: {
                    count: rows.length,
                    asks: rows.slice(0, 5).map((row) => ({
                        askId: row.askId,
                        question: row.question.slice(0, 120),
                        ageMs: at - row.at,
                        ...(row.owner === undefined ? {} : { owner: row.owner }),
                    })),
                },
            };
            present.push(item);
            byFingerprint.set(fingerprint, { present: item, asks: rows });
        }
        const applied = await applyIncidents({
            at,
            kinds: ['ask_pending'],
            subjectKinds: ['chat'],
            present,
        });
        for (const fingerprint of applied.resolvedFingerprints) removeAlert(`watch:${fingerprint}`);
        for (const fingerprint of applied.notifyAskFingerprints) {
            const entry = byFingerprint.get(fingerprint);
            if (entry === undefined) continue;
            const firstAsk = entry.asks[0];
            const questions = entry.asks
                .slice(0, 3)
                .map((row) => (row.question === '' ? '一条提问' : row.question.slice(0, 80)))
                .join('；');
            const body = `${entry.present.title} 有 ${String(entry.asks.length)} 个提问已等 ${minutesOf(at - (firstAsk?.at ?? at))} 没人回答：${questions}`;
            addAlert({
                id: `watch:${fingerprint}`,
                kind: 'watch',
                level: 'warn',
                title: `有提问等你回答 · ${entry.present.title}`,
                body,
                chatId: entry.present.subjectId,
                ...(firstAsk === undefined ? {} : { askId: firstAsk.askId }),
                at,
            });
            await deps.store.markWatchIncidentNotified(fingerprint, at);
        }
        if (applied.changed || applied.notifyAskFingerprints.length > 0) deps.broadcastActivity();
    };

    const startAskLoop = (): void => {
        if (askTimer !== undefined) {
            clearInterval(askTimer);
            askTimer = undefined;
        }
        const run = (): void => {
            void scanAsks().catch((error: unknown) => {
                log('warn', 'ask 扫描失败', { error: error instanceof Error ? error.message : String(error) });
            });
        };
        run();
        askTimer = setInterval(run, WATCH_ASK_SCAN_INTERVAL_MS);
        askTimer.unref?.();
    };

    return {
        start() {
            watchers.agent.start();
            watchers.work.start();
            watchers.wake.start();
            startAskLoop();
        },
        stop() {
            watchers.agent.stop();
            watchers.work.stop();
            watchers.wake.stop();
            if (askTimer !== undefined) {
                clearInterval(askTimer);
                askTimer = undefined;
            }
        },
        async scanOnce() {
            const [agent, work] = await Promise.all([watchers.agent.scanOnce(), watchers.work.scanOnce()]);
            return { agent, work };
        },
        scanAsks,
    };
}
