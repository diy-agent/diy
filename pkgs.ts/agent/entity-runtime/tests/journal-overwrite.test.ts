// journal-overwrite.test.ts —— 同一个 bot 在多个房间时，一份 journal 被互相覆盖（2026-12-09）。
//
// ⚠️ 这条**现在还是红的**（用 `it.fails` 钉住）：bug 在生产上真实存在，
// 修法（session 按房间分文件 / 共享单例）要走 `docs/plans/2026-12-09-storage-convergence.md`
// 的第 ④ 步，是独立的一次改动。
//
// 为什么先钉住：不在测试里留一条断言，这个 bug 会在「测试全绿」的表象下继续丢数据。
// 谁把第 ④ 步做完，这条会自动从「预期失败」变成「预期成功」→ 立刻红 → 提示把 `.fails` 去掉。
//
// ── 机制 ──────────────────────────────────────────────────────
//   · 每个 BotRuntime 有自己的 `sessions: Map<botId, TurnEngine>`；
//   · 每个 TurnEngine 在轮末 `journal.commit()` **整份重写** `.jsonl`
//     （`snapshot()` = 自己内存里那份 transcript）；
//   · 同一个 bot 挂在 N 个房间 ⇒ N 个 TurnEngine ⇒ 各写各的，**后写的把前面的覆盖掉**。
//
// 实测（生产）：`bot-01a2511e` 的 checkpoint（121 条）里，flow 房那批
// 「导航栏的工作流图标」「对齐所有chat的bot」全在，而任务房那三句人话一条都没有
// —— 谁最后 commit 谁赢。这比 seq 撞号更狠：即使 `(房间, 序号)` 认对了，
// 条目本身也已经被别的房间的 commit 抹掉了。

import { describe, expect, it } from 'vitest';

import type { Chat } from '@diy-agent/agent';
import { makeChat, BOT_A } from './support/harness';

const HUMAN = { id: 'human:我', name: '我', color: '', role: 'human' as const };

function chatSpec(id: string): Chat {
    return { id, type: 'project', data: { name: id }, botId: BOT_A.id };
}

describe('一个 bot 挂多个房间：journal 不能被互相覆盖（已知 bug）', () => {
    it.fails('A 房说 A1 → B 房说 B1 → A 房再说 A2 之后，journal 里 B1 必须还在', async () => {
        const a = await makeChat({ reply: () => 'A 回' });
        await a.chat.say({ text: 'A 房第一句', author: HUMAN });

        const b = await makeChat({ store: a.store, spec: chatSpec('chat:2'), reply: () => 'B 回' });
        await b.chat.say({ text: 'B 房那句不能丢', author: HUMAN });

        // A 再跑一轮：A 的内存 session 里没有 B 那句，它 commit 时整份覆盖
        await a.chat.say({ text: 'A 房第二句', author: HUMAN });

        // 判据：从 journal 重放出来，三句都在
        const entries = a.store.sessionJournal(BOT_A.id).load()?.entries ?? [];
        const blob = JSON.stringify(entries);
        expect(blob).toContain('A 房第一句');
        expect(blob).toContain('A 房第二句');
        expect(blob).toContain('B 房那句不能丢'); // ← 现在断在这里
    });

    it.fails('三个房间轮流说话之后，重启仍能看见每一房说过的话', async () => {
        const first = await makeChat({ reply: () => '1 回' });
        await first.chat.say({ text: '第一房的话', author: HUMAN });

        const second = await makeChat({ store: first.store, spec: chatSpec('chat:2'), reply: () => '2 回' });
        await second.chat.say({ text: '第二房的话', author: HUMAN });

        const third = await makeChat({ store: first.store, spec: chatSpec('chat:3'), reply: () => '3 回' });
        await third.chat.say({ text: '第三房的话', author: HUMAN });

        // 让最早那个房间再提交一次（这就是「后写覆盖先写」的触发点）
        await first.chat.say({ text: '第一房再说一句', author: HUMAN });

        const blob = JSON.stringify(first.store.sessionJournal(BOT_A.id).load()?.entries ?? []);
        expect(blob).toContain('第一房的话');
        expect(blob).toContain('第二房的话'); // ← 现在断在这里
        expect(blob).toContain('第三房的话'); // ← 现在断在这里
    });
});
