// agent-timeline.ts —— 通用 agent 协议（AgentSnapshot / AgentItem）→ chat-core TimelineEntry[]（批 19 / u64）。
//
// 数据适配层（不是第二份渲染）：demo 等只认 agent-protocol 的宿主把快照条目喂给这一份，再交给
// ChatViewSurface 渲染（与 diy legacy / 共享面同一棵渲染树）。
//
// 规则对齐 chat-core.buildTimeline 的最小语义：
//   · 人消息各自成条（user）；
//   · 同一轮 + 同一作者（bot）的条目并成一条 assistant（chat / reasoning / tool / ask / error 进 parts）；
//   · 无作者的 notice / 轮级 error 各自成条（notice / error）。

import type {
    AgentAskRequest,
    AgentAttachmentRef,
    AgentAuthor,
    AgentItem,
    AgentSnapshot,
} from '@diy-agent/agent-protocol';
import { isCompactionNotice } from '../compact-card';
import type {
    AskAnswer,
    AskQuestion,
    AskRequest,
    Author,
    CompactNotice,
    ErrorFacts,
    EventSource,
    TimelineEntry,
    TimelinePart,
} from '@diy-agent/chat-core';

const HUMAN_FALLBACK: Author = { id: 'human', name: '我', color: '#9ca3af', role: 'human' };
const BOT_FALLBACK: Author = { id: 'bot', name: 'bot', color: '#9ca3af', role: 'bot' };

const DEFAULT_VISIBILITY = { scope: 'public' as const, recipients: [] as string[] };

function authorOf(author: AgentAuthor | undefined): Author | undefined {
    if (author === undefined) return undefined;
    if (author.role === 'human' || author.role === 'bot' || author.role === 'system') {
        return {
            id: author.id,
            name: author.name,
            color: author.color ?? '#9ca3af',
            role: author.role,
        };
    }
    return undefined;
}

function toAskRequest(agent: AgentAskRequest, at: number, turnId?: string): AskRequest {
    const questions: AskQuestion[] = agent.questions.map((question) => ({
        id: question.id,
        question: question.question,
        kind: question.kind,
        ...(question.options === undefined
            ? {}
            : {
                  options: question.options.map((option) => ({
                      value: option.value,
                      label: option.label,
                      ...(option.description === undefined ? {} : { description: option.description }),
                  })),
              }),
        ...(question.fields === undefined
            ? {}
            : {
                  fields: question.fields.map((field) => ({
                      name: field.name,
                      label: field.label,
                      type: field.type,
                      ...(field.placeholder === undefined ? {} : { placeholder: field.placeholder }),
                      ...(field.required === undefined ? {} : { required: field.required }),
                  })),
              }),
        ...(question.multiple === undefined ? {} : { multiple: question.multiple }),
        ...(question.required === undefined ? {} : { required: question.required }),
    }));
    return { askId: agent.id, questions, at, ...(turnId === undefined ? {} : { turnId }) };
}

function toolStateOf(item: AgentItem): 'running' | 'ok' | 'error' {
    const dataState = item.data?.['state'];
    if (dataState === 'running' || dataState === 'ok' || dataState === 'error') return dataState;
    if (item.status === 'streaming' || item.status === 'pending') return 'running';
    if (item.status === 'failed') return 'error';
    return 'ok';
}

