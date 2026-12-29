// recovery.test.ts —— 启动恢复清单（2026-12-08）。
//
// 用户原话：「更好的方案是显示一个清单，让用户判断是否恢复启动前的运行中的对话」。
//
// 判据不是「接口存在」，而是三件会让人踩到坑的事：
//   ① 清单**只列真的还有活的**（已完结的投递 / 非 running 的 run 不该出现）；
//   ② 清单是**只读**的 —— 拿生产库副本起来时，看一眼不能就把 bot 点着了；
//   ③ 「没勾选的不恢复」：只恢复选中的房间，其余继续懒着（这是清单存在的意义）。

import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openStore } from '@diy-agent/entity-runtime';
import { ChannelClientBinding } from '@diy-agent/rpc';
import { WsTransport, connectWs } from '@diy-agent/rpc/ws/browser';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createDiyApp, type DiyApp } from '../server/app';
import { resolveConfig } from '@diy-agent/diy-runtime';
import { seedSampleChats } from '@diy-agent/diy-maintenance';

const moduleDir = join(import.meta.dirname, '..');
let home = '';
let app: DiyApp;
let server: Server;
let binding: ChannelClientBinding;
let transport: WsTransport;

beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'diy-recovery-'));
    const fixture = openStore(join(home, 'diy.db'));
    seedSampleChats(fixture);
    /*
     * 造两种「上次没跑完」：
     *   · 房间侧：`proj:diy` 有 2 条没投出去（`pending`），`task:t-001` 有 1 条 `working`
     *     （进程重启后它是孤儿）—— 两条都该出现在清单里；
     *   · 已完结的（`delivered`）**不该**出现。
     */
    fixture.setDelivery({ chatId: 'proj:diy', messageId: 'm-1', botId: 'b1', state: 'pending' });
    fixture.setDelivery({ chatId: 'proj:diy', messageId: 'm-2', botId: 'b1', state: 'pending' });
    /*
     * `working` 要算「上次遗留」，光有投递行不够 —— 得有「那一轮还没收尾」这个事实（2026-12-11 起）。
     * 轮开始时刻必须早于本进程（fixture 在 `createDiyApp` 之前，天然满足）。
     */
    fixture.openTurn('task:t-001', { botId: 'b1', turn: 1, turnId: 'turn-open', at: Date.now() - 60_000 });
    fixture.setDelivery({ chatId: 'task:t-001', messageId: 'm-3', botId: 'b1', state: 'working', turnId: 'turn-open' });
    fixture.setDelivery({ chatId: 'task:t-001', messageId: 'm-4', botId: 'b1', state: 'delivered' });
    fixture.db.close();

    app = await createDiyApp({
        config: await resolveConfig({ moduleDir, mode: 'development', overrides: { home, resume: 'off' } }),
        webDir: null,
    });
    server = createServer(app.handle);
    server.on('upgrade', (req, socket, head) => {
        app.handleUpgrade(req, socket, head);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('没有端口');
    transport = new WsTransport(await connectWs(`ws://127.0.0.1:${String(address.port)}/rpc`, { timeoutMs: 2_000 }));
    binding = new ChannelClientBinding(transport);
});

afterEach(async () => {
    transport.close();
    app.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
});

interface RecoveryList {
    /** 清单对应的启动时刻（前端拿它 + 房间 ids 当指纹，管「同一份清单只提示一次」） */
    bootAt?: number;
    /** `idleMs` = 这个房间多久没动静了（服务端只在「确实静了很久」时才给） */
    chats: Array<{ id: string; title: string; messages: number; idleMs?: number }>;
}

