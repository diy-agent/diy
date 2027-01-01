// watch-wiring.ts —— 观测巡检的**装配层**（Work #338 u5）：apps/diy 只装配，不放规则 / 扫描实现。
//
// 三个 Watcher（引擎 = @diy-agent/watch；规则在各包）：
//   · agent ：@diy-agent/agent-watch 的 5 条规则（会话卡住 / 上一轮失败 / ask 超时 / 租约心跳 / 连续失败）
//   · work  ：@diy-agent/work 的 3 条规则（Work 停滞 / 待人验收 / 自动验收资格）
//   · wake  ：@diy-agent/watch 内置 clockGapRule（睡眠 / 时钟跳变 → onWake 对账）
//
// 接起来的三件事：
//   1) alerts 账本（@diy-agent/attention 的 AlertLedger）：finding 首见入账、消解摘账；
//   2) metrics：每一条 onFinding 记 diy_watch_findings_total{kind,severity}；
//   3) owner bot 通知与动作：Work 面 finding 落所属房间并唤醒 owner bot 一轮（由它按
//      suggestedAction 行动）；agent 面只入账（页面提醒），不唤醒被巡检的会话自己。
//      **不改账本**（flow-loop 已暂停，不复活自动挡）；ask 超时升级（AskEscalationTracker）也在
//      这里按 60s 扫（机制在 @diy-agent/attention，装配在这里）。

import {
    AlertLedger,
    AskEscalationTracker,
    DEFAULT_ASK_ESCALATION_POLICY,
    escalationText,
} from '@diy-agent/attention';
import { agentWatchRules, type AgentWatchAsk, type AgentWatchSnapshot, type AgentWatchSubject } from '@diy-agent/agent-watch';
import { recordCounter } from '@diy-agent/diy-observability';
import {
    refLinkOf,
    workItemRefIdOf,
    type ApprovalMode,
    type Author,
    type BotOutcome,
    type ChatRef,
    type FlowCatalog,
} from '@diy-agent/protocol';
import { clockGapRule, createWatcher, type Finding, type WatchScanResult, type Watcher } from '@diy-agent/watch';
import { workWatchRules, type WorkWatchItem, type WorkWatchSnapshot, type WorkWatchWork, type WorkWatchWorker } from '@diy-agent/work';

/** 巡检通知的作者（进房间时间线） */
const WATCH_AUTHOR: Author = { id: 'watch', name: 'watch', color: '#a1a1aa', role: 'system' };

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
    flowId?: string | null;
    flowCurrent?: string | null;
    approvalMode?: ApprovalMode | null;
    status: string;
    closedAt: number | null;
    workerBotId?: string | null;
    ownerBotId?: string | null;
    reviewState?: string;
    updatedAt?: number;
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

export interface WatchWiringStorePort {
    listChats(): Promise<readonly WatchChat[]>;
    listWorks(): Promise<readonly WatchWorkRow[]>;
    listWorkItems(workId: string): Promise<readonly WatchWorkItemRow[]>;
    lastItemAtByChat(chatIds?: readonly string[]): Promise<Record<string, number>>;
    pendingAsksByChat(): Promise<Record<string, string[]>>;
    queuedByChat(): Promise<Record<string, number>>;
    sessionOfBot(botId: string): Promise<string | null>;
    readonly reads: { pendingAsks(): Promise<readonly WatchPendingAskRow[]> };
}

export interface WatchActor {
    say(input: {
        text: string;
        author: Author;
        kind: 'system';
        awaitRecipients?: boolean;
        /** 统一引用快照（落 item.data.refs；Work #344 的 chip） */
        refs?: readonly ChatRef[];
        notify?: { kind: string; text: string };
    }): Promise<unknown> | unknown;
}