function partOf(item: AgentItem, turnId: string): TimelinePart | undefined {
    const data = item.data ?? {};
    switch (item.type) {
        case 'chat':
            return { kind: 'text', text: item.text ?? '' };
        case 'reasoning': {
            const text = item.text ?? '';
            const chars = typeof data['chars'] === 'number' ? data['chars'] : text.length;
            return {
                kind: 'reasoning',
                text,
                chars,
                ...(data['truncated'] === true ? { truncated: true } : {}),
                ...(item.author?.id === undefined ? {} : { botId: item.author.id }),
            };
        }
        case 'tool': {
            const name = typeof data['name'] === 'string' ? data['name'] : 'tool';
            const args = data['input'] !== undefined ? data['input'] : data['args'];
            const result = data['output'] !== undefined ? data['output'] : data['result'];
            const durationMs = typeof data['durationMs'] === 'number' ? data['durationMs'] : undefined;
            const exitCode = typeof data['exitCode'] === 'number' ? data['exitCode'] : undefined;
            const errorRaw = data['error'];
            const error =
                typeof errorRaw === 'object' && errorRaw !== null && typeof (errorRaw as { message?: unknown }).message === 'string'
                    ? { message: (errorRaw as { message: string }).message }
                    : data['isError'] === true
                      ? { message: typeof result === 'string' ? result : '工具执行失败' }
                      : undefined;
            return {
                kind: 'tool',
                id: item.id,
                name,
                ...(args === undefined ? {} : { args }),
                ...(result === undefined ? {} : { result }),
                state: toolStateOf(item),
                ...(durationMs === undefined ? {} : { durationMs }),
                ...(exitCode === undefined ? {} : { exitCode }),
                ...(error === undefined ? {} : { error }),
            };
        }
        case 'ask': {
            const request = data['ask'] as AgentAskRequest | undefined;
            if (request === undefined) return undefined;
            const answer = data['answer'] as AskAnswer | undefined;
            const cancelled = data['cancelled'] === true;
            const expired = data['expired'] === true;
            const reason = typeof data['reason'] === 'string' ? data['reason'] : undefined;
            return {
                kind: 'ask',
                request: toAskRequest(request, item.at, turnId),
                ...(answer === undefined ? {} : { answer }),
                ...(cancelled ? { cancelled: true } : {}),
                ...(expired ? { expired: true } : {}),
                ...(reason === undefined ? {} : { reason }),
            };
        }
        case 'error':
            return {
                kind: 'error',
                message: item.text ?? (typeof data['message'] === 'string' ? data['message'] : ''),
                ...(data['facts'] === undefined ? {} : { facts: data['facts'] as ErrorFacts }),
            };
        default:
            return undefined;
    }
}

/** 轮内实时事实：AgentProvider 的 liveTurn（turn.usage 归约）+ 宿主知道的 bot 作者（尚未有 bot 条目时状态行显示它） */
export interface AgentLiveTurn {
    startedAt?: number;
    usage?: { inputTokens?: number; outputTokens?: number };
    cost?: number;
    modelKey?: string;
    author?: Author;
}

