// workflow-meta.test.ts —— 工作流的 workflow 归属要贯通到 **bot 产出** 的消息上（2026-12-04）。
//
// 为什么必须有这条：工作流左栏「执行记录」点一下要滚到聊天里的那一条。启动指令带 meta 只解决
// 一半 —— bot 自己的回复（人真正要看的东西）也得带 stepRunId，否则点了只会落到那句「@dev …」。

import { describe, expect, it } from 'vitest';

import { HUMAN, makeRoom, waitFor } from './support/harness';

const WORKFLOW_AUTHOR = { id: 'workflow', name: '工作流', color: '#a1a1aa', role: 'system' as const };

describe('workflow 归属贯通', () => {
    it('带 workflow 的指令发出后，bot 本轮的产出也带同一个 stepRunId', async () => {
        const h = makeRoom();
        await h.room.say({
            text: '@diy 做这一步',
            author: WORKFLOW_AUTHOR,
            kind: 'system',
            recipients: ['room:1'],
            scope: 'room',
            workflow: { runId: 'run-1', nodeId: 'dev', unitId: 'w1', stepRunId: 'sr-1' },
        });

        await waitFor(() => h.items().some((item) => item.author?.id === 'room:1'));

        const command = h.items().find((item) => item.author?.id === 'workflow');
        expect(command?.workflow?.stepRunId).toBe('sr-1');

        const reply = h.items().find((item) => item.author?.id === 'room:1');
        expect(reply?.workflow?.stepRunId).toBe('sr-1');
        expect(reply?.workflow?.unitId).toBe('w1');
    });

    it('人话（没有 workflow）不会给 bot 产出乱打归属', async () => {
        const h = makeRoom();
        await h.room.say({ text: '随便聊两句', author: HUMAN });
        await waitFor(() => h.items().some((item) => item.author?.id === 'room:1'));
        const reply = h.items().find((item) => item.author?.id === 'room:1');
        expect(reply?.workflow).toBeUndefined();
    });
});