export interface WatchWiringDeps {
    store: WatchWiringStorePort;
    /** 取房间 actor（无返回 undefined）；只在有 finding 要通知 / 落条目时调（不懒建房间） */
    chatOf: (chatId: string) => Promise<WatchActor | undefined>;
    /** 现取的 flow 目录 + 全局审批挡默认 */
    context: () => { catalog: FlowCatalog; approvalMode: ApprovalMode };
    /** 实例级提醒账本（app 的那一份：轮次失败 / ask 升级 / wake 共用） */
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
    /** Work → 它所属的房间（通知落点） */
    workRoomIdOf: (workId: string) => Promise<string | undefined>;
    /** Work 房间内存侧是否有活在跑（只判已激活 actor 的 progressFacts） */
    workRoomRunningOf: (workId: string) => boolean;
    now?: () => number;
    log?: (level: 'info' | 'warn', text: string, data?: Record<string, unknown>) => void;
}

export interface WatchWiring {
    /** 起三个 Watcher + ask 升级扫描（幂等） */
    start(): void;
    /** 停 Watcher + ask 扫描 + 清 tracker（幂等） */
    stop(): void;
    /** 手动扫一轮（测试 / 对账用）：agent + work */
    scanOnce(): Promise<{ agent: WatchScanResult; work: WatchScanResult }>;
    /** 手动扫一轮 pending ask 升级（测试 / 对账用） */
    scanAsks(): Promise<void>;
}

const AGENT_WATCH_INTERVAL_MS = 60_000;
const WORK_WATCH_INTERVAL_MS = 60_000;
const WAKE_WATCH_INTERVAL_MS = 15_000;
const WAKE_GAP_THRESHOLD_MS = 60_000;
const WATCH_STALE_AFTER_MS = 30 * 60_000;
const WATCH_ASK_TIMEOUT_MS = 15 * 60_000;
const WATCH_LEASE_HEARTBEAT_TIMEOUT_MS = 5 * 60_000;
const WATCH_CONSECUTIVE_FAILURES = 3;
const WATCH_COOLDOWN_MS = 30 * 60_000;

const chatLabelOf = (chat: WatchChat): string => {
    const data = chat.data ?? {};
    if (typeof data['title'] === 'string' && data['title'] !== '') return data['title'];
    if (typeof data['name'] === 'string' && data['name'] !== '') return data['name'];
    return chat.id;
};

// ─── Work 面通知排版（Work #344：chip + 序号 + 字段化；通知条给纯文本）──────────

const strOf = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);
const numOf = (value: unknown): number | undefined => (typeof value === 'number' ? value : undefined);

const durationTextOf = (ms: number): string => {
    const minutes = Math.round(ms / 60_000);
    return minutes >= 1 ? `${String(minutes)} 分钟` : `${String(Math.round(ms / 1000))} 秒`;
};

interface EligibilityView {
    eligible?: boolean;
    blockers?: readonly string[];
}

function eligibilityOf(value: unknown): EligibilityView | undefined {
    if (typeof value !== 'object' || value === null) return undefined;
    const rec = value as Record<string, unknown>;
    const blockers = Array.isArray(rec['blockers'])
        ? rec['blockers'].filter((item): item is string => typeof item === 'string')
        : undefined;
    return {
        ...(typeof rec['eligible'] === 'boolean' ? { eligible: rec['eligible'] } : {}),
        ...(blockers === undefined ? {} : { blockers }),
    };
}

interface WorkNotice {
    /** 进房间时间线的 markdown（Work chip + 情况 + 建议） */
    markdown: string;
    /** 通知条 / alert 正文（纯文本，不带 markdown 表格 / 链接） */
    plain: string;
    /** 随消息落 item.data.refs 的统一引用快照 */
    refs: ChatRef[];
}

