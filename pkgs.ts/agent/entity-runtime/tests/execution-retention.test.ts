// execution-retention.test.ts —— #15：业务存储执行内容的清理策略。
//
// 用户 2026-12-17 定的两条硬边界：
//   1. 归档 = task closed 或 无活动 N 天（closed-or-idle）；
//   2. 即使任务聊天已关闭，也**不要清当前会话**（retired_at IS NULL 的上下文）——
//      可能被转回来继续聊，当前 context 的 reasoning 一动就破坏 prompt 缓存；只清历史
//      （retired_at IS NOT NULL 的已退休行）。这里用防御测试钉死。
import { describe, expect, it } from 'vitest';

import {
    pruneExecutionContent,
    pruneExecutionContentChunked,
    stripReasoningFromMessage,
} from '../src/execution-retention';
import { openTestStore, seedBot, TEST_PROJECT_ID } from './test-store';

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date(2026, 11, 17, 12, 0, 0).getTime();

function addTask(
    store: ReturnType<typeof openTestStore>,
    id: string,
    opts: { status?: 'open' | 'closed'; closedAt?: number | null; at: number },
): void {
    // 一个库里可能放多个任务：number 是 UNIQUE，按已有最大值 +1（不是写死 1）
    const number = (
        store.db.prepare('SELECT COALESCE(MAX(number), 0) + 1 AS n FROM work_tasks').get() as { n: number }
    ).n;
    store.db
        .prepare(
            'INSERT INTO work_tasks (id, number, title, project_id, dir, status, closed_at, pinned_at, created_at, updated_at) ' +
                'VALUES (?,?,?,?,?,?,?,?,?,?)',
        )
        .run(id, number, id, TEST_PROJECT_ID, null, opts.status ?? 'open', opts.closedAt ?? null, null, opts.at, opts.at);
}

function insertMsg(
    store: ReturnType<typeof openTestStore>,
    botId: string,
    text: string,
    retiredAt: number | null,
): void {
    store.db
        .prepare('INSERT INTO agent_session_messages (bot_id, at, kind, message, retired_at) VALUES (?,?,?,?,?)')
        .run(
            botId,
            NOW,
            'out',
            JSON.stringify({
                role: 'assistant',
                content: [
                    { type: 'reasoning', text },
                    { type: 'text', text: `answer:${text}` },
                ],
            }),
            retiredAt,
        );
}

function item(id: string, at: number, kind: 'reasoning' | 'tool') {
    return kind === 'reasoning'
        ? {
              id,
              seq: 0,
              turnId: 't-1',
              type: 'reasoning' as const,
              at,
              status: 'done' as const,
              data: { text: 'think', chars: 5 },
          }
        : {
              id,
              seq: 0,
              turnId: 't-1',
              type: 'tool' as const,
              at,
              status: 'done' as const,
              data: { name: 'bash', state: 'ok' as const },
          };
}

const policy = (archiveIdleMs: number, toolKeepMs: number) => ({ now: NOW, archiveIdleMs, toolKeepMs });

describe('stripReasoningFromMessage', () => {
    it('剥掉 content 数组里的 reasoning part 与顶层 reasoning_content；text / 工具入参不动', async () => {
        const before = {
            role: 'assistant',
            reasoning_content: '完整思考',
            content: [
                { type: 'reasoning', text: '想一想' },
                { type: 'text', text: '答' },
                { type: 'tool-call', input: { reasoning_content: '工具入参里的同名键不能误删' } },
            ],
        };
        const out = stripReasoningFromMessage(before);
        expect(out.removed).toBe(2);
        expect(out.value).toEqual({
            role: 'assistant',
            content: [
                { type: 'text', text: '答' },
                { type: 'tool-call', input: { reasoning_content: '工具入参里的同名键不能误删' } },
            ],
        });
        expect(stripReasoningFromMessage({ role: 'user', content: 'hi' }).removed).toBe(0);
    });
});

