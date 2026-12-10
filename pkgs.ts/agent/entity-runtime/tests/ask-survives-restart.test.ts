// ask-survives-restart.test.ts —— u233 最后一条没实测过的验收：**重启后续跑，未结提问不丢、不重复问**。
//
// 背景：`asks` 表已经删了（迁移 071），「待回答 / 已回答 / 过期」全靠 `ask.*` 事件派生
// （`deriveAsks` → `RoomActor` 构造时 `store.asksOf(this.id)` → `gate.restore(...)`）。
// 派生是纯函数，理论上重启即正确 —— 但这条链路一次都没在「重建房间」这一步上跑过现场，
// 所以这里把它钉住：**重建后卡片还在、事件没多出来、答完之后结局也接得上**。
//
// 为什么不用真模型：问/答的契约是「事件怎么落、重建成什么」，与模型无关；
// 直接把一条 pending 提问写进 store，等价于「上一轮问过、进程随后被杀」。

import { describe, expect, it } from 'vitest';

import { makeRoom } from './support/harness';
import type { AskRequest } from '../src/types';

/** 一批两题的提问（choice + text），足够覆盖「按题回传」的形状 */
const REQUEST: AskRequest = {
    askId: 'ask-restart-1',
    note: '重启前问的',
    owner: 'room:1',
    questions: [
        { id: 'q1', question: '选哪个？', kind: 'choice', options: [{ value: 'a', label: 'A' }] },
        { id: 'q2', question: '再说一句', kind: 'text' },
    ],
    at: 1,
};

const askEventsOf = (store: ReturnType<typeof makeRoom>['store'], roomId: string): string[] =>
    store
        .eventsOf(roomId, 'ask.')
        .map((event) => event.event)
        .reverse();

describe('未结提问扛得住重启（u233）', () => {
    it('重启后卡片还在，且**不会**再问一遍（事件没多出来）', () => {
        const h = makeRoom({ reply: () => '好' });
        h.store.putAsk({ askId: REQUEST.askId, entityId: h.spec.id, at: 1, request: REQUEST, state: 'pending' });
        expect(askEventsOf(h.store, h.spec.id)).toEqual(['ask.asked']);

        // 重建房间 = 重启（同一个 store，重新装配 RoomActor → 走 asksOf → gate.restore）
        const restarted = h.rebuild();

        expect(restarted.room.pendingAsks()).toBe(1);
        // `pendingAskRequests()` 直接给 `AskRequest[]`（卡片按它渲染）
        const pending = restarted.room.pendingAskRequests();
        expect(pending).toHaveLength(1);
        expect(pending[0]!.askId).toBe(REQUEST.askId);
        expect(pending[0]!.note).toBe('重启前问的');
        expect(pending[0]!.questions.map((question) => question.id)).toEqual(['q1', 'q2']);

        // 「不重复问」的判据：重建不该落第二条 `ask.asked`
        expect(askEventsOf(restarted.store, h.spec.id)).toEqual(['ask.asked']);
    });

    it('重启后回答：结局落成 `ask.answered`，再重启仍然记得（不丢）', () => {
        const h = makeRoom({ reply: () => '好' });
        h.store.putAsk({ askId: REQUEST.askId, entityId: h.spec.id, at: 1, request: REQUEST, state: 'pending' });

        const restarted = h.rebuild();
        const outcome = restarted.room.answerAsk(REQUEST.askId, {
            answers: [
                { id: 'q1', values: ['a'] },
                { id: 'q2', text: '就这个' },
            ],
        });
        expect(outcome).toEqual({ ok: true });
        expect(restarted.room.pendingAsks()).toBe(0);

        const again = restarted.rebuild();
        const answered = again.room.answeredAskRequests();
        expect(answered).toHaveLength(1);
        expect(answered[0]!.request.askId).toBe(REQUEST.askId);
        expect(answered[0]!.answer?.answers[0]).toMatchObject({ id: 'q1', values: ['a'] });
        expect(again.room.pendingAsks()).toBe(0);

        // 事件侧：一问一答，各一条；重建不追加任何东西
        expect(askEventsOf(again.store, h.spec.id)).toEqual(['ask.asked', 'ask.answered']);
    });
});
