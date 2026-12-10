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

import { createDiy2App, type Diy2App } from '../server/app';
import { resolveConfig } from '../server/config';
import { seedSampleRooms } from '../server/sample-rooms';

const moduleDir = join(import.meta.dirname, '..');
let home = '';
let app: Diy2App;
let server: Server;
let binding: ChannelClientBinding;
let transport: WsTransport;

beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'diy2-recovery-'));
    const fixture = openStore(join(home, 'diy2.db'));
    seedSampleRooms(fixture);
    /*
     * 造两种「上次没跑完」：
     *   · 房间侧：`proj:diy` 有 2 条没投出去（`pending`），`task:t-001` 有 1 条 `working`
     *     （进程重启后它是孤儿）—— 两条都该出现在清单里；
     *   · 已完结的（`delivered`）**不该**出现。
     */
    fixture.setDelivery({ roomId: 'proj:diy', messageId: 'm-1', botId: 'b1', state: 'pending' });
    fixture.setDelivery({ roomId: 'proj:diy', messageId: 'm-2', botId: 'b1', state: 'pending' });
    fixture.setDelivery({ roomId: 'task:t-001', messageId: 'm-3', botId: 'b1', state: 'working' });
    fixture.setDelivery({ roomId: 'task:t-001', messageId: 'm-4', botId: 'b1', state: 'delivered' });
    fixture.db.close();

    app = await createDiy2App({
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
    /** `idleMs` = 这个房间多久没动静了（服务端只在「确实静了很久」时才给） */
    rooms: Array<{ id: string; title: string; messages: number; idleMs?: number }>;
    runs: Array<{ id: string; title: string }>;
}

describe('启动恢复清单', () => {
    it('只列还有活的房间，带条数与标题（已完结的不出现）', async () => {
        const list = await binding.invoke<unknown, RecoveryList>('diy2.recovery.list', { input: {} });

        // 按消息数倒序：人最先想恢复的通常是积压最多的那个
        expect(list.rooms.map((room) => [room.id, room.messages])).toEqual([
            ['proj:diy', 2],
            ['task:t-001', 1],
        ]);
        // 标题是人话（不是裸 id）—— 清单要让人认得出「这是哪个任务」
        expect(list.rooms[0]!.title).toBe('diy');
    });

    it('每个实例只给一次：再拉一次就是空的（刷新页面不会又弹出来）', async () => {
        // 用户 2026-12-09：「点击跳过刷新后又出现……应该在启动后显示一次，点击后即消除」。
        // 判据在实例内存（`recoveryServed`），不靠前端也不落盘 —— 所以直接拉两次就能钉住。
        const first = await binding.invoke<unknown, RecoveryList>('diy2.recovery.list', { input: {} });
        expect(first.rooms.length + first.runs.length).toBeGreaterThan(0);

        const second = await binding.invoke<unknown, RecoveryList>('diy2.recovery.list', { input: {} });
        expect(second.rooms).toEqual([]);
        expect(second.runs).toEqual([]);
    });

    it('清单是只读的：看一眼不会把 bot 点着', async () => {
        /*
         * 这条是清单能用在生产库副本上的前提。
         * 判据：看完之后投递**还在原位**（`recover()` 会改它们的状态）。
         */
        await binding.invoke<unknown, RecoveryList>('diy2.recovery.list', { input: {} });

        const db = openStore(join(home, 'diy2.db'));
        try {
            expect(db.pendingByRoom()).toEqual({ 'proj:diy': 2, 'task:t-001': 1 });
        } finally {
            db.db.close();
        }
    });

    it('**正在跑**的房间不算「上次没跑完」—— 不能拿在途的 working 去打扰人', async () => {
        /*
         * 现场（2026-12-08 用户报）：提示每次开新页面都弹「上次还有 1 项没跑完」，
         * 而那个房间的 bot 其实正在正常干活（日志里每十几秒一条 LLM 请求、items 一直在长）。
         *
         * 根因：`working` 的语义就是「正在处理」，它**本来就该在跑的时候存在**。
         * 拿它当「上次没跑完」等于只要有长跑的房间，这条提示就永远挂在标题栏下面。
         *
         * 判据改成「房间最近还有产出 ⇒ 在跑，不算」。这里造一个**刚产出过**的房间，
         * 它必须**不**出现在清单里。
         */
        const db = openStore(join(home, 'diy2.db'));
        try {
            // task:t-001 刚产出一条（= 它活着），并且挂着一条 working 投递
            db.appendItem('task:t-001', {
                id: 'fresh-item',
                seq: (db.seqOf('task:t-001') ?? 0) + 1,
                turnId: 'turn-live',
                type: 'chat',
                at: Date.now(),
                status: 'done',
                author: { id: 'bot:x', name: 'x', color: '#000', role: 'bot' },
                data: { text: '还在干活' },
            });
            db.setDelivery({ roomId: 'task:t-001', messageId: 'live-1', botId: 'bot-x', state: 'working' });
        } finally {
            db.db.close();
        }

        const list = await binding.invoke<unknown, RecoveryList>('diy2.recovery.list', { input: {} });
        // 刚有产出的房间不在清单里（它的 working 是在途，不是遗留）
        expect(list.rooms.map((room) => room.id)).not.toContain('task:t-001');
        // 而 proj:diy 从没产出过 ⇒ 仍然算「上次遗留」，该提示（见上一条测试）
        expect(list.rooms.map((room) => room.id)).toContain('proj:diy');
    });

    it('真静了很久的房间要报出来，并带「静了多久」（人才判断得出该不该恢复）', async () => {
        /*
         * 反面对照：如果只做「有产出就跳过」，那真孤儿也会被一起跳过 —— 提示就永远不响了。
         * 这里把最后一条产出的时刻挪到 30 分钟前，清单必须**重新**包含它，且带 `idleMs`。
         */
        const db = openStore(join(home, 'diy2.db'));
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

        const list = await binding.invoke<unknown, RecoveryList>('diy2.recovery.list', { input: {} });
        const stale = list.rooms.find((room) => room.id === 'proj:diy');
        expect(stale).toBeDefined();
        // 静了约 30 分钟：界面据此显示「静了 30 分钟」
        expect(stale?.idleMs).toBeGreaterThanOrEqual(29 * 60 * 1000);
    });

    it('只恢复勾选的房间 —— 没勾的继续懒着（清单的意义在这里）', async () => {
        const result = await binding.invoke<unknown, { rooms: string[] }>('diy2.recovery.run', {
            input: { rooms: ['task:t-001'] },
        });
        // 只报「真的激活了的」那一个
        expect(result.rooms).toEqual(['task:t-001']);
        // 不存在 / 没选的房间不报（`proj:diy` 虽然有条目，但没勾）
        expect(result.rooms).not.toContain('proj:diy');
    });
});
