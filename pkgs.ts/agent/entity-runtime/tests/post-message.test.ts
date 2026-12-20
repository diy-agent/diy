// post-message.test.ts —— 跨 bot 发消息的工具面（2026-12-01）。
//
// 锁三件事：
//   1. 按 id 或**名字**都能选中目标房间（模型手里通常只有名字）；
//   2. 目标不在时把「可投的房间」列出来，而不是静默失败；
//   3. 一轮有上限 —— 跨房间消息会叫醒那边的成员，两个 agent 互相发能把机器烧穿。

import { describe, expect, it } from 'vitest';

import { postMessageTool } from '../../chat-tools/src/post-message';

function makeHost() {
    const posted: { toBotId: string; text: string }[] = [];
    return {
        posted,
        list: () => [
            { id: 'task-a', name: '重构信封' },
            { id: 'proj:diy', name: 'diy' },
        ],
        post: async (input: { toBotId: string; text: string }) => {
            posted.push(input);
            return { ok: true as const, messageId: `u-${String(posted.length)}` };
        },
    };
}

/** 直接调 execute（工具在测试里没有 SDK 运行环境） */
async function run(tool: unknown, input: { to: string; text: string }) {
    const execute = (tool as { execute: (input: { to: string; text: string }) => Promise<unknown> }).execute;
    return (await execute(input)) as { ok: boolean; messageId?: string; error?: string };
}

describe('post_message', () => {
    it('按房间名或 id 都能发出去', async () => {
        const host = makeHost();
        const tool = postMessageTool(host);

        expect(await run(tool, { to: '重构信封', text: '这边合完了' })).toEqual({ ok: true, messageId: 'u-1' });
        expect(await run(tool, { to: 'proj:diy', text: '第二句' })).toEqual({ ok: true, messageId: 'u-2' });
        expect(host.posted.map((one) => one.toBotId)).toEqual(['task-a', 'proj:diy']);
    });

    it('目标不存在 ⇒ 说明白，并把可投的 bot 列出来', async () => {
        const result = await run(postMessageTool(makeHost()), { to: '不存在的房', text: 'hi' });
        expect(result.ok).toBe(false);
        expect(result.error).toContain('找不到');
        expect(result.error).toContain('重构信封(task-a)');
    });

    it('一轮最多 3 条：第 4 条被拒（防两个 agent 互相发把机器烧穿）', async () => {
        const tool = postMessageTool(makeHost());
        for (let i = 0; i < 3; i += 1) expect((await run(tool, { to: '重构信封', text: `第 ${i} 条` })).ok).toBe(true);
        const blocked = await run(tool, { to: '重构信封', text: '第 4 条' });
        expect(blocked.ok).toBe(false);
        expect(blocked.error).toContain('最多发 3 条');
    });
});
