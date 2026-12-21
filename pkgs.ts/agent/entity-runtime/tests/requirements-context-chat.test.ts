// requirements-context-chat.test.ts —— 房间交给模型的 system 里真的带**未完成批次的 map**（2026-12-16 u21）
//
// 为什么单开一条端到端：`requirements.ts` / `system-context.ts` 的单测都只验「给一份源，
// 拼出来的文本对不对」。可线上真会出的问题是**房间那一层没把批次传下去** ——
// 模型读到的上下文里没有「这批怎么做 / 需求状态」。
//
// 判据取在**拼好的请求**上（`realAgent: true` + mock 模型）：`modelCalls[i].prompt`
// 就是上游收到的 system —— 不碰真模型。

import { tmpdir } from 'node:os';

import { describe, expect, it } from 'vitest';

import { TEST_PROJECT_ID, openTestStore } from './test-store';
import { BOT_A, HUMAN, makeChat, waitFor } from './support/harness';
import type { Chat } from '@diy-agent/agent';

/** 任务房：账本 / 批次只在这种房间里有意义 */
function taskChat(): Chat {
    return {
        id: 'chat:1',
        type: 'task',
        data: { title: '任务一', status: 'open', projectId: TEST_PROJECT_ID, dir: tmpdir() },
        botId: BOT_A.id,
    };
}

/** 一条 prompt（ai-sdk 形状）里的全部 system 文本 */
function systemTextOf(prompt: unknown): string {
    // ai-sdk 的 prompt 就是消息数组（`LanguageModelV3Prompt`）；system 是其中 role=system 的那条
    const messages = Array.isArray(prompt)
        ? (prompt as Array<{ role?: string; content?: unknown }>)
        : ((prompt as { messages?: Array<{ role?: string; content?: unknown }> }).messages ?? []);
    return messages
        .filter((message) => message.role === 'system')
        .map((message) => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content)))
        .join('\n');
}

describe('房间注入的 batches 节（未完成批次 map）', () => {
    it('开批之后 system 里出现 batches.1（标题 / 需求 / plan / memo）', async () => {
        const store = openTestStore(':memory:');
        store.saveChat(taskChat());
        const requirement = store.saveRequirement({ taskId: 'chat:1', requirement: '改导出', status: 'open' });
        store.saveBatch({
            taskId: 'chat:1',
            title: '导出重做',
            status: 'active',
            requirements: [requirement.id],
            plan: '先改数据层',
            todos: [{ id: 'c1', text: '表建好', done: false, note: '' }],
            memo: '记一笔',
        });
        // 账本先就位，再装配房间：system 是**一次性**拼的（之后账本变化走 user 信封的变量增量），
        // 所以「系统提示里的批次」只有在会话建立前就开好才看得见。
        const h = await makeChat({ realAgent: true, spec: taskChat(), store, cwd: tmpdir() });

        await h.chat.say({ text: '继续', author: HUMAN });
        await waitFor(async () => h.modelCalls.length > 0, 5000);

        const system = systemTextOf(h.modelCalls[0]!.doStreamCalls[0]!.prompt);
        expect(system).toContain('batches:');
        expect(system).toContain('导出重做');
        expect(system).toContain('先改数据层');
        expect(system).toContain('记一笔');
        expect(system).toContain('改导出');
        // 全量需求只在 batches 里；旧的待选池字段不再出现
        expect(system).not.toContain('pool:');
    });

    it('没有批次时：batches 节缺席，requirements 只剩 counts 汇总', async () => {
        const store = openTestStore(':memory:');
        store.saveChat(taskChat());
        store.saveRequirement({ taskId: 'chat:1', requirement: '改导出', status: 'open' });
        const h = await makeChat({ realAgent: true, spec: taskChat(), store, cwd: tmpdir() });

        await h.chat.say({ text: '继续', author: HUMAN });
        await waitFor(async () => h.modelCalls.length > 0, 5000);

        const system = systemTextOf(h.modelCalls[0]!.doStreamCalls[0]!.prompt);
        expect(system).toContain('requirements:');
        expect(system).toContain('counts:');
        expect(system).not.toContain('\n  batches:');
    });
});
