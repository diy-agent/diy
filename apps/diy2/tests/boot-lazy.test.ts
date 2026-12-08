// boot-lazy.test.ts —— 启动**不构造房间 actor**，但列表照常完整（2026-12-08）。
//
// 背景（真库实测，CPU profile cpu-2026-12-08T18-47-59）：
//   启动卡顿的 92.3% 在 `bootstrapRooms`，其中 `RoomActor` 构造占 90.8% ——
//   `sessionOf` 55% + `primeResumeSpend` 33.5%，两者都在重放成员的 `.jsonl`。
//   一份 101MB 的会话文件被 7 个工作流房间各读一遍 ⇒ 单房 2~5 秒、装配 12 秒、
//   期间事件循环卡 3~5 秒（`[diy2:lag]` 那一排）。
//
// 改法：`rooms` 从「全部房间的真源」退化成「**已激活房间的缓存**」；
//   `bootstrapRooms()` 只写成员表，不构造 actor；actor 由 `roomOf()` 按需懒建。
//   侧栏要的状态改从库查（`queuedByRoom` / `pendingAsksByRoom` / `unreadByRoom`）。
//
// 这个测试守两件事，缺一样这轮优化就等于用「功能丢失」换速度：
//   ① 列表必须返回**全部**房间（否则侧栏少房间）；
//   ② 未激活的房间也要能看见「有活在排队」（以前这个数只有 actor 给得出）。

import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openStore, newEntityId } from '@diy-agent/entity-runtime';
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
let rpcUrl = '';

beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'diy2-boot-lazy-'));
    /*
     * 数据根里先种一批房间（示例容器 + 一个真实任务），**再启动** ——
     * 这样启动时库里就有多个房间，能验证「没构造 actor 也全都列得出来」。
     */
    const fixture = openStore(join(home, 'diy2.db'));
    fixture.upsertBotProfile({
        id: 'profile-lazy',
        type: 'task',
        name: '任务助手',
        color: '#a1a1aa',
        instructions: '',
        modelKey: null,
        reasoningEffort: null,
        createdAt: 1,
        updatedAt: 1,
    });
    seedSampleRooms(fixture);
    fixture.saveTask({
        id: newEntityId(),
        title: '懒建验证用任务',
        summary: '',
        body: '',
        projectId: 'proj:diy',
        workspace: '/tmp',
        status: 'open',
        closedAt: null,
        pinnedAt: null,
    });
    fixture.db.close();

    app = await createDiy2App({
        config: await resolveConfig({ moduleDir, mode: 'development', overrides: { home } }),
        webDir: null,
    });
    server = createServer(app.handle);
    server.on('upgrade', (req, socket, head) => {
        app.handleUpgrade(req, socket, head);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('没有端口');
    rpcUrl = `ws://127.0.0.1:${address.port}/rpc`;
});

afterEach(async () => {
    app.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
});

describe('启动不构造房间 actor（懒建）', () => {
    it('列表返回库里的每个房间 —— 即便它从没被打开过', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const list = await binding.invoke<unknown, Array<{ id: string }>>('diy2.rooms.list', { input: {} });
            const ids = list.map((room) => room.id).sort();

            // 侧栏列表 = 库里的房间全集（少一个就说明懒建把列表也弄丢了）
            const db = openStore(join(home, 'diy2.db'));
            try {
                expect(ids).toEqual(
                    db
                        .listRooms()
                        .map((room) => room.id)
                        .sort(),
                );
            } finally {
                db.db.close();
            }
        } finally {
            transport.close();
        }
    });

    it('没打开过的房间也能显示「有几条在排队」—— 这个数现在来自库', async () => {
        /*
         * 以前 `queued` 读 `actor.queuedByBot()`，只有 actor 存在时才有值。
         * 懒建之后「没打开过的房间」没有 actor —— 换成库侧聚合（`store.queuedByRoom`）才看得见。
         * 这一条就是那次替换的判据：投递写进库、房间**不打开**，列表里仍要有 queued。
         */
        const db = openStore(join(home, 'diy2.db'));
        const task = db.listTasks().find((row) => row.title === '懒建验证用任务');
        if (task === undefined) throw new Error('测试任务没建出来');
        db.setDelivery({ roomId: task.id, messageId: 'pending-1', botId: 'b-never', state: 'pending' });
        db.db.close();

        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const list = await binding.invoke<unknown, Array<{ id: string; queued?: number }>>('diy2.rooms.list', {
                input: {},
            });
            expect(list.find((room) => room.id === task.id)?.queued).toBe(1);
        } finally {
            transport.close();
        }
    });

    it('未激活房间的排队数只挂在第一个席位（不重复显示成 N 份）', async () => {
        /*
         * `bots.rows` 是「房间 × 席位」的展开表。未激活的房间没有 actor，只能拿到
         * 「这房间一共几条排队」（`store.queuedByRoom`）—— 那份数**分不出是谁**。
         * 第一版把它挂给了每个席位，于是一个 6 席位的房间会把同一批消息显示成 6 份，
         * 比不显示更误导。现在只挂第一个席位。
         */
        const db = openStore(join(home, 'diy2.db'));
        const task = db.listTasks().find((row) => row.title === '懒建验证用任务');
        if (task === undefined) throw new Error('测试任务没建出来');
        db.setDelivery({ roomId: task.id, messageId: 'p-1', botId: 'b-never', state: 'pending' });
        db.setDelivery({ roomId: task.id, messageId: 'p-2', botId: 'b-never', state: 'pending' });
        db.db.close();

        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const payload = await binding.invoke<unknown, { rows: Array<{ roomId: string; queued?: number }> }>(
                'diy2.botProfiles.rows',
                { input: {} },
            );
            const mine = payload.rows.filter((row) => row.roomId === task.id);
            expect(mine.length).toBeGreaterThan(0);
            // 只有一行带 queued，且值 = 房间总数（不是 每行 × 2）
            expect(mine.filter((row) => row.queued !== undefined)).toHaveLength(1);
            expect(mine.find((row) => row.queued !== undefined)?.queued).toBe(2);
        } finally {
            transport.close();
        }
    });
});
