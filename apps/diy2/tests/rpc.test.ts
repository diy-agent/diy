// tests/rpc.test.ts —— `/rpc`（WS）上的房间事件流 + 订阅观测。
//
// 只验接线：一条连接 → 订阅房间 → 首帧 ready → 房间事件（cancel 广播 done）能推回来，
// 以及 `streams` 能看见「谁在订什么」。LLM 不参与（发消息会真跑模型）。

import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ChannelClientBinding } from '@diy-agent/rpc';
import { WsTransport, connectWs } from '@diy-agent/rpc/ws/browser';
import { StreamHub } from '@diy-agent/chat-transport-rpc';
import { openStore, type UnitBoard } from '@diy-agent/entity-runtime';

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
    home = mkdtempSync(join(tmpdir(), 'diy2-rpc-'));
    // 示例房间是 fixture：启动路径不再种（2026-11-29），测试自己种 —— 与 `./sha.sh seed` 同一份实现。
    // 种完就关掉这条连接，交给 createDiy2App 自己开（两个 DatabaseSync 同时写会撞 BUSY）。
    const fixture = openStore(join(home, 'diy2.db'));
    seedSampleRooms(fixture);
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

describe('/rpc 房间事件流', () => {
    it('订阅 → ready → 房间事件；streams 能看见订阅关系', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        const controller = new AbortController();
        try {
            const handle = await binding.serverStream(
                'room',
                { input: { room: 'task:t-001' } },
                { signal: controller.signal },
            );
            const iterator = handle[Symbol.asyncIterator]();

            // 首帧 ready：客户端据此知道「从现在起事件连续」，补拉一次快照
            expect((await iterator.next()).value).toEqual({ kind: 'ready' });

            // 观测：这条连接正在订 task:t-001
            const streams = await binding.invoke<unknown, Array<{ conn: string; rooms: string[]; since: number }>>(
                'streams',
                { input: {} },
            );
            expect(streams).toEqual([
                { conn: expect.stringMatching(/^ws-\d+$/), rooms: ['task:t-001'], since: expect.any(Number) },
            ]);

            // 房间事件：删房间会广播 { kind: 'done' }（不跑模型）
            await binding.invoke('diy2.rooms.remove', { input: { id: 'task:t-001' } });
            const event = await Promise.race([
                iterator.next(),
                new Promise((_, reject) => setTimeout(() => reject(new Error('等事件超时')), 2_000)),
            ]);
            expect(event).toEqual({ value: { kind: 'done' }, done: false });
        } finally {
            controller.abort();
            transport.close();
        }
    });

    it('命令面：rooms 列表 / 建任务 / 草稿读写都走 RPC', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const rooms = await binding.invoke<unknown, Array<{ id: string; type: string }>>('diy2.rooms.list', {
                input: {},
            });
            expect(rooms.some((room) => room.id === 'task:t-001')).toBe(true);

            const created = await binding.invoke<unknown, { id: string; data: { number?: number; taskDir?: string } }>(
                'diy2.rooms.create',
                { input: { type: 'task', name: 'RPC 任务', data: { projectId: 'proj:diy' } } },
            );
            expect(created.id).toMatch(/^[0-9a-f-]{36}$/);
            expect(created.data.number).toBeGreaterThan(0);
            expect(created.data.taskDir).toMatch(/tasks\/\d{4}-\d{2}-\d{2}\//);

            // 侧栏的 #号 来自 `rooms.list`（内存 spec），不是 create 的回包：
            // 只验 create 会漏掉「本次运行内建的任务没有 number」这个 bug（用户报过）。
            // `taskDir` 同一根因（库侧派生、create 时手写的 spec 里没有），一并钉住。
            const listed = await binding.invoke<
                unknown,
                Array<{ id: string; data: { number?: number; taskDir?: string } }>
            >('diy2.rooms.list', { input: {} });
            const mine = listed.find((room) => room.id === created.id);
            expect(mine?.data.number).toBe(created.data.number);
            expect(mine?.data.taskDir).toBe(created.data.taskDir);

            await binding.invoke('diy2.drafts.put', {
                input: { owner: created.id, field: 'composer', value: { text: '半句话' } },
            });
            const drafts = await binding.invoke<unknown, { drafts: Array<{ field: string }> }>('diy2.drafts.list', {
                input: { owner: created.id },
            });
            expect(drafts.drafts).toEqual([
                { field: 'composer', value: { text: '半句话' }, updatedAt: expect.any(Number) },
            ]);

            const removed = await binding.invoke<unknown, { deleted: string[] }>('diy2.rooms.remove', {
                input: { id: created.id },
            });
            expect(removed.deleted).toEqual([created.id]);
        } finally {
            transport.close();
        }
    });

    it("空模型 key 进不了库：schema 层就拒（`??` 挡不住 `''`）", async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const before = await binding.invoke<unknown, Array<{ id: string }>>('diy2.rooms.list', { input: {} });
            // 界面在模型目录为空时 `defaultModelKey` 就是 ''：以前原样发上来，落成一个"标识不合法"的实体
            await expect(
                binding.invoke('diy2.rooms.create', {
                    input: { type: 'project', name: '空模型', modelKey: '' },
                }),
            ).rejects.toThrow();
            const after = await binding.invoke<unknown, Array<{ id: string }>>('diy2.rooms.list', { input: {} });
            expect(after.length).toBe(before.length);
        } finally {
            transport.close();
        }
    });

    it('不存在的房间：流以错误结束，不是静默空流', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const handle = await binding.serverStream('room', { input: { room: 'nope' } });
            await expect(async () => {
                for await (const _ of handle) {
                    /* 不应该有值 */
                }
            }).rejects.toThrow(/房间不存在/);
        } finally {
            transport.close();
        }
    });

    it('links：RPC 增删，两端都带显示名', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const created = await binding.invoke<unknown, { id: string }>('diy2.rooms.create', {
                input: { type: 'task', name: 'B', data: { projectId: 'proj:diy' } },
            });
            await binding.invoke('diy2.links.add', {
                input: { id: 'task:t-001', to: created.id, kind: 'related' },
            });
            const mine = await binding.invoke<unknown, { out: Array<Record<string, unknown>> }>('diy2.links.list', {
                input: { id: 'task:t-001' },
            });
            expect(mine.out[0]).toMatchObject({ id: created.id, kind: 'related', label: '#2 B', type: 'task' });

            const removed = await binding.invoke<unknown, { removed: boolean }>('diy2.links.remove', {
                input: { id: 'task:t-001', to: created.id, kind: 'related' },
            });
            expect(removed.removed).toBe(true);
        } finally {
            transport.close();
        }
    });

    it('units.list：只读 board 的推导在服务端（空图也是同一形状）', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            // 空树不能是 undefined / 404：界面直接画 `rows`，拿不到就会白屏
            const empty = await binding.invoke<unknown, UnitBoard>('diy2.units.list', {
                input: { id: 'task:t-001' },
            });
            expect(empty.rows).toEqual([]);
            expect(empty.ready).toEqual([]);

            // 种两条条目（写入口只有 agent 的工具，这里直接落库绕过模型）
            const seed = openStore(join(home, 'diy2.db'));
            let first = '';
            let second = '';
            try {
                first = seed.saveUnit({ taskId: 'task:t-001', requirement: '一条需求', body: '', status: 'open' }).id;
                second = seed.saveUnit({ taskId: 'task:t-001', requirement: '另一条', body: '', status: 'closed' }).id;
            } finally {
                seed.db.close();
            }

            // 服务端算的是 unitBoard（与 agent 工具 / 上下文注入同一份纯函数）：
            // 这里只验「存进库 → RPC 回来」的这条链真的通，且 ready / done 划分对
            const board = await binding.invoke<unknown, UnitBoard>('diy2.units.list', {
                input: { id: 'task:t-001' },
            });
            // 2026-12-09 一级账本：一行一条，没有 depth / group，也没有「母项不进 ready」
            expect(board.rows.map((row) => row.id)).toEqual([first, second]);
            expect(board.closed).toEqual([second]);
            expect(board.ready).toEqual([first]);
            expect(board.focus).toBeNull();

            // 人点「开始做」：与 agent 的 unit_focus 写同一列（`tasks.focus_unit`），谁后写谁最新
            const focused = await binding.invoke<unknown, { focus: string | null }>('diy2.units.focus', {
                input: { id: 'task:t-001', unit: first },
            });
            expect(focused.focus).toBe(first);
            const afterFocus = await binding.invoke<unknown, UnitBoard>('diy2.units.list', {
                input: { id: 'task:t-001' },
            });
            expect(afterFocus.focus).toBe(first);
            // 聚焦的那条从 ready 里让开（这一轮就做它，不用再挑）
            expect(afterFocus.ready).toEqual([]);

            // null = 取消聚焦
            const cleared = await binding.invoke<unknown, { focus: string | null }>('diy2.units.focus', {
                input: { id: 'task:t-001', unit: null },
            });
            expect(cleared.focus).toBeNull();

            // 人自己关闭（关闭权在人）：不查验收，关掉未完成的就是取消
            const closedByHuman = await binding.invoke<unknown, { status: string }>('diy2.units.close', {
                input: { id: 'task:t-001', unit: first },
            });
            expect(closedByHuman.status).toBe('closed');
            const afterClose = await binding.invoke<unknown, UnitBoard>('diy2.units.list', {
                input: { id: 'task:t-001' },
            });
            expect(afterClose.closed).toContain(first);

            // 批量验收：一次勾满并关掉（降人的门槛；关闭权仍在人 —— 这一下是人点的）
            const seed2 = openStore(join(home, 'diy2.db'));
            try {
                const unit = seed2.unitOf('task:t-001', first)!;
                seed2.saveUnit({
                    taskId: 'task:t-001',
                    id: first,
                    requirement: unit.requirement,
                    plan: unit.plan,
                    checks: [
                        { id: 'c1', text: '一', botDone: true, humanDone: false, note: '' },
                        { id: 'c2', text: '二', botDone: true, humanDone: false, note: '' },
                    ],
                    status: 'open',
                    owner: '',
                });
            } finally {
                seed2.db.close();
            }
            const accepted = await binding.invoke<unknown, { accepted: number; status: string }>('diy2.units.accept', {
                input: { id: 'task:t-001', unit: first },
            });
            expect(accepted).toMatchObject({ accepted: 2, status: 'closed' });

            // 也能重开
            await binding.invoke('diy2.units.close', { input: { id: 'task:t-001', unit: first, closed: false } });
            const afterReopen = await binding.invoke<unknown, UnitBoard>('diy2.units.list', {
                input: { id: 'task:t-001' },
            });
            expect(afterReopen.ready).toContain(first);
        } finally {
            transport.close();
        }
    });

    it('客户端 StreamHub：subscribe 能收到 ready 与房间事件，close 后停', async () => {
        const hub = new StreamHub({ rpcUrl, timeoutMs: 2_000 });
        const events: Array<{ kind?: string }> = [];
        const off = hub.subscribe('room:task:t-001', (event) => events.push(event as { kind?: string }));
        try {
            await waitFor(() => events.some((event) => event.kind === 'ready'));
            // 用另一条连接删房间（广播 done）
            const admin = new ChannelClientBinding(new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 })));
            await admin.invoke('diy2.rooms.remove', { input: { id: 'task:t-001' } });
            await waitFor(() => events.some((event) => event.kind === 'done'));
        } finally {
            off();
            hub.close();
        }
    });
});

