// flow-room-data.test.ts —— 工作流 room 的 `data` 到底喂给了谁（2026-12-06 评审的两个回归）。
//
// 这两条都是「投影改了、读的人没跟上」，而类型系统一声没吭（`as { flowRunId?: string }`
// 把不存在的键断言成了合法的 `undefined`）。所以锁的不是实现细节，是**下游行为**：
//   ① `chat.send` 的「默认对话对象 = 当前阶段 bot」还能不能取到 run；
//   ② 终态 run 的阶段进度不能显示成「0/4」（那样完成的那次看着像没开始）。

import { describe, expect, it } from 'vitest';

import { flowRoomData, openStore, type FlowRun } from '@diy-agent/entity-runtime';

import { allowsStartWorkflow, flowRunOfRoom } from '../server/app';

function run(over: Partial<FlowRun> = {}): FlowRun {
    return {
        id: 'fl-1',
        ownerType: 'task',
        ownerId: 'task:1',
        title: '一次跑法',
        specId: 'dev-review',
        specVersion: 1,
        stages: [
            { id: 'dev', name: '实现', executor: { type: 'bot', data: { instruction: '做' } } },
            { id: 'review', name: '评审', executor: { type: 'bot', data: { instruction: '审' } } },
            { id: 'verify', name: '验证', executor: { type: 'human' } },
            { id: 'end', name: '结束', executor: { type: 'end' } },
        ],
        currentStage: 'review',
        status: 'running',
        reason: null,
        gear: 'auto',
        doc: '',
        acceptance: [],
        history: [],
        roomId: 'fl-1-room',
        bots: { dev: 'bot-fl-1:dev', review: 'bot-fl-1:review' },
        round: 0,
        createdAt: 1,
        updatedAt: 1,
        ...over,
    };
}

describe('工作流 room 的 data → 下游读得到 run', () => {
    /*
     * 这两条要**一起**看：光测 helper 认哪个键是测不出回归的 —— 我实测过，
     * 拿掉 `flowRunId` 别名（或让 helper 只读旧名）测试都还是绿的，因为两条保险互相兜着。
     * 真正的回归是两条**同时**丢（当初就是这么发生的：投影改名、读方没跟、`as` 断言不报错）。
     * 所以这里分别钉住每一重，任何一重被拆都会红。
     */
    it('投影同时写 `runId` 与旧名 `flowRunId`（旧读方还在用，别名不能悄悄删）', () => {
        const data = flowRoomData(run());
        expect(data['runId']).toBe('fl-1');
        // 删这一行之前，先把 chat.send 那两处改成读 `runId` —— 否则工作流房间
        // 不带 @ 说话会退回任务助手（2026-12-06 评审实测的回归）
        expect(data['flowRunId']).toBe('fl-1');
    });

    it('`flowRunOfRoom` 认投影出来的键（改名不会把它读成 undefined）', () => {
        const store = openStore(':memory:');
        store.saveFlowRun(run());
        const data = flowRoomData(run());
        const room = { id: 'fl-1-room', type: 'workflow', data, members: [] } as never;
        // 这一条就是评审实测的回归：投影改名成 `runId` 后这里曾恒为 undefined，
        // 于是工作流房间不带 @ 说话会退回任务助手
        expect(flowRunOfRoom(store, room)?.id).toBe('fl-1');
    });

    it('只有新名字 `runId` 时也认（别名删掉那天 helper 不用改）', () => {
        const store = openStore(':memory:');
        store.saveFlowRun(run());
        const only = { id: 'fl-1-room', type: 'workflow', data: { runId: 'fl-1' }, members: [] } as never;
        expect(flowRunOfRoom(store, only)?.id).toBe('fl-1');
    });

    it('两个名字都认（老库里 rest 的 room.data 只有 flowRunId）', () => {
        const store = openStore(':memory:');
        store.saveFlowRun(run());
        const legacy = { id: 'fl-1-room', type: 'workflow', data: { flowRunId: 'fl-1' }, members: [] } as never;
        expect(flowRunOfRoom(store, legacy)?.id).toBe('fl-1');
    });

    it('非工作流房间 / 没有 run id → undefined（不瞎猜）', () => {
        const store = openStore(':memory:');
        expect(flowRunOfRoom(store, { id: 'task:1', type: 'task', data: {}, members: [] } as never)).toBeUndefined();
        expect(
            flowRunOfRoom(store, { id: 'w', type: 'workflow', data: { runId: '' }, members: [] } as never),
        ).toBeUndefined();
    });
});

describe('阶段进度：终态不能显示成「0/N」', () => {
    it('跑完的 run：进度是满的（不是 0）', () => {
        const data = flowRoomData(run({ status: 'completed', currentStage: null }));
        expect(data['stageIndex']).toBe(4);
        expect(data['stageTotal']).toBe(4);
        expect(data['currentStageName']).toBeUndefined();
    });

    it('取消的 run：也算走完了这段路（不谎报「还没开始」）', () => {
        expect(flowRoomData(run({ status: 'cancelled', currentStage: null }))['stageIndex']).toBe(4);
    });

    it('还没开始的 run：0（这时 0 才是对的）', () => {
        expect(flowRoomData(run({ status: 'queued', currentStage: null }))['stageIndex']).toBe(0);
    });

    it('跑到一半：就是那一段的号，且带段名', () => {
        const data = flowRoomData(run());
        expect(data['stageIndex']).toBe(2);
        expect(data['currentStageName']).toBe('评审');
    });
});

describe('工作流房里没有「再起一个工作流」的工具（u35）', () => {
    it('只有工作流房被收掉，任务房 / 项目房照常', () => {
        expect(allowsStartWorkflow('workflow')).toBe(false);
        expect(allowsStartWorkflow('task')).toBe(true);
        expect(allowsStartWorkflow('project')).toBe(true);
    });
});
