// units-no-notify.test.ts —— 账本 / 日志的变化**不再投递进会话窗口**（##236，2026-12-10 用户裁）。
//
// 用户原话：「投递到会话窗口里的账本 / 日志这些挺乱的，要停止投递」。
// 判据：**要不要投递到会话**才决定进不进窗口 —— 账本 / 日志的真源是事件（`task.unit.*` /
// `<type>.journal`），人从「日志」栏与账本页看，模型从工具返回值与下一轮 system 看。
//
// 这条测试走**真 `runAgent`**，只把模型换成会调工具的 mock：断言的落点是
// 「工具真的执行了（档案与日志都落了）」+「时间线里没有多出来的 notify 卡片」。

import { tmpdir } from 'node:os';

import type { LanguageModelV3StreamPart, LanguageModelV3StreamResult, LanguageModelV3Usage } from '@ai-sdk/provider';
import { describe, expect, it } from 'vitest';

import { TEST_PROJECT_ID, openTestStore } from './test-store';
import { BOT_A, HUMAN, makeRoom, waitFor } from './support/harness';
import type { Room } from '../src/types';

const usage: LanguageModelV3Usage = {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 5, text: 5, reasoning: 0 },
};

/** 一次工具调用（模型那一侧的形状） */
const toolCall = (toolCallId: string, toolName: string, input: unknown): LanguageModelV3StreamResult => ({
    stream: new ReadableStream<LanguageModelV3StreamPart>({
        start(controller) {
            const text = JSON.stringify(input);
            controller.enqueue({ type: 'stream-start', warnings: [] });
            // ai-sdk v3：输入得先在 `tool-input-*` 里流出来，`tool-call` 才是那条完整事实
            controller.enqueue({ type: 'tool-input-start', id: toolCallId, toolName });
            controller.enqueue({ type: 'tool-input-delta', id: toolCallId, delta: text });
            controller.enqueue({ type: 'tool-input-end', id: toolCallId });
            controller.enqueue({ type: 'tool-call', toolCallId, toolName, input: text });
            controller.enqueue({
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                usage,
            });
            controller.close();
        },
    }),
});

/** 一句话收尾 */
const sayAndStop = (text: string): LanguageModelV3StreamResult => ({
    stream: new ReadableStream<LanguageModelV3StreamPart>({
        start(controller) {
            controller.enqueue({ type: 'stream-start', warnings: [] });
            controller.enqueue({ type: 'text-start', id: 't' });
            controller.enqueue({ type: 'text-delta', id: 't', delta: text });
            controller.enqueue({ type: 'text-end', id: 't' });
            controller.enqueue({ type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage });
            controller.close();
        },
    }),
});

/** 任务房：只有任务房才有 `journal` / `unit_*` 这套工具 */
function taskRoom(): Room {
    return {
        id: 'room:1',
        type: 'task',
        data: { title: '任务一', status: 'open', projectId: TEST_PROJECT_ID, dir: tmpdir() },
        members: [{ botId: BOT_A.id, primary: true }],
    };
}

describe('账本 / 日志不投递进会话窗口（##236）', () => {
    it('bot 调 unit_add 与 journal：档案与日志都落了，时间线里没有 notify 卡片', async () => {
        const store = openTestStore(':memory:');
        store.saveRoom(taskRoom());

        const h = makeRoom({
            realAgent: true,
            spec: taskRoom(),
            store,
            cwd: tmpdir(),
            // 三次模型调用：建一条需求 → 记一条日志 → 收尾
            mockStream: (call) => {
                if (call === 0) {
                    return toolCall('c1', 'unit_add', { items: [{ key: 'a', requirement: '把投递关掉' }] });
                }
                if (call === 1) {
                    return toolCall('c2', 'journal', { kind: 'decision', text: '定了：账本不再投递' });
                }
                return sayAndStop('收到');
            },
        });

        await h.room.say({ text: '按你思考的去做吧', author: HUMAN });
        await waitFor(() => h.runs.length > 0, 5000);
        await waitFor(() => !h.room.busy(), 5000);

        // 真源都在：账本一条、日志一条
        expect(store.listUnits('room:1')).toHaveLength(1);
        expect(store.journalOf('room:1')).toHaveLength(1);
        expect(store.eventsOf('room:1', 'task.unit.').map((event) => event.event)).toContain('task.unit.added');
        // 日志落在自己的表里（2026-12-12，u252）—— 事件流里不再有它
        expect(store.db.prepare('SELECT COUNT(*) AS n FROM journal WHERE room_id = ?').get('room:1')).toEqual({ n: 1 });

        // 会话窗口里不再出现它们：既没有 notify 卡片，也没有那句「账本新增 / 记录 …」
        const texts = h.items().map((item) => String(item.data?.['text'] ?? ''));
        expect(texts.some((text) => text.includes('账本新增'))).toBe(false);
        expect(texts.some((text) => text.includes('记录 decision'))).toBe(false);
        const kinds = h
            .items()
            .map((item) => (item.data as { notify?: { kind?: string } } | undefined)?.notify?.kind)
            .filter((kind) => kind !== undefined);
        expect(kinds).not.toContain('units');
        expect(kinds).not.toContain('journal');
    });
});
