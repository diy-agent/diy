// units-context-room.test.ts —— 房间交给模型的 **system 里真的带 `units.focus`**（2026-12-09）
//
// 为什么单开一条端到端：`units.ts` / `system-context.ts` 的单测都只验「给一份 board，
// 拼出来的文本对不对」。可线上真正出的问题是**房间那一层没把聚焦传下去** ——
// `unitBoardOf()` 只给了 `listUnits()`，于是 `focus` 永远是 null，模型读到的 `units` 节
// 从来没有「这一轮做哪条」，它自然也就不会先 unit_focus 再干活（lab 实测：建完条目不聚焦）。
//
// 判据取在**拼好的请求**上（`realAgent: true` + mock 模型）：`modelCalls[i].prompt`
// 就是上游收到的 system —— 不碰真模型，也不靠「session 交给 agent 的东西」猜。

import { tmpdir } from 'node:os';

import { describe, expect, it } from 'vitest';

import { TEST_PROJECT_ID, openTestStore } from './test-store';
import { BOT_A, HUMAN, makeRoom, waitFor } from './support/harness';
import type { Room } from '../src/types';

/** 任务房：账本 / 聚焦只在这种房间里有意义 */
function taskRoom(): Room {
    return {
        id: 'room:1',
        type: 'task',
        data: { title: '任务一', status: 'open', projectId: TEST_PROJECT_ID, dir: tmpdir() },
        members: [{ botId: BOT_A.id, primary: true }],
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

describe('房间注入的 units 节', () => {
    it('聚焦之后 system 里出现 focus（id / #号 / 标题）', async () => {
        const store = openTestStore(':memory:');
        store.saveRoom(taskRoom());
        const unit = store.saveUnit({ taskId: 'room:1', title: '改导出', body: '', status: 'open' });
        store.setUnitFocus('room:1', unit.id);
        // 账本先就位，再装配房间：system 是**一次性**拼的（之后账本变化走 user 信封的变量增量），
        // 所以「系统提示里的 focus」只有在会话建立前就设好才看得见。
        const h = makeRoom({ realAgent: true, spec: taskRoom(), store, cwd: tmpdir() });

        await h.room.say({ text: '继续', author: HUMAN });
        await waitFor(() => h.modelCalls.length > 0, 5000);

        const system = systemTextOf(h.modelCalls[0]!.doStreamCalls[0]!.prompt);
        expect(system).toContain('units:');
        expect(system).toContain('focus:');
        expect(system).toContain(`#${String(unit.number)} 改导出`);
    });

    it('没聚焦时不出 focus 键（不当成「有但是空」）', async () => {
        const store = openTestStore(':memory:');
        store.saveRoom(taskRoom());
        store.saveUnit({ taskId: 'room:1', title: '改导出', body: '', status: 'open' });
        const h = makeRoom({ realAgent: true, spec: taskRoom(), store, cwd: tmpdir() });

        await h.room.say({ text: '继续', author: HUMAN });
        await waitFor(() => h.modelCalls.length > 0, 5000);

        const system = systemTextOf(h.modelCalls[0]!.doStreamCalls[0]!.prompt);
        expect(system).toContain('units:');
        expect(system).not.toContain('\n  focus:');
    });
});