/** 一条快照 → 时间线条目（同一份渲染喂给 ChatViewSurface） */
export function agentSnapshotToTimeline(
    snapshot: Pick<AgentSnapshot, 'items'> &
        Partial<Pick<AgentSnapshot, 'running' | 'state'>> & {
            /** 流式中的文本（text.delta 累积；ephemeral，不在快照里 —— demo 从 useAgent().streaming 传进来） */
            streaming?: string;
        },
    live?: AgentLiveTurn,
): TimelineEntry[] {
    const items = snapshot.items;
    // 没有显式 turnId 的数据源（demo）：按人消息切轮 —— 每条人消息开一轮，其后的条目归它
    const turnIds: string[] = [];
    let currentTurn = 'turn-0';
    for (const item of items) {
        const declared = typeof item.data?.['turnId'] === 'string' ? (item.data['turnId'] as string) : undefined;
        if (item.author?.role === 'human') {
            currentTurn = declared ?? `turn-${item.id}`;
        } else if (declared !== undefined && declared !== '') {
            currentTurn = declared;
        }
        turnIds.push(currentTurn);
    }
    // 每轮 bot 作者（缺 author 的 tool / reasoning 条目归到本轮 bot 名下）
    const botAuthorByTurn = new Map<string, Author>();
    for (let index = 0; index < items.length; index += 1) {
        const item = items[index]!;
        const turnId = turnIds[index]!;
        if (item.author?.role === 'bot' && !botAuthorByTurn.has(turnId)) {
            const author = authorOf(item.author);
            if (author !== undefined) botAuthorByTurn.set(turnId, author);
        }
    }

    const entries: TimelineEntry[] = [];
    const assistants = new Map<string, TimelineEntry>();
    let lastAssistant: TimelineEntry | undefined;

    /** 每轮的结算事实（step 条目里的 stepInfo / 工具调用数）—— 走 TurnFooter 结算行 */
    interface TurnFacts {
        startedAt?: number;
        lastAt?: number;
        inputTokens: number;
        outputTokens: number;
        steps: number;
        toolCalls: number;
        modelKey?: string;
    }
    const turnFacts = new Map<string, TurnFacts>();
    const factsOf = (turnId: string): TurnFacts => {
        let facts = turnFacts.get(turnId);
        if (facts === undefined) {
            facts = { inputTokens: 0, outputTokens: 0, steps: 0, toolCalls: 0 };
            turnFacts.set(turnId, facts);
        }
        return facts;
    };
    for (let index = 0; index < items.length; index += 1) {
        const item = items[index]!;
        const facts = factsOf(turnIds[index]!);
        if (item.author?.role === 'human' && facts.startedAt === undefined) facts.startedAt = item.at;
        facts.lastAt = Math.max(facts.lastAt ?? 0, item.at);
        if (item.type === 'tool') facts.toolCalls += 1;
        if (item.type === 'step') {
            const info = item.data?.['stepInfo'] as
                | {
                      modelKey?: string;
                      usage?: { inputTokens?: number; outputTokens?: number };
                  }
                | undefined;
            if (info !== undefined) {
                facts.steps += 1;
                facts.inputTokens += Number(info.usage?.inputTokens ?? 0);
                facts.outputTokens += Number(info.usage?.outputTokens ?? 0);
                if (typeof info.modelKey === 'string' && info.modelKey !== '') facts.modelKey = info.modelKey;
            }
        }
    }

    const assistantFor = (turnId: string, rawAuthor: AgentAuthor | undefined): TimelineEntry => {
        const author =
            authorOf(rawAuthor) ?? botAuthorByTurn.get(turnId) ?? BOT_FALLBACK;
        const key = `${turnId}:${author.id}`;
        const existing = assistants.get(key);
        if (existing !== undefined) {
            lastAssistant = existing;
            return existing;
        }
        const facts = turnFacts.get(turnId);
        const settled = facts !== undefined && snapshot.running !== true && facts.lastAt !== undefined;
        const turn =
            facts === undefined
                ? undefined
                : {
                      ...(facts.startedAt === undefined ? {} : { startedAt: facts.startedAt }),
                      ...(settled ? { endedAt: facts.lastAt } : {}),
                      ...(facts.modelKey === undefined ? {} : { modelKey: facts.modelKey }),
                      ...(facts.inputTokens + facts.outputTokens > 0
                          ? { usage: { inputTokens: facts.inputTokens, outputTokens: facts.outputTokens } }
                          : {}),
                      ...(facts.toolCalls > 0 ? { toolCalls: facts.toolCalls } : {}),
                      ...(settled
                          ? {
                                reason: {
                                    type: 'completed' as const,
                                    ...(facts.steps > 0 ? { steps: facts.steps } : {}),
                                    ...(facts.toolCalls > 0 ? { toolCalls: facts.toolCalls } : {}),
                                },
                            }
                          : {}),
                  };
        const entry: TimelineEntry = {
            key,
            kind: 'assistant',
            turnId,
            author,
            parts: [],
            streaming: false,
            deliveries: [],
            visibility: DEFAULT_VISIBILITY,
            at: 0,
            ...(turn === undefined ? {} : { turn }),
        };
        assistants.set(key, entry);
        entries.push(entry);
        lastAssistant = entry;
        return entry;
    };

    for (let index = 0; index < items.length; index += 1) {
        const item = items[index]!;
        const turnId = turnIds[index]!;
        const data = item.data ?? {};

        if (item.author?.role === 'human') {
            const author = authorOf(item.author) ?? HUMAN_FALLBACK;
            const attachments = data['attachments'] as readonly AgentAttachmentRef[] | undefined;
            entries.push({
                key: item.id,
                kind: 'user',
                turnId,
                author,
                parts: [{ kind: 'text', text: item.text ?? '' }],
                streaming: item.status === 'streaming',
                deliveries: [],
                visibility: DEFAULT_VISIBILITY,
                at: item.at,
                ...(attachments === undefined ? {} : { attachments: attachments as never }),
                ...(data['skills'] === undefined ? {} : { skills: data['skills'] as never }),
            });
            lastAssistant = undefined;
            continue;
        }

        const isNotice =
            item.type === 'notice' ||
            (item.type === 'chat' && item.author === undefined) ||
            (item.type === 'error' && item.author === undefined);
        if (isNotice && item.type !== 'chat') {
            const text = item.text ?? (typeof data['text'] === 'string' ? data['text'] : '');
            // 只认新形（kind:'compaction' + trigger）—— 旧形（kind:'result' 无 trigger）退回纯文本通知
            const rawCompact = data['compact'];
            const compact: CompactNotice | undefined = isCompactionNotice(rawCompact) ? rawCompact : undefined;
            const errorFacts = item.type === 'error' ? (data['facts'] as ErrorFacts | undefined) : undefined;
            entries.push({
                key: item.id,
                kind: item.type === 'error' ? 'error' : 'notice',
                turnId,
                parts:
                    item.type === 'error'
                        ? [
                              { kind: 'text' as const, text },
                              ...(errorFacts === undefined
                                  ? []
                                  : [{ kind: 'error' as const, message: text, facts: errorFacts }]),
                          ]
                        : [{ kind: 'text', text }],
                streaming: false,
                deliveries: [],
                visibility: DEFAULT_VISIBILITY,
                at: item.at,
                ...(compact === undefined ? {} : { compact }),
                ...(data['job'] === undefined ? {} : { job: data['job'] as never }),
                ...(typeof data['source'] === 'string' ? { source: { kind: 'system', id: data['source'] } as EventSource } : {}),
            });
            continue;
        }
        if (item.type === 'chat' && item.author === undefined) continue;

        if (item.type === 'chat' && authorOf(item.author)?.role === 'system') {
            entries.push({
                key: item.id,
                kind: 'notice',
                turnId,
                author: authorOf(item.author),
                parts: [{ kind: 'text', text: item.text ?? '' }],
                streaming: false,
                deliveries: [],
                visibility: DEFAULT_VISIBILITY,
                at: item.at,
            });
            continue;
        }

        const part = partOf(item, turnId);
        if (part === undefined) {
            // 未识别类型（如 step / a2ui / compact）：作为通知行露出来，不丢信息
            const text = item.text ?? '';
            if (text === '') continue;
            entries.push({
                key: item.id,
                kind: 'notice',
                turnId,
                parts: [{ kind: 'text', text }],
                streaming: false,
                deliveries: [],
                visibility: DEFAULT_VISIBILITY,
                at: item.at,
            });
            continue;
        }
        const target = assistantFor(turnId, item.author);
        if (target.at === 0) target.at = item.at;
        target.parts.push(part);
        if (item.status === 'streaming' || item.status === 'pending') target.streaming = true;
        lastAssistant = target;
    }

    if (snapshot.running === true && lastAssistant !== undefined) {
        lastAssistant.waiting = true;
    }
    // 流式文本（批 16 / u81）：边流边渲染 —— 并入本轮 assistant 的最后一段正文并标 streaming（光标）；
    // 不等整段结束的 bot 条目（落定后才落 store）。同 turn 还没有 assistant 条目时新建一条。
    const streamingText = snapshot.running === true && typeof snapshot.streaming === 'string' ? snapshot.streaming : '';
    if (streamingText !== '') {
        const streamTurnId = turnIds.at(-1) ?? 'turn-0';
        const streamAuthor =
            botAuthorByTurn.get(streamTurnId) ?? [...botAuthorByTurn.values()].at(-1) ?? live?.author ?? BOT_FALLBACK;
        const key = `${streamTurnId}:${streamAuthor.id}`;
        let target = assistants.get(key);
        if (target === undefined) {
            const facts = turnFacts.get(streamTurnId);
            const startedAt = facts?.startedAt ?? live?.startedAt ?? items.at(-1)?.at ?? Date.now();
            target = {
                key,
                kind: 'assistant',
                turnId: streamTurnId,
                author: streamAuthor,
                parts: [],
                streaming: false,
                deliveries: [],
                visibility: DEFAULT_VISIBILITY,
                at: 0,
                turn: { startedAt },
            };
            assistants.set(key, target);
            entries.push(target);
        }
        if (target.at === 0) target.at = items.at(-1)?.at ?? Date.now();
        target.parts.push({ kind: 'text', text: streamingText });
        target.streaming = true;
        lastAssistant = target;
    }
    // 运行中补一条末尾 typing 条目（与 chat-core buildTimeline 同口径）：它是 LiveStatusLine 的宿主
    // —— 从开跑到收轮位置固定在列表末尾，不会因为新内容换了宿主在上下跳（2026-12-09 的教训）。
    if (snapshot.running === true) {
        const lastTurnId = turnIds.at(-1) ?? 'turn-0';
        const author =
            botAuthorByTurn.get(lastTurnId) ?? [...botAuthorByTurn.values()].at(-1) ?? live?.author ?? BOT_FALLBACK;
        const humanAt = [...items].reverse().find((item) => item.author?.role === 'human')?.at;
        const startedAt = live?.startedAt ?? humanAt ?? items.at(-1)?.at ?? Date.now();
        const inputTokens = live?.usage?.inputTokens ?? 0;
        const outputTokens = live?.usage?.outputTokens ?? 0;
        entries.push({
            key: `typing:${author.id}:${lastTurnId}`,
            kind: 'typing',
            turnId: lastTurnId,
            author,
            parts: [],
            streaming: true,
            deliveries: [],
            visibility: DEFAULT_VISIBILITY,
            at: startedAt,
            turn: {
                startedAt,
                ...(live?.modelKey === undefined ? {} : { modelKey: live.modelKey }),
                ...(inputTokens + outputTokens > 0 ? { usage: { inputTokens, outputTokens } } : {}),
                ...(live?.cost === undefined ? {} : { cost: live.cost }),
            },
        });
    }
    return entries;
}
