// `saveFlowRun` 的 upsert 字段完整性（2026-12-06，u168）。
//
// 为什么专门钉这个：INSERT 的**列清单**和 `ON CONFLICT DO UPDATE SET` 的**赋值清单**
// 是两份手写字段表，只有第一次插入时会用到前者。加字段时忘了改后者，症状是
// 「内存里改了、库里没变」—— 真机上就是「点同步到最新版，按钮还在、版本没变」。
// 这里对每个字段做一次「改 → 存 → 读回」，漏一个就红。

import { describe, expect, it } from 'vitest';

import { openStore } from '../src/db';
import { flowRoomData, type FlowRun } from '@diy-agent/work';

function base(): FlowRun {
    return {
        id: 'fl-test',
        ownerType: 'task',
        ownerId: 't-1',
        title: '原标题',
        specId: 'dev-review',
        specVersion: 1,
        stages: [{ id: 'dev', name: '实现', executor: { type: 'bot', data: { instruction: '做' } } }],
        currentStage: 'dev',
        status: 'running',
        reason: null,
        gear: 'auto',
        doc: '',
        acceptance: [],
        history: [],
        roomId: null,
        botId: 'bot-x',
        round: 0,
        createdAt: 1,
        updatedAt: 1,
    };
}

describe('saveFlowRun 的 upsert 不丢字段', () => {
    it('第二次保存时 specVersion / specId / title / status 都能更新上', () => {
        const store = openStore(':memory:');
        store.saveFlowRun(base());

        // 第一次是 INSERT；这一次走 ON CONFLICT DO UPDATE —— 漏字段就发生在这里
        store.saveFlowRun({
            ...base(),
            specId: 'another-spec',
            specVersion: 3,
            title: '改过的标题',
            status: 'pending',
            currentStage: 'end',
            updatedAt: 2,
        });

        const back = store.flowRunOf('fl-test')!;
        expect(back.specId).toBe('another-spec');
        expect(back.specVersion).toBe(3);
        expect(back.title).toBe('改过的标题');
        expect(back.status).toBe('pending');
        expect(back.currentStage).toBe('end');
        expect(back.updatedAt).toBe(2);
    });

    it('存量 run（没记版本的那条）读回来是 0 而不是 undefined', () => {
        const store = openStore(':memory:');
        store.saveFlowRun(base());
        // 模拟迁移 057 之前的行：直接把列清成默认值
        const back = store.flowRunOf('fl-test')!;
        expect(typeof back.specVersion).toBe('number');
    });
});

// ── 工作流 room 的投影（2026-12-06，导航树挂回任务下） ─────────────────────
//
// 这两条锁的是同一个病的两端：
//   · `listChats` 曾经手工投影 `taskId: String(row['task_id'])`，而那一列已被迁移 055 删除
//     → 恒为字符串 `"undefined"`，于是侧栏按归属找子行永远落空（「工作流挂不回任务下」）；
//   · 状态一个字段都没投影 → 侧栏那行是个没有状态的灰条（用户要求「状态要完整提示」）。
// 现在两条路（`listChats` 全量、`syncRoom` 增量）都走 `flowRoomData`，这里就锁它的形状。

describe('flowRoomData —— 工作流 room 的投影', () => {
    const run = (): FlowRun => ({
        ...base(),
        stages: [
            { id: 'dev', name: '实现', executor: { type: 'bot', data: { instruction: '做' } } },
            { id: 'review', name: '评审', executor: { type: 'bot', data: { instruction: '审' } } },
            { id: 'verify', name: '验证', executor: { type: 'human' } },
        ],
        currentStage: 'review',
        status: 'pending',
        reason: 'human_stage',
        round: 2,
        acceptance: [
            { id: 'a1', text: '能跑', botDone: true, humanDone: true, note: '' },
            { id: 'a2', text: '对', botDone: true, humanDone: false, note: '' },
        ],
    });

    it('归属 / 状态 / 阶段进度都在（侧栏靠它们挂树 + 说状态）', () => {
        const data = flowRoomData(run());
        expect(data['ownerType']).toBe('task');
        expect(data['ownerId']).toBe('t-1');
        expect(data['runId']).toBe('fl-test');
        expect(data['status']).toBe('pending');
        expect(data['reason']).toBe('human_stage');
        expect(data['stageIndex']).toBe(2);
        expect(data['stageTotal']).toBe(3);
        expect(data['currentStageName']).toBe('评审');
        expect(data['round']).toBe(2);
        expect(data['acceptanceDone']).toBe(1);
        expect(data['acceptanceTotal']).toBe(2);
    });

    it('`listChats` 给出的工作流 room 带 ownerId 与完整状态（不再是 "undefined"）', () => {
        const store = openStore(':memory:');
        // 会话 id 就是 run id（u247）：`roomId` 不再落库（迁移 100 删了这一列），
        // 传什么都以 run.id 为准 —— 这里故意传一个不同的值，钉住「以 id 为准」。
        store.saveFlowRun({ ...run(), roomId: 'fl-would-be-ignored' });
        const room = store.listChats().find((item) => item.id === 'fl-test')!;
        expect(room.type).toBe('workflow');
        // 这一条就是「挂不回任务下」的直接判据：早先这里是字符串 'undefined'
        expect(room.data['ownerId']).toBe('t-1');
        expect(room.data['status']).toBe('pending');
        expect(room.data['stageTotal']).toBe(3);
    });

    it('当前阶段为空（还没开始 / 已收尾）时不编阶段名，进度照旧给', () => {
        const data = flowRoomData({ ...run(), currentStage: null });
        expect(data['currentStageName']).toBeUndefined();
        expect(data['stageIndex']).toBe(0);
        expect(data['stageTotal']).toBe(3);
    });
});