describe('启动恢复清单', () => {
    it('只列还有活的房间，带条数与标题（已完结的不出现）', async () => {
        const list = await binding.invoke<unknown, RecoveryList>('diy.recovery.list', { input: {} });

        // 按消息数倒序：人最先想恢复的通常是积压最多的那个
        expect(list.chats.map((chat) => [chat.id, chat.messages])).toEqual([
            ['proj:diy', 2],
            ['task:t-001', 1],
        ]);
        // 标题是人话（不是裸 id）—— 清单要让人认得出「这是哪个任务」
        expect(list.chats[0]!.title).toBe('diy');
    });

    it('同一实例里可以重复拉：返回同一份清单（结果缓存；刷新/重连/第二个标签页都不会丢）', async () => {
        // 2026-12-23 用户报：迁移态重启后前端 10:03:10.6 拉过一次（把清单消费掉），之后页面重建/
        // 刷新再拉全是空 → 横条再也没出现在人眼前。清单改成「算一次、缓存住、谁问都给同一份」，
        // 「只提示一次」交给界面按指纹（bootAt + 房间 ids）记。
        const first = await binding.invoke<unknown, RecoveryList>('diy.recovery.list', { input: {} });
        expect(first.chats.length).toBeGreaterThan(0);
        expect(first.bootAt).toBeGreaterThan(0);

        const second = await binding.invoke<unknown, RecoveryList>('diy.recovery.list', { input: {} });
        expect(second).toEqual(first);
    });

    it('清单是只读的：看一眼不会把 bot 点着', async () => {
        /*
         * 这条是清单能用在生产库副本上的前提。
         * 判据：看完之后投递**还在原位**（`recover()` 会改它们的状态）。
         */
        await binding.invoke<unknown, RecoveryList>('diy.recovery.list', { input: {} });

        const db = openStore(join(home, 'diy.db'));
        try {
            expect(db.pendingByChat()).toEqual({ 'proj:diy': 2, 'task:t-001': 1 });
        } finally {
            db.db.close();
        }
    });

    it('历史脏行不是「上次断掉」：轮已经收尾 / 轮根本没有行 —— 都不列', async () => {
        /*
         * 用户 2026-12-13 报：「现在每次把很多错误的历史会话都列出来」。
         * 两种脏源的现场（生产库 9 条、lab 库 1 条 `working` 就是它们）：
         *   · `turns` 是 2026-12-11 才建的 —— **那之前的轮没有行**，`working` join 不上任何轮；
         *   · 崩在「轮收尾」与「投递标 delivered」之间（H4）—— 轮已结束，投递还 `working`。
         * 两者都不该被当成「上次还挂着」，否则清单一开就是一堆早就死掉的会话。
         */
        const db = openStore(join(home, 'diy.db'));
        try {
            db.setDelivery({ chatId: 'proj:diy', messageId: 'legacy-1', botId: 'b1', state: 'working' });
            db.openTurn('proj:diy', { botId: 'b1', turn: 1, turnId: 'turn-closed', at: Date.now() - 60_000 });
            db.setDelivery({
                chatId: 'proj:diy',
                messageId: 'h4-1',
                botId: 'b1',
                state: 'working',
                turnId: 'turn-closed',
            });
            db.closeTurn('proj:diy', 'b1');
        } finally {
            db.db.close();
        }

        const list = await binding.invoke<unknown, RecoveryList>('diy.recovery.list', { input: {} });
        // proj:diy 只剩那 2 条 `pending` 算数（看得到它）；两条脏 `working` 不能把条数顶上去
        expect(list.chats.find((chat) => chat.id === 'proj:diy')?.messages).toBe(2);
    });

    it('已软删 bot 的房间不列（迁移 150 收敛掉的 task bot 只剩只读历史）', async () => {
        /*
         * 用户 2026-12-29 报：重启后恢复清单里冒出一个静了 23 小时的「待恢复」——
         * 其实是迁移 150-task-bot-convergence 软删掉的老 task bot 房：它被一次 SIGTERM 打断，
         * 留下 working 投递 + 未收尾轮；bot 已经软删（只读历史），不是「待恢复」。
         */
        const db = openStore(join(home, 'diy.db'));
        try {
            const botId = db.ensureBot('assistant', 'task:dead-1');
            db.openTurn('task:dead-1', { botId, turn: 1, turnId: 'turn-dead', at: Date.now() - 60_000 });
            db.setDelivery({
                chatId: 'task:dead-1',
                messageId: 'm-dead',
                botId,
                state: 'working',
                turnId: 'turn-dead',
            });
            db.softDeleteBot(botId);
        } finally {
            db.db.close();
        }

        const list = await binding.invoke<unknown, RecoveryList>('diy.recovery.list', { input: {} });
        expect(list.chats.map((chat) => chat.id)).not.toContain('task:dead-1');
    });

    it('**本进程**刚排上 / 刚开轮的账不算「上次断掉」（判据是 `bootAt`，不是「多久没产出」）', async () => {
        /*
         * 现场（2026-12-08 用户报）：提示每次开新页面都弹，而那个房间的 bot 其实正在正常干活。
         * 现在不用猜：`pending` 的 `updated_at` 与 `working` 那一轮的 `started_at` 都晚于启动时刻
         * ⇒ 它们是本进程的账，不是上一进程的。
         */
        const db = openStore(join(home, 'diy.db'));
        try {
            // 本进程刚排上（updated_at = now > bootAt）
            db.setDelivery({ chatId: 'task:t-001', messageId: 'fresh-1', botId: 'b1', state: 'pending' });
            // 本进程刚开的一轮（started_at = now > bootAt）
            db.openTurn('proj:diy', { botId: 'b2', turn: 2, turnId: 'turn-live', at: Date.now() });
            db.setDelivery({
                chatId: 'proj:diy',
                messageId: 'live-1',
                botId: 'b2',
                state: 'working',
                turnId: 'turn-live',
            });
        } finally {
            db.db.close();
        }

        const list = await binding.invoke<unknown, RecoveryList>('diy.recovery.list', { input: {} });
        // task:t-001 仍是那 1 条 working（上一条测试说的轮），本进程的 pending 不算
        expect(list.chats.find((chat) => chat.id === 'task:t-001')?.messages).toBe(1);
        // proj:diy：fixture 的 2 条 pending 算，本进程的 working 不算
        expect(list.chats.find((chat) => chat.id === 'proj:diy')?.messages).toBe(2);
    });

    it('「静了多久」仍然带上（给人判断的补充信息）', async () => {
        const db = openStore(join(home, 'diy.db'));
        try {
            const stale = Date.now() - 30 * 60 * 1000;
            db.appendItem('proj:diy', {
                id: 'stale-item',
                seq: (db.seqOf('proj:diy') ?? 0) + 1,
                turnId: 'turn-stale',
                type: 'chat',
                at: stale,
                status: 'done',
                author: { id: 'bot:x', name: 'x', color: '#000', role: 'bot' },
                data: { text: '半小时前的最后一句' },
            });
        } finally {
            db.db.close();
        }

        const list = await binding.invoke<unknown, RecoveryList>('diy.recovery.list', { input: {} });
        const stale = list.chats.find((chat) => chat.id === 'proj:diy');
        expect(stale).toBeDefined();
        // 静了约 30 分钟：界面据此显示「静了 30 分钟」
        expect(stale?.idleMs).toBeGreaterThanOrEqual(29 * 60 * 1000);
    });

    it('恢复 worker 会话时续租（#259 u2）：expired 租约续回 active，不等过期', async () => {
        const db = openStore(join(home, 'diy.db'));
        let sessionId = '';
        let leaseId = '';
        try {
            const lease = db.acquireWorkerLease({ workId: 'task:t-001' });
            sessionId = lease.sessionId;
            leaseId = lease.id;
            // 上次宿主不在了 → 租约过期
            db.db.prepare('UPDATE work_worker_leases SET expires_at = 1 WHERE id = ?').run(lease.id);
            // 未投递且没有正文 → recover 不会真发模型请求（走 failed 分支），但会先续租
            db.setDelivery({
                chatId: sessionId,
                messageId: 'm-worker-recover',
                botId: lease.workerBotId,
                state: 'pending',
            });
        } finally {
            db.db.close();
        }

        const result = await binding.invoke<unknown, { chats: string[] }>('diy.recovery.run', {
            input: { chats: [sessionId] },
        });
        expect(result.chats).toEqual([sessionId]);

        const after = openStore(join(home, 'diy.db'));
        try {
            let fresh = after.workerLeaseOf(leaseId);
            for (let i = 0; i < 100 && fresh?.status !== 'active'; i++) {
                await new Promise((resolve) => setTimeout(resolve, 20));
                fresh = after.workerLeaseOf(leaseId);
            }
            expect(fresh?.status).toBe('active');
            expect(fresh?.endedAt).toBeNull();
            expect(fresh?.expiresAt).toBeGreaterThan(Date.now() + 5 * 60_000);
        } finally {
            after.db.close();
        }
    });

    it('只恢复勾选的房间 —— 没勾的继续懒着（清单的意义在这里）', async () => {
        // 批 11 / u43：Work 没有自己的房 —— 用 dir bot 房（proj:diy）验「只恢复勾选的房间」
        const result = await binding.invoke<unknown, { chats: string[] }>('diy.recovery.run', {
            input: { chats: ['proj:diy'] },
        });
        // 只报「真的激活了的」那一个
        expect(result.chats).toEqual(['proj:diy']);
        // 不存在 / 没选的房间不报（proj:notes 也有 stale working，但恢复不了）
        expect(result.chats).not.toContain('task:t-001');
    });
});