/** 等一个条件成立（最多 2s）；失败时给出当前观察值，便于排查 */
async function waitFor(assertion: () => boolean, at = Date.now()): Promise<void> {
    if (assertion()) return;
    if (Date.now() - at > 2_000) throw new Error('waitFor 超时');
    await new Promise((resolve) => setTimeout(resolve, 10));
    return waitFor(assertion, at);
}

/** 一张 6×4 的 PNG 头（够嗅探 + 读尺寸） */
function pngBytes(width = 6, height = 4): Buffer {
    const be32 = (value: number): number[] => [
        (value >>> 24) & 0xff,
        (value >>> 16) & 0xff,
        (value >>> 8) & 0xff,
        value & 0xff,
    ];
    return Buffer.from([
        0x89,
        0x50,
        0x4e,
        0x47,
        0x0d,
        0x0a,
        0x1a,
        0x0a,
        0,
        0,
        0,
        0x0d,
        0x49,
        0x48,
        0x44,
        0x52,
        ...be32(width),
        ...be32(height),
        8,
        6,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
    ]);
}

describe('附件：字节进 / 字节出', () => {
    it('put 落进 <home>/blobs，get 取回同样字节（mime 以内容为准，不信名字）', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const bytes = pngBytes(1440, 900);
            const ref = await binding.invoke<
                unknown,
                {
                    type: string;
                    relPath: string;
                    mime: string;
                    bytes: number;
                    image?: { width: number; height: number };
                }
            >('diy2.attachment.put', {
                // 名字故意说谎：内容才是真的
                input: { base64: bytes.toString('base64'), name: 'liar.jpg', source: 'paste' },
            });

            expect(ref.type).toBe('stored');
            expect(ref.mime).toBe('image/png');
            expect(ref.image).toEqual({ width: 1440, height: 900 });
            expect(ref.bytes).toBe(bytes.byteLength);
            // 磁盘形状：<日期>/<HHMMSS>-<batch>/NN-<名>.<mime 定的扩展名>
            expect(ref.relPath).toMatch(/^\d{4}-\d{2}-\d{2}\/\d{6}-[0-9a-f]{8}\/01-liar\.png$/);
            expect(readFileSync(join(home, 'blobs', ref.relPath)).equals(bytes)).toBe(true);

            const got = await binding.invoke<unknown, { base64: string; mime: string }>('diy2.attachment.get', {
                input: { ref },
            });
            expect(got.mime).toBe('image/png');
            expect(Buffer.from(got.base64, 'base64').equals(bytes)).toBe(true);
        } finally {
            transport.close();
        }
    });

    it('坏 ref 在边界上就被拒（relPath 逃逸 / 空内容）', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const base = {
                type: 'stored',
                id: 'x',
                kind: 'image',
                mime: 'image/png',
                bytes: 1,
                displayName: 'a.png',
                source: 'paste',
                createdAt: 1,
            };
            await expect(
                binding.invoke('diy2.attachment.get', { input: { ref: { ...base, relPath: '../../etc/passwd' } } }),
            ).rejects.toThrow(/相对路径|逃逸|unsafe/);

            await expect(
                binding.invoke('diy2.attachment.put', { input: { base64: '', source: 'paste' } }),
            ).rejects.toThrow();
        } finally {
            transport.close();
        }
    });
});
