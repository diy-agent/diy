// legacy-step-next.test.ts —— 旧数据只读兼容：step_next 退役后（2026-12-19），
// 旧库里还挂着 pending 的 step-next 投递仍能被崩溃恢复重投（notify: step-next 原形还原）。
//
// step_next 工具本身已删（不再产生新事件）；这条锁的是 recover() 的旧数据路径：
// notice(kind:'step-next') + chat_deliveries(pending) → recover → 模型收到 notify 信封，而不是普通 chat 人话。

import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';

import type { Item } from '@diy-agent/agent';
import { BOT_A, makeChat, waitFor } from './support/harness';

describe('旧 step-next 投递的只读兼容（step_next 已退役）', () => {
    it('崩在下一轮起跑前：recover 按 notice 原文还原 notify: step-next 重投', async () => {
        const h = await makeChat({ realAgent: true, cwd: tmpdir(), mockReply: '恢复了继续干' });
        const now = Date.now();
        const notice: Item = {
            id: 'n-legacy-step-next-1',
            seq: 1,
            order: 1,
            turn: 1,
            turnId: 'turn-legacy',
            at: now,
            status: 'done',
            type: 'notice',
            source: { kind: 'system', id: 'step-next', label: '已安排下一轮' },
            scope: 'self',
            target: { how: 'explicit', recipients: [BOT_A.id], reason: 'owner' },
            data: {
                text: '复审刚写的代码',
                kind: 'step-next',
                botId: BOT_A.id,
                note: '本轮没建 worktree',
            },
        };
        h.store.appendItem(h.spec.id, notice);
        h.store.setDelivery({
            chatId: h.spec.id,
            messageId: notice.id,
            botId: BOT_A.id,
            state: 'pending',
            text: '复审刚写的代码',
            mode: 'system',
            turn: 1,
            turnId: 'turn-legacy',
        });
        expect(h.store.interruptedByChat(now + 10)[h.spec.id]).toBe(1);

        const restarted = await makeChat({
            store: h.store,
            spec: h.spec,
            realAgent: true,
            cwd: tmpdir(),
            mockReply: '恢复了继续干',
        });
        void (await restarted.chat.recover());
        await waitFor(async () => restarted.modelCalls.length >= 1, 15_000);
        await waitFor(async () => !restarted.chat.busy(), 15_000);

        // 重投的信封保留 notify: step-next（带 note），不是一条 chat 人话
        const prompt = JSON.stringify(restarted.modelCalls[0]!.doStreamCalls[0] ?? {});
        expect(prompt).toContain('step-next');
        expect(prompt).toContain('复审刚写的代码');
        expect(prompt).toContain('本轮没建 worktree');
    });
});