/** Work 面 finding → 通知（每条 finding 自洽；同 Work 的停滞 + 待验收已由规则合成一条） */
function workNoticeOf(finding: Finding): WorkNotice {
    const ev = finding.evidence ?? {};
    const workId = strOf(ev['workId']) ?? finding.subject;
    const workNumber = numOf(ev['workNumber']);
    const workTitle = strOf(ev['workTitle']) ?? '';
    const label =
        workNumber === undefined
            ? workTitle || workId
            : `#${String(workNumber)}${workTitle === '' ? '' : ` ${workTitle}`}`;
    const workChip = refLinkOf('task', workId, label);
    const refs: ChatRef[] = [
        {
            type: 'task',
            id: workId,
            label,
            ...(workNumber === undefined ? {} : { number: workNumber }),
            ...(workTitle === '' ? {} : { title: workTitle }),
            status: 'open',
        },
    ];
    const action = strOf(finding.suggestedAction);
    const actionMarkdown = action === undefined ? [] : [`- 建议：${action}`];
    const plainAction = action === undefined ? '' : ` · 建议：${action}`;

    if (finding.kind === 'work-stalled') {
        const blockedBy = ev['blockedBy'];
        const reason =
            typeof blockedBy === 'object' && blockedBy !== null
                ? (strOf((blockedBy as Record<string, unknown>)['reason']) ?? finding.text)
                : finding.text;
        const idleMs = numOf(ev['idleMs']);
        const duration = idleMs === undefined ? '' : ` · 停滞 ${durationTextOf(idleMs)}`;
        return {
            markdown: [`**Work ${workChip}**${duration}`, `- 情况：${reason}`, ...actionMarkdown].join('\n'),
            plain: `Work ${label}${duration} · ${reason}${plainAction}`,
            refs,
        };
    }

    if (finding.kind === 'awaiting-accept') {
        const rawItems = Array.isArray(ev['doneItems']) ? ev['doneItems'] : [];
        const chips: string[] = [];
        for (const raw of rawItems) {
            if (typeof raw !== 'object' || raw === null) continue;
            const rec = raw as Record<string, unknown>;
            const id = strOf(rec['id']);
            if (id === undefined) continue;
            const number = numOf(rec['number']);
            const title = strOf(rec['title']) ?? '';
            const itemLabel =
                number === undefined ? title || id : `#${String(number)}${title === '' ? '' : ` ${title}`}`;
            const refId = workItemRefIdOf(workId, id);
            chips.push(refLinkOf('workitem', refId, itemLabel));
            refs.push({
                type: 'workitem',
                id: refId,
                label: itemLabel,
                ...(number === undefined ? {} : { number }),
                ...(title === '' ? {} : { workitem: title }),
                status: 'done',
            });
        }
        const doneCount = numOf(ev['doneCount']) ?? chips.length;
        const pendingAsks = numOf(ev['pendingAsks']) ?? 0;
        const eligibility = eligibilityOf(ev['eligibility']);
        const idleMs = numOf(ev['idleMs']);
        const staleAfterMs = numOf(ev['staleAfterMs']) ?? WATCH_STALE_AFTER_MS;
        const stalled = idleMs !== undefined && idleMs >= staleAfterMs;
        const duration = stalled && idleMs !== undefined ? ` · 停滞 ${durationTextOf(idleMs)}` : '';
        const markdownParts: string[] = [
            `${String(doneCount)} 条 WorkItem 已标 done 等人验收${chips.length === 0 ? '' : `：${chips.join('、')}`}`,
        ];
        const plainParts: string[] = [`${String(doneCount)} 条 WorkItem 待验收`];
        if (eligibility?.eligible === true) {
            markdownParts.push('auto 挡可收');
            plainParts.push('auto 挡可收');
        } else if (eligibility?.blockers !== undefined && eligibility.blockers.length > 0) {
            const blockers = eligibility.blockers.join('；');
            markdownParts.push(blockers);
            plainParts.push(blockers);
        }
        if (pendingAsks > 0) {
            const asks = `另有 ${String(pendingAsks)} 个提问等人回答`;
            markdownParts.push(asks);
            plainParts.push(asks);
        }
        return {
            markdown: [`**Work ${workChip}** · 待人验收${duration}`, `- 情况：${markdownParts.join(' · ')}`, ...actionMarkdown].join(
                '\n',
            ),
            plain: `Work ${label} · 待人验收${duration} · ${plainParts.join(' · ')}${plainAction}`,
            refs,
        };
    }

    if (finding.kind === 'work-complete') {
        const eligibility = eligibilityOf(ev['eligibility']);
        const situation =
            eligibility?.eligible === true
                ? 'WorkItem 全部 closed、流程走完 · auto 挡可归档'
                : `WorkItem 全部 closed、流程走完 · ${eligibility?.blockers?.join('；') ?? '待人验收 / 归档'}`;
        return {
            markdown: [`**Work ${workChip}** · 流程走完`, `- 情况：${situation}`, ...actionMarkdown].join('\n'),
            plain: `Work ${label} · 流程走完 · ${situation}${plainAction}`,
            refs,
        };
    }

    return {
        markdown: [`**${finding.text}**`, ...actionMarkdown].join('\n'),
        plain:
            action === undefined ? finding.text : `${finding.text}（建议：${action}）`,
        refs: [],
    };
}