describe('#15 执行内容清理策略', () => {
    it('防御：关闭的任务聊天也不清当前会话（retired_at IS NULL 的 reasoning 原样不动）；只清历史', async () => {
        const store = openTestStore();
        addTask(store, 'task-closed', { status: 'closed', closedAt: NOW - 2 * DAY, at: NOW - 2 * DAY });
        seedBot(store, { id: 'bot-c', type: 'project', domainId: 'task-closed' });
        store.appendItem('task-closed', item('r-1', NOW - 2 * DAY, 'reasoning') as never);
        store.appendItem('task-closed', item('t-1', NOW - 2 * DAY, 'tool') as never);
        insertMsg(store, 'bot-c', 'current think', null);
        insertMsg(store, 'bot-c', 'old think', NOW - 3 * DAY);

        const activeBefore = (
            store.db
                .prepare('SELECT message FROM agent_session_messages WHERE retired_at IS NULL')
                .get() as { message: string }
        ).message;
        const result = pruneExecutionContent(store.db, policy(30 * DAY, 30 * DAY));

        // 归档（closed）⇒ 清时间线 reasoning 行；tool 还在 30 天保留期内
        expect(result.reasoningEntries).toBe(1);
        expect(result.toolEntries).toBe(0);
        expect(result.toolPurgedChatIds).toEqual([]);
        // 当前会话（retired_at IS NULL）逐字节不变，reasoning 仍在
        const activeAfter = (
            store.db
                .prepare('SELECT message FROM agent_session_messages WHERE retired_at IS NULL')
                .get() as { message: string }
        ).message;
        expect(activeAfter).toBe(activeBefore);
        expect(JSON.parse(activeAfter).content).toContainEqual({ type: 'reasoning', text: 'current think' });
        // 退休历史被剥掉 reasoning，正文保留
        const retiredAfter = (
            store.db
                .prepare('SELECT message FROM agent_session_messages WHERE retired_at IS NOT NULL')
                .get() as { message: string }
        ).message;
        expect(JSON.parse(retiredAfter).content).toEqual([{ type: 'text', text: 'answer:old think' }]);
        expect(result.reasoningMessages).toBe(1);
        expect(result.reasoningParts).toBe(1);
    });

    it('关闭超过 toolKeepDays：删 tool 行、返回 chatId；当前会话仍保护', async () => {
        const store = openTestStore();
        addTask(store, 'task-old', { status: 'closed', closedAt: NOW - 31 * DAY, at: NOW - 31 * DAY });
        seedBot(store, { id: 'bot-old', type: 'project', domainId: 'task-old' });
        store.appendItem('task-old', item('r-old', NOW - 31 * DAY, 'reasoning') as never);
        store.appendItem('task-old', item('t-old', NOW - 31 * DAY, 'tool') as never);
        insertMsg(store, 'bot-old', 'still current', null);
        const before = (
            store.db.prepare('SELECT message FROM agent_session_messages').get() as { message: string }
        ).message;

        const result = pruneExecutionContent(store.db, policy(30 * DAY, 30 * DAY));
        expect(result.toolEntries).toBe(1);
        expect(result.toolPurgedChatIds).toEqual(['task-old']);
        expect(
            (store.db.prepare('SELECT COUNT(*) AS n FROM chat_entries').get() as { n: number }).n,
        ).toBe(0);
        const after = (
            store.db.prepare('SELECT message FROM agent_session_messages').get() as { message: string }
        ).message;
        expect(after).toBe(before); // 即便关闭超过 30 天，当前会话也不清
    });

    it('无活动归档（idle）：归档即清 reasoning；tool 到 toolKeepDays 才删', async () => {
        const store = openTestStore();
        addTask(store, 'task-idle', { status: 'open', at: NOW - 10 * DAY });
        seedBot(store, { id: 'bot-i', type: 'project', domainId: 'task-idle' });
        store.appendItem('task-idle', item('r-i', NOW - 10 * DAY, 'reasoning') as never);
        store.appendItem('task-idle', item('t-i', NOW - 10 * DAY, 'tool') as never);

        // idle 归档 7 天 ⇒ 10 天没活动算归档；但 tool 保留 30 天，还没到期
        const first = pruneExecutionContent(store.db, policy(7 * DAY, 30 * DAY));
        expect(first.reasoningEntries).toBe(1);
        expect(first.toolEntries).toBe(0);
        expect(
            (store.db.prepare("SELECT COUNT(*) AS n FROM chat_entries WHERE type = 'tool'").get() as { n: number }).n,
        ).toBe(1);

        // 时间推进到 35 天没活动：tool 也到期
        const second = pruneExecutionContent(store.db, {
            now: NOW + 25 * DAY,
            archiveIdleMs: 7 * DAY,
            toolKeepMs: 30 * DAY,
        });
        expect(second.toolEntries).toBe(1);
        expect(second.toolPurgedChatIds).toEqual(['task-idle']);
    });

    it('分片版（#136）：结果与同步版一致；分片边界会调 yieldToLoop', async () => {
        const syncStore = openTestStore();
        const chunkedStore = openTestStore();
        // 两份完全一样的库：一个关闭 31 天（tools 也过期）+ 一个活跃但带退休历史
        for (const store of [syncStore, chunkedStore]) {
            addTask(store, 'task-old', { status: 'closed', closedAt: NOW - 31 * DAY, at: NOW - 31 * DAY });
            seedBot(store, { id: 'bot-old', type: 'project', domainId: 'task-old' });
            store.appendItem('task-old', item('r-old', NOW - 31 * DAY, 'reasoning') as never);
            store.appendItem('task-old', item('t-old', NOW - 31 * DAY, 'tool') as never);
            insertMsg(store, 'bot-old', 'still current', null);
            addTask(store, 'task-live', { status: 'open', at: NOW - DAY });
            seedBot(store, { id: 'bot-live', type: 'project', domainId: 'task-live' });
            insertMsg(store, 'bot-live', 'history', NOW - DAY);
        }
        const expected = pruneExecutionContent(syncStore.db, policy(30 * DAY, 30 * DAY));
        let yields = 0;
        const chunked = await pruneExecutionContentChunked(chunkedStore.db, {
            ...policy(30 * DAY, 30 * DAY),
            chunkSize: 1,
            yieldToLoop: async () => {
                yields += 1;
            },
        });
        expect(yields).toBeGreaterThan(0);
        expect(chunked.cancelled).toBe(false);
        expect(chunked).toEqual({ ...expected, cancelled: false });
    });

    it('分片版可取消：取消后返回已完成的部分（cancelled: true），重跑幂等做完', async () => {
        const store = openTestStore();
        addTask(store, 'task-a', { status: 'closed', closedAt: NOW - 31 * DAY, at: NOW - 31 * DAY });
        addTask(store, 'task-b', { status: 'closed', closedAt: NOW - 31 * DAY, at: NOW - 31 * DAY });
        seedBot(store, { id: 'bot-a', type: 'project', domainId: 'task-a' });
        seedBot(store, { id: 'bot-b', type: 'project', domainId: 'task-b' });
        store.appendItem('task-a', item('r-a', NOW - 31 * DAY, 'reasoning') as never);
        store.appendItem('task-b', item('r-b', NOW - 31 * DAY, 'reasoning') as never);

        const abort = new AbortController();
        const first = await pruneExecutionContentChunked(store.db, {
            ...policy(30 * DAY, 30 * DAY),
            chunkSize: 1,
            signal: abort.signal,
            yieldToLoop: async () => {
                abort.abort();
            },
        });
        // 第一批之后就停了：只做了半个集（两个任务里只做掉一个）
        expect(first.cancelled).toBe(true);
        expect(first.reasoningEntries).toBe(1);

        const second = await pruneExecutionContentChunked(store.db, {
            ...policy(30 * DAY, 30 * DAY),
            chunkSize: 1,
        });
        expect(second.cancelled).toBe(false);
        expect(second.reasoningEntries).toBe(1);
        expect(
            (store.db.prepare("SELECT COUNT(*) AS n FROM chat_entries WHERE type = 'reasoning'").get() as { n: number }).n,
        ).toBe(0);
    });

    it('活跃会话：不归档、时间线 reasoning/tool 不动；但历史（retired）reasoning 清掉', async () => {
        const store = openTestStore();
        addTask(store, 'task-live', { status: 'open', at: NOW - DAY });
        seedBot(store, { id: 'bot-l', type: 'project', domainId: 'task-live' });
        store.appendItem('task-live', item('r-l', NOW - DAY, 'reasoning') as never);
        store.appendItem('task-live', item('t-l', NOW - DAY, 'tool') as never);
        insertMsg(store, 'bot-l', 'active', null);
        insertMsg(store, 'bot-l', 'history', NOW - DAY);

        const result = pruneExecutionContent(store.db, policy(7 * DAY, 30 * DAY));
        expect(result.archivedChats).toBe(0);
        expect(result.reasoningEntries).toBe(0);
        expect(result.toolEntries).toBe(0);
        expect(
            (store.db.prepare('SELECT COUNT(*) AS n FROM chat_entries').get() as { n: number }).n,
        ).toBe(2);
        expect(result.reasoningMessages).toBe(1);
        expect(
            (store.db
                .prepare('SELECT COUNT(*) AS n FROM agent_session_messages WHERE retired_at IS NULL AND message LIKE ?')
                .get('%active%') as { n: number }).n,
        ).toBe(1);
    });
});
