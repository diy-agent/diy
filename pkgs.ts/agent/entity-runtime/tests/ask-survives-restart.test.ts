// ask-survives-restart.test.ts —— u233 最后一条没实测过的验收：**重启后续跑，未结提问不丢、不重复问**。
//
// 背景（2026-12-11 起）：提问是**状态**，住在 `asks` 表里（u233 曾把它合进 `ask.*` 事件流，
// 用户在「不重放」口径下又改回了表，见迁移 090）。`BotRuntime` 构造时 `store.asksOf(this.id)`
// → `gate.restore(...)`。
// 这条链路一次都没在「重建房间」这一步上跑过现场，所以这里把它钉住：
// **重建后卡片还在、表里不多出第二行、答完之后结局也接得上**。
//
// 为什么不用真模型：问/答的契约是「事件怎么落、重建成什么」，与模型无关；
// 直接把一条 pending 提问写进 store，等价于「上一轮问过、进程随后被杀」。

import { describe, expect, it } from 'vitest';

import { makeChat } from './support/harness';
import type { AskRequest } from '@diy-agent/agent';

/** 一批两题的提问（choice + text），足够覆盖「按题回传」的形状 */
const REQUEST: AskRequest = {
    askId: 'ask-restart-1',
    note: '重启前问的',
    owner: 'chat:1',
    questions: [
        { id: 'q1', question: '选哪个？', kind: 'choice', options: [{ value: 'a', label: 'A' }] },
        { id: 'q2', question: '再说一句', kind: 'text' },
    ],
    at: 1,
};

/** 这个房间里提问表的现状（ask_id → state）：状态是唯一真源，重建不该改变它 */
const askRowsOf = (store: ReturnType<typeof makeChat>['store'], chatId: string): Array<[string, string]> =>
    (
        store.db.prepare('SELECT ask_id, state FROM chat_asks WHERE chat_id = ? ORDER BY ask_id ASC').all(chatId) as Array<{
            ask_id: string;
            state: string;
        }>
    ).map((row) => [row.ask_id, row.state]);

describe('未结提问扛得住重启（u233）', () => {
    it('重启后卡片还在，且**不会**再问一遍（表里不多出第二行）', async () => {
        const h = await makeChat({ reply: () => '好' });
        h.store.putAsk({ askId: REQUEST.askId, entityId: h.spec.id, at: 1, request: REQUEST, state: 'pending' });
        expect(askRowsOf(h.store, h.spec.id)).toEqual([[REQUEST.askId, 'pending']]);

        // 重建房间 = 重启（同一个 store，重新装配 BotRuntime → 走 asksOf → gate.restore）
        const restarted = await h.rebuild();

        expect(restarted.chat.pendingAsks()).toBe(1);
        // `pendingAskRequests()` 直接给 `AskRequest[]`（卡片按它渲染）
        const pending = restarted.chat.pendingAskRequests();
        expect(pending).toHaveLength(1);
        expect(pending[0]!.askId).toBe(REQUEST.askId);
        expect(pending[0]!.note).toBe('重启前问的');
        expect(pending[0]!.questions.map((question) => question.id)).toEqual(['q1', 'q2']);

        // 「不重复问」的判据：重建不该多出一行（同一 askId 就只有一行）
        expect(askRowsOf(restarted.store, h.spec.id)).toEqual([[REQUEST.askId, 'pending']]);
    });

    it('重启后回答：结局写进表，再重启仍然记得（不丢）', async () => {
        const h = await makeChat({ reply: () => '好' });
        h.store.putAsk({ askId: REQUEST.askId, entityId: h.spec.id, at: 1, request: REQUEST, state: 'pending' });

        const restarted = await h.rebuild();
        const outcome = restarted.chat.answerAsk(REQUEST.askId, {
            answers: [
                { id: 'q1', values: ['a'] },
                { id: 'q2', text: '就这个' },
            ],
        });
        expect(outcome).toEqual({ ok: true });
        expect(restarted.chat.pendingAsks()).toBe(0);

        const again = await restarted.rebuild();
        const answered = again.chat.answeredAskRequests();
        expect(answered).toHaveLength(1);
        expect(answered[0]!.request.askId).toBe(REQUEST.askId);
        expect(answered[0]!.answer?.answers[0]).toMatchObject({ id: 'q1', values: ['a'] });
        expect(again.chat.pendingAsks()).toBe(0);

        // 表侧：同一行从 pending 变 answered，重建不追加任何东西
        expect(askRowsOf(again.store, h.spec.id)).toEqual([[REQUEST.askId, 'answered']]);
    });
});