export function mountWatchWiring(deps: WatchWiringDeps): WatchWiring {
    // default-params-ok: 只读时钟缺省（纯内部调优；测试注入）
    const now = deps.now ?? Date.now;
    // default-params-ok: 日志缺省空实现（纯内部调优）
    const log = deps.log ?? ((): void => undefined);
    const addAlert = (input: Parameters<AlertLedger['add']>[0]): void => {
        if (deps.alertLedger().add(input) === undefined) return;
        deps.broadcastActivity();
    };

    // ─── 快照拼装（纯读；规则本身在各包）────────────────────────────

    const buildAgentSnapshot = async (): Promise<AgentWatchSnapshot> => {
        const [chats, queuedByChat, pendingRows] = await Promise.all([
            deps.store.listChats(),
            deps.store.queuedByChat(),
            deps.store.reads.pendingAsks(),
        ]);
        const asksByChat = new Map<string, AgentWatchAsk[]>();
        for (const row of pendingRows) {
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
        const open = works.filter((work) => work.status !== 'closed' && work.closedAt === null);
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

    // ─── finding → metrics / alerts / owner bot 通知 ─────────────────

    const alertLevelOf = (finding: Finding): 'info' | 'warn' | 'urgent' =>
        finding.severity === 'error' ? 'urgent' : finding.severity === 'warn' ? 'warn' : 'info';

    const handleFinding = async (source: 'agent' | 'work', finding: Finding): Promise<void> => {
        recordCounter('diy_watch_findings_total', [finding.kind, finding.severity]);
        const at = now();
        if (source === 'work') {
            // Work 面：落 alert + 通知所属房间唤醒 owner bot（由它按 suggestedAction 行动；不改账本）
            const notice = workNoticeOf(finding);
            const roomId = (await deps.workRoomIdOf(finding.subject)) ?? finding.subject;
            addAlert({
                id: `watch:${finding.key}`,
                kind: 'watch',
                level: alertLevelOf(finding),
                title: `${finding.kind} · ${finding.subject}`,
                body: notice.plain,
                chatId: roomId,
                at,
            });
            const actor = await deps.chatOf(roomId);
            if (actor !== undefined) {
                await actor.say({
                    text: notice.markdown,
                    author: WATCH_AUTHOR,
                    kind: 'system',
                    awaitRecipients: false,
                    ...(notice.refs.length === 0 ? {} : { refs: notice.refs }),
                    notify: { kind: 'watch', text: notice.plain },
                });
            }
            return;
        }
        const body =
            finding.suggestedAction === undefined || finding.suggestedAction === ''
                ? finding.text
                : `${finding.text}（建议：${finding.suggestedAction}）`;
        // agent 面：只入账（页面提醒），不唤醒被巡检的会话自己（避免自激）
        addAlert({
            id: `watch:${finding.key}`,
            kind: 'watch',
            level: alertLevelOf(finding),
            title: `${finding.kind} · ${finding.subject}`,
            body,
            chatId: finding.subject,
            at,
        });
    };

    const handleResolved = (source: 'agent' | 'work', finding: Finding): void => {
        const removed = deps.alertLedger().remove((alert) => alert.id === `watch:${finding.key}`);
        if (removed) deps.broadcastActivity();
        log('info', `[watch] ${source} 消解：${finding.kind} ${finding.subject}`);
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
                leaseHeartbeatTimeoutMs: WATCH_LEASE_HEARTBEAT_TIMEOUT_MS,
                consecutiveFailureThreshold: WATCH_CONSECUTIVE_FAILURES,
            }),
            cooldownMs: WATCH_COOLDOWN_MS,
            onFinding: (finding) => handleFinding('agent', finding),
            onResolved: (finding) => handleResolved('agent', finding),
            onError: (error) => log('warn', `[watch] agent 扫描错误（${error.phase}）：${error.message}`),
        });
        const work = createWatcher<WorkWatchSnapshot>({
            name: 'work-watch',
            everyMs: WORK_WATCH_INTERVAL_MS,
            now,
            readSnapshot: buildWorkSnapshot,
            rules: workWatchRules({ staleAfterMs: WATCH_STALE_AFTER_MS }),
            cooldownMs: WATCH_COOLDOWN_MS,
            onFinding: (finding) => handleFinding('work', finding),
            onResolved: (finding) => handleResolved('work', finding),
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

    // ─── ask 超时升级扫描（机制在 @diy-agent/attention；装配在这里）──────

    const askTracker = new AskEscalationTracker(DEFAULT_ASK_ESCALATION_POLICY);
    let askTimer: ReturnType<typeof setInterval> | undefined;

    const scanAsks = async (): Promise<void> => {
        let pending: readonly WatchPendingAskRow[];
        try {
            pending = await deps.store.reads.pendingAsks();
        } catch (error) {
            log('warn', 'ask 升级扫描读库失败', { error: error instanceof Error ? error.message : String(error) });
            return;
        }
        const at = now();
        const escalations = askTracker.scan(pending, at);
        for (const escalation of escalations) {
            const { title, body } = escalationText(escalation);
            const bucket = escalation.repeat ? `:${String(Math.floor(at / 60_000))}` : '';
            addAlert({
                id: `ask-escalated:${escalation.chatId}:${escalation.askId}:L${String(escalation.level)}${bucket}`,
                kind: 'ask-escalated',
                level: escalation.level === 2 ? 'urgent' : 'warn',
                title,
                body,
                chatId: escalation.chatId,
                askId: escalation.askId,
                at,
            });
        }
        const live = new Set(pending.map((ask) => ask.askId));
        const removed = deps
            .alertLedger()
            .remove((alert) => alert.kind === 'ask-escalated' && alert.askId !== undefined && !live.has(alert.askId));
        if (removed) deps.broadcastActivity();
    };

    const startAskLoop = (): void => {
        if (askTimer !== undefined) {
            clearInterval(askTimer);
            askTimer = undefined;
        }
        const run = (): void => {
            void scanAsks().catch((error: unknown) => {
                log('warn', 'ask 升级扫描失败', { error: error instanceof Error ? error.message : String(error) });
            });
        };
        run();
        askTimer = setInterval(run, DEFAULT_ASK_ESCALATION_POLICY.scanMs);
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
            askTracker.reset();
        },
        async scanOnce() {
            const [agent, work] = await Promise.all([watchers.agent.scanOnce(), watchers.work.scanOnce()]);
            return { agent, work };
        },
        scanAsks,
    };
}
