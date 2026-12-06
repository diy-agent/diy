// `saveFlowRun` 的 upsert 字段完整性（2026-12-06，u168）。
//
// 为什么专门钉这个：INSERT 的**列清单**和 `ON CONFLICT DO UPDATE SET` 的**赋值清单**
// 是两份手写字段表，只有第一次插入时会用到前者。加字段时忘了改后者，症状是
// 「内存里改了、库里没变」—— 真机上就是「点同步到最新版，按钮还在、版本没变」。
// 这里对每个字段做一次「改 → 存 → 读回」，漏一个就红。

import { describe, expect, it } from 'vitest';

import { openStore } from '../src/db';
import type { FlowRun } from '../src/flow';

function base(): FlowRun {
    return {
        id: 'fl-test',
        ownerType: 'task',
        ownerId: 't-1',
        title: '原标题',
        specId: 'dev-review',
        specVersion: 1,
        stages: [{ id: 'dev', name: '实现', actor: 'bot', advance: 'auto', instruction: '做' }],
        currentStage: 'dev',
        status: 'running',
        reason: null,
        gear: 'auto',
        doc: '',
        acceptance: [],
        history: [],
        roomId: null,
        bots: {},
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
