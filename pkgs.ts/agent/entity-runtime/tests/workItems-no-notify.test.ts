// workItems-no-notify.test.ts —— 账本 / 日志的变化**不再投递进会话窗口**（##236，2026-12-10 用户裁）。
//
// 用户原话：「投递到会话窗口里的账本 / 日志这些挺乱的，要停止投递」。
// 判据：**要不要投递到会话**才决定进不进窗口 —— 账本 / 日志的真源是事件（`task.workitem.*` /
// `<type>.journal`），人从「日志」栏与账本页看，模型从工具返回值与下一轮 system 看。
//
// 这条测试走**真 `runAgent`**，只把模型换成会调工具的 mock：断言的落点是
// 「工具真的执行了（档案与日志都落了）」+「时间线里没有多出来的 notify 卡片」。

import { tmpdir } from 'node:os';

import type { LanguageModelV3StreamPart, LanguageModelV3StreamResult, LanguageModelV3Usage } from '@ai-sdk/provider';
import { describe, expect, it } from 'vitest';

import { TEST_PROJECT_ID, openTestStore } from './test-store';
import { BOT_A, HUMAN, makeChat, waitFor } from './support/harness';
import type { Chat } from '@diy-agent/agent';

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

/** 任务房：只有任务房才有 `journal` / `workitem_*` 这套工具 */
function taskChat(): Chat {
    return {
        id: 'chat:1',
        type: 'task',
        data: { title: '任务一', status: 'open', projectId: TEST_PROJECT_ID, dir: tmpdir() },
        botId: BOT_A.id,
    };
}

describe('账本 / 日志不投递进会话窗口（##236）', () => {
    it('bot 调 workitem_upsert 与 journal：账本与日志都落了，时间线里没有 notify 卡片', async () => {
        const store = openTestStore(':memory:');
        store.saveChat(taskChat());

        const h = await makeChat({
            realAgent: true,
            spec: taskChat(),
            store,
            cwd: tmpdir(),
            // 四次模型调用：建批 → 建一条WorkItem（2026-12-20 起建批与WorkItem分开）→ 记一条日志 → 收尾
            mockStream: (call) => {
                if (call === 0) {
                    return toolCall('c0', 'batch', { action: 'create', title: '投递' });
                }
                if (call === 1) {
                    return toolCall('c1', 'workitem_upsert', {
                        workId: 'chat:1',
                        items: [{ workitem: '把投递关掉', priority: 'P2' }],
                    });
                }
                if (call === 2) {
                    return toolCall('c2', 'journal', { workId: 'chat:1', kind: 'decision', text: '定了：账本不再投递' });
                }
                return sayAndStop('收到');
            },
        });

        await h.chat.say({ text: '按你思考的去做吧', author: HUMAN });
        await waitFor(async () => h.runs.length > 0, 5000);
        await waitFor(async () => !h.chat.busy(), 5000);

        // 真源都在：账本一条、日志一条
        expect(store.listWorkItems('chat:1')).toHaveLength(1);
        expect(store.journalOf('chat:1', 24)).toHaveLength(1);
        // 账本档案（workitem_events）退役：账本的真源就是 entries 与工具返回，不再另记一本
        // 日志落在自己的表里（2026-12-12，u252）—— 事件流里不再有它
        expect(store.db.prepare('SELECT COUNT(*) AS n FROM work_journal WHERE chat_id = ?').get('chat:1')).toEqual({
            n: 1,
        });

        // 会话窗口里不再出现它们：既没有 notify 卡片，也没有那句「账本新增 / 记录 …」
        const texts = h.items().map((item) => String(item.data?.['text'] ?? ''));
        expect(texts.some((text) => text.includes('账本新增'))).toBe(false);
        expect(texts.some((text) => text.includes('记录 decision'))).toBe(false);
        const kinds = h
            .items()
            .map((item) => (item.data as { notify?: { kind?: string } } | undefined)?.notify?.kind)
            .filter((kind) => kind !== undefined);
        expect(kinds).not.toContain('workItems');
        expect(kinds).not.toContain('journal');
    });
});
