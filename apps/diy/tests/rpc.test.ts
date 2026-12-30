// tests/rpc.test.ts —— `/rpc`（WS）上的房间事件流 + 订阅观测。
//
// 只验接线：一条连接 → 订阅房间 → 首帧 ready → 房间事件（cancel 广播 done）能推回来，
// 以及 `streams` 能看见「谁在订什么」。LLM 不参与（发消息会真跑模型）。

import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ChannelClientBinding } from '@diy-agent/rpc';
import { WsTransport, connectWs } from '@diy-agent/rpc/ws/browser';
import { StreamHub } from '@diy-agent/chat-transport-rpc';
import { openStore } from '@diy-agent/entity-runtime';
import type { WorkItemBoard } from '@diy-agent/work';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createDiyApp, type DiyApp } from '../server/app';
import { resolveConfig, type DiyConfig } from '@diy-agent/diy-runtime';
import { seedSampleChats } from '@diy-agent/diy-maintenance';

const moduleDir = join(import.meta.dirname, '..');
let home = '';
let app: DiyApp;
/** 运行配置：留着引用 —— 「改设置热生效」靠的就是已建好的 TurnEngine 拿着这同一个对象 */
let config: DiyConfig;
let server: Server;
let rpcUrl = '';
/** 上一次的模型环境变量（测试把模型配置指向临时数据根，afterEach 恢复） */
let prevModelEnv: { home: string | undefined; config: string | undefined } | undefined;

beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'diy-rpc-'));
    // 示例房间是 fixture：启动路径不再种（2026-11-29），测试自己种 —— 与 `./sha.sh seed` 同一份实现。
    // 种完就关掉这条连接，交给 createDiyApp 自己开（两个 DatabaseSync 同时写会撞 BUSY）。
    const fixture = openStore(join(home, 'diy.db'));
    seedSampleChats(fixture);
    fixture.db.close();
    config = await resolveConfig({ moduleDir, mode: 'development', overrides: { home } });
    // 隔离：委派指令是唤醒式投递（会真叫醒子 bot 起一轮）—— 测试把模型环境指到本次临时数据根
    // （里面没有 model.yaml → 轮次立刻报「没有指定模型」，**不出网、不用生产模型配置**）。
    prevModelEnv = { home: process.env['DIY_HOME'], config: process.env['DIY_MODEL_CONFIG'] };
    process.env['DIY_HOME'] = home;
    process.env['DIY_MODEL_CONFIG'] = config.modelConfigPath;
    app = await createDiyApp({ config, webDir: null });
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
    if (prevModelEnv !== undefined) {
        if (prevModelEnv.home === undefined) delete process.env['DIY_HOME'];
        else process.env['DIY_HOME'] = prevModelEnv.home;
        if (prevModelEnv.config === undefined) delete process.env['DIY_MODEL_CONFIG'];
        else process.env['DIY_MODEL_CONFIG'] = prevModelEnv.config;
        prevModelEnv = undefined;
    }
    rmSync(home, { recursive: true, force: true });
});

describe('/rpc 房间事件流', () => {
    it('订阅 → ready → 房间事件；streams 能看见订阅关系', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        const controller = new AbortController();
        try {
            // 批 11 / u43：Work 没有自己的房 —— 订阅 dir bot 房（proj:diy）
            const handle = await binding.serverStream(
                'chat',
                { input: { chat: 'proj:diy' } },
                { signal: controller.signal },
            );
            const iterator = handle[Symbol.asyncIterator]();

            // 首帧 ready：客户端据此知道「从现在起事件连续」，补拉一次快照
            // （并声明服务端后续 keepalive 间隔：客户端据此决定静默看门狗）
            expect((await iterator.next()).value).toEqual({ kind: 'ready', keepaliveMs: 10_000 });

            // 观测：这条连接正在订 task:t-001
            const streams = await binding.invoke<unknown, Array<{ conn: string; chats: string[]; since: number }>>(
                'streams',
                { input: {} },
            );
            expect(streams).toEqual([
                { conn: expect.stringMatching(/^ws-\d+$/), chats: ['proj:diy'], since: expect.any(Number) },
            ]);

            // 房间事件：删房间会广播 { kind: 'done' }（不跑模型）
            await binding.invoke('diy.projects.remove', { input: { id: 'proj:diy' } });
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

    it('命令面：chats 列表 / 建任务 / 草稿读写都走 RPC', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const chats = await binding.invoke<unknown, Array<{ id: string; type: string }>>('diy.chat.list', {
                input: {},
            });
            // 批 11 / u43：Work 不在 chat.list 里了 —— 房间只有 dir bot 房（proj:diy）；Work 从 works.list 取
            expect(chats.some((chat) => chat.id === 'proj:diy' && chat.type === 'project')).toBe(true);
            expect(chats.some((chat) => chat.type === 'task')).toBe(false);
            const taskList = await binding.invoke<
                unknown,
                { works: Array<{ id: string; title?: string; status?: string; projectId?: string; dir?: string }> }
            >('diy.works.list', { input: {} });
            const seeded = taskList.works.find((work) => work.id === 'task:t-001');
            expect(seeded).toBeTruthy();
            /*
             * 域字段平铺（2026-12-11，u248）：名字 / 状态 / 归属 / 目录不再只能从 `chat.data` 里挖。
             * 这一步先「加」不改 —— UI 改读之后 `data` 会整块删掉。
             */
            expect(seeded?.title).toBe('任务树与多会话');
            expect(seeded?.status).toBe('open');
            expect(seeded?.projectId).toBe('proj:diy');
            expect(seeded?.dir).toBe('~/git/diy/diy');

            /*
             * 域字段摊平（2026-12-11，u248）：`chat.list` 与 `works.create` 的回包**同一个形状**，
             * 读的一律是 `chat.number` / `chat.taskDir`，不再有 `chat.data` 这一层。
             */
            const created = await binding.invoke<unknown, { id: string; number?: number; taskDir?: string }>(
                'diy.works.create',
                { input: { projectId: 'proj:diy', title: 'RPC 任务' } },
            );
            expect(created.id).toMatch(/^[0-9a-f-]{36}$/);
            expect(created.number).toBeGreaterThan(0);
            expect(created.taskDir).toMatch(/tasks\/\d{4}-\d{2}-\d{2}\//);

            // 侧栏的 #号 来自 `chat.list`（内存 spec），不是 create 的回包：
            // 只验 create 会漏掉「本次运行内建的任务没有 number」这个 bug（用户报过）。
            // `taskDir` 同一根因（库侧派生、create 时手写的 spec 里没有），一并钉住。
            const listed = await binding.invoke<
                unknown,
                { works: Array<{ id: string; number?: number; taskDir?: string }> }
            >('diy.works.list', { input: {} });
            const mine = listed.works.find((work) => work.id === created.id);
            expect(mine?.number).toBe(created.number);
            expect(mine?.taskDir).toBe(created.taskDir);

            await binding.invoke('diy.drafts.put', {
                input: { owner: created.id, field: 'composer', value: { text: '半句话' } },
            });
            const drafts = await binding.invoke<unknown, { drafts: Array<{ field: string }> }>('diy.drafts.list', {
                input: { owner: created.id },
            });
            expect(drafts.drafts).toEqual([
                { field: 'composer', value: { text: '半句话' }, updatedAt: expect.any(Number) },
            ]);

            const removed = await binding.invoke<unknown, { deleted: string[] }>('diy.works.remove', {
                input: { id: created.id },
            });
            expect(removed.deleted).toEqual([created.id]);
        } finally {
            transport.close();
        }
    });

    /*
     * 「空模型 key 进不了库」那条用例作废（2026-12-11，u248）：建任务 / 建项目现在**不收**
     * `modelKey` —— 模型只有一条路（`bots.setModel`，一房一 bot 之后 bot id 就是房间 id）。
     * 老 `chats.create` 收了它也从来没落库，那条用例测的其实是「schema 里有个字段」。
     */

    it('不存在的房间：流以错误结束，不是静默空流', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const handle = await binding.serverStream('chat', { input: { chat: 'nope' } });
            await expect(async () => {
                for await (const _ of handle) {
                    /* 不应该有值 */
                }
            }).rejects.toThrow(/会话不存在/);
        } finally {
            transport.close();
        }
    });

    it('workItems.list：只读 board 的推导在服务端（空图也是同一形状）', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            // 空树不能是 undefined / 404：界面直接画 `rows`，拿不到就会白屏
            const empty = await binding.invoke<unknown, WorkItemBoard>('diy.workItems.list', {
                input: { id: 'task:t-001' },
            });
            expect(empty.rows).toEqual([]);
            expect(empty.ready).toEqual([]);

            // 种两条条目（写入口只有 agent 的工具，这里直接落库绕过模型）
            const seed = openStore(join(home, 'diy.db'));
            let first = '';
            let second = '';
            try {
                first = seed.saveWorkItem({ workId: 'task:t-001', workitem: '一条WorkItem', status: 'open' }).id;
                second = seed.saveWorkItem({ workId: 'task:t-001', workitem: '另一条', status: 'closed' }).id;
            } finally {
                seed.db.close();
            }

            // 服务端算的是 workItemBoard（与 agent 工具 / 上下文注入同一份纯函数）：
            // 这里只验「存进库 → RPC 回来」的这条链真的通，且 ready / done 划分对
            const board = await binding.invoke<unknown, WorkItemBoard>('diy.workItems.list', {
                input: { id: 'task:t-001' },
            });
            // 2026-12-09 一级账本：一行一条，没有 depth / group，也没有「母项不进 ready」
            expect(board.rows.map((row) => row.id)).toEqual([first, second]);
            expect(board.closed).toEqual([second]);
            expect(board.ready).toEqual([first]);

            // 人自己关闭（关闭权在人）：不查验收，关掉未完成的就是取消
            const closedByHuman = await binding.invoke<unknown, { status: string }>('diy.workItems.close', {
                input: { id: 'task:t-001', workItemId: first },
            });
            expect(closedByHuman.status).toBe('closed');
            const afterClose = await binding.invoke<unknown, WorkItemBoard>('diy.workItems.list', {
                input: { id: 'task:t-001' },
            });
            expect(afterClose.closed).toContain(first);

            // 完成（2026-12-10）：人点一次就收口；todo 不再需要人逐条勾
            const seed2 = openStore(join(home, 'diy.db'));
            try {
                const workitem = seed2.workItemOf('task:t-001', first)!;
                void workitem;
            } finally {
                seed2.db.close();
            }
            // Work 级验收（2026-12-28 u74）：done WorkItem 全 closed + Work 归档
            const accepted = await binding.invoke<unknown, { ok: boolean; status: string }>('diy.works.accept', {
                input: { id: 'task:t-001', actor: { kind: 'human' } },
            });
            expect(accepted).toMatchObject({ ok: true, status: 'closed' });

            // 也能重开（去聚焦后无指针要清，重开即可）
            await binding.invoke('diy.works.update', { input: { id: 'task:t-001', status: 'open' } });
            await binding.invoke('diy.workItems.close', {
                input: { id: 'task:t-001', workItemId: first, closed: false },
            });
            const afterReopen = await binding.invoke<unknown, WorkItemBoard>('diy.workItems.list', {
                input: { id: 'task:t-001' },
            });
            expect(afterReopen.ready).toContain(first);

            // 人删掉一条WorkItem（真删：从账本里消失）
            const removed = await binding.invoke<unknown, { ok: boolean }>('diy.workItems.remove', {
                input: { id: 'task:t-001', workItemId: second },
            });
            expect(removed.ok).toBe(true);
            const afterRemove = await binding.invoke<unknown, WorkItemBoard>('diy.workItems.list', {
                input: { id: 'task:t-001' },
            });
            expect(afterRemove.rows.map((row) => row.id)).not.toContain(second);

            /*
             * 2026-12-27（u15）：人点的操作 → 落一条**房间可见的操作事件**（系统卡片 + 模型侧 `notify` 段），
             * 同时记一条上下文变化来源（causes）。这里只看事件那半（signal 在 entity-runtime 单测里验）。
             */
            const seen = openStore(join(home, 'diy.db'));
            try {
                const notices = seen
                    .itemsOf('proj:diy', 0)
                    .map((item) => item.notify)
                    .filter((notify): notify is NonNullable<typeof notify> => notify !== undefined);
                expect(
                    notices.some(
                        (n) =>
                            (n.text ?? '').includes('取消（关闭）WorkItem') && (n.text ?? '').includes('一条WorkItem'),
                    ),
                ).toBe(true);
                expect(
                    notices.some(
                        (n) => (n.text ?? '').includes('验收通过 Work') && (n.text ?? '').includes('任务树与多会话'),
                    ),
                ).toBe(true);
                expect(
                    notices.some(
                        (n) => (n.text ?? '').includes('重开了WorkItem') && (n.text ?? '').includes('一条WorkItem'),
                    ),
                ).toBe(true);
                expect(
                    notices.some((n) => (n.text ?? '').includes('删掉了WorkItem') && (n.text ?? '').includes('另一条')),
                ).toBe(true);
                expect(notices.every((n) => typeof n.kind === 'string' && n.kind !== '')).toBe(true);
            } finally {
                seen.db.close();
            }
        } finally {
            transport.close();
        }
    });

    it('Work 级验收/打回：有 open 不能验收；打回把 done 回 open + journal；全 done 验收 → 全 closed + Work 归档', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const seed = openStore(join(home, 'diy.db'));
            const id = { a1: '', a2: '' };
            try {
                id.a1 = seed.saveWorkItem({ workId: 'task:t-001', workitem: '要做·甲', status: 'done' }).id;
                id.a2 = seed.saveWorkItem({ workId: 'task:t-001', workitem: '要做·乙', status: 'open' }).id;
            } finally {
                seed.db.close();
            }

            // 还有 open 条目 → 不能验收 Work
            await expect(
                binding.invoke('diy.works.accept', {
                    input: { id: 'task:t-001', actor: { kind: 'human' } },
                }),
            ).rejects.toThrow(/open/);

            // Work 级打回：done 条目回 open（原因写 journal）
            const rejected = await binding.invoke<unknown, { ok: boolean; status: string }>('diy.works.reject', {
                input: { id: 'task:t-001', reason: '口径不对', actor: { kind: 'human' } },
            });
            expect(rejected.status).toBe('open');
            const afterReject = await binding.invoke<unknown, WorkItemBoard>('diy.workItems.list', {
                input: { id: 'task:t-001' },
            });
            expect(afterReject.rows.find((row) => row.id === id.a1)?.status).toBe('open');

            // 再标 done（工具那条路，这里直接改库模拟）→ 人验收 Work → 全 closed + Work 归档
            const seed2 = openStore(join(home, 'diy.db'));
            try {
                seed2.saveWorkItem({ workId: 'task:t-001', id: id.a1, workitem: '要做·甲', status: 'done' });
                seed2.saveWorkItem({ workId: 'task:t-001', id: id.a2, workitem: '要做·乙', status: 'done' });
            } finally {
                seed2.db.close();
            }
            const accepted = await binding.invoke<unknown, { ok: boolean; status: string }>('diy.works.accept', {
                input: { id: 'task:t-001', actor: { kind: 'human' } },
            });
            expect(accepted.status).toBe('closed');

            const board = await binding.invoke<unknown, WorkItemBoard>('diy.workItems.list', {
                input: { id: 'task:t-001' },
            });
            const byId = new Map(board.rows.map((row) => [row.id, row]));
            expect(byId.get(id.a1)!.status).toBe('closed');
            expect(byId.get(id.a2)!.status).toBe('closed');
            expect('batch' in board).toBe(false);
        } finally {
            transport.close();
        }
    });

    it('workItems.boards：批量版 list，与逐条同形（#263 项目页不再逐 Work 发 135 条 RPC）', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const seed = openStore(join(home, 'diy.db'));
            try {
                seed.saveWorkItem({ workId: 'task:t-001', workitem: '批量甲', status: 'open' });
                seed.saveWorkItem({ workId: 'task:t-001', workitem: '批量乙', status: 'done' });
                seed.saveWorkItem({ workId: 'proj:diy', workitem: '另一个任务的一条', status: 'open' });
            } finally {
                seed.db.close();
            }
            const single = await binding.invoke<unknown, WorkItemBoard>('diy.workItems.list', {
                input: { id: 'task:t-001' },
            });
            const batched = await binding.invoke<unknown, { boards: Record<string, WorkItemBoard> }>(
                'diy.workItems.boards',
                { input: { ids: ['task:t-001', 'proj:diy'] } },
            );
            expect(batched.boards['task:t-001']).toEqual(single);
            expect(batched.boards['proj:diy']?.rows.map((row) => row.workitem)).toEqual(['另一个任务的一条']);
        } finally {
            transport.close();
        }
    });

    it('优先级：workItems.setPriority 挂在 WorkItem 上；Work 优先级 = WorkItems 最大优先级投影（boards / works.list）', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const seed = openStore(join(home, 'diy.db'));
            let a = '';
            let b = '';
            try {
                a = seed.saveWorkItem({ workId: 'task:t-001', workitem: '优先级甲', status: 'open' }).id;
                b = seed.saveWorkItem({ workId: 'task:t-001', workitem: '优先级乙', status: 'open' }).id;
            } finally {
                seed.db.close();
            }
            // 都没设 → board / works 行都没有 priority 键
            const before = await binding.invoke<unknown, WorkItemBoard>('diy.workItems.list', {
                input: { id: 'task:t-001' },
            });
            expect(before).not.toHaveProperty('priority');

            // 人设 P2 → 单条带出；Work 级投影 = P2
            const set = await binding.invoke<unknown, { ok: boolean; priority: string | null }>(
                'diy.workItems.setPriority',
                { input: { id: 'task:t-001', workItemId: a, priority: 'P2' } },
            );
            expect(set).toMatchObject({ ok: true, priority: 'P2' });
            const afterOne = await binding.invoke<unknown, WorkItemBoard>('diy.workItems.list', {
                input: { id: 'task:t-001' },
            });
            expect(afterOne.priority).toBe('P2');
            expect(afterOne.rows.find((row) => row.id === a)?.priority).toBe('P2');
            expect(afterOne.rows.find((row) => row.id === b)).not.toHaveProperty('priority');

            // 另一条 P0（更高）→ Work 级投影取最大（P0）
            await binding.invoke('diy.workItems.setPriority', {
                input: { id: 'task:t-001', workItemId: b, priority: 'P0' },
            });
            const afterTwo = await binding.invoke<unknown, WorkItemBoard>('diy.workItems.list', {
                input: { id: 'task:t-001' },
            });
            expect(afterTwo.priority).toBe('P0');

            // works.list 行上也带同一份投影
            const listed = await binding.invoke<unknown, { works: Array<Record<string, unknown>> }>('diy.works.list', {
                input: {},
            });
            expect(listed.works.find((work) => work['id'] === 'task:t-001')?.['priority']).toBe('P0');

            // 清成 null：这条不再带；Work 投影回到 P2
            const cleared = await binding.invoke<unknown, { ok: boolean; priority: string | null }>(
                'diy.workItems.setPriority',
                { input: { id: 'task:t-001', workItemId: b, priority: null } },
            );
            expect(cleared.priority).toBeNull();
            const afterClear = await binding.invoke<unknown, WorkItemBoard>('diy.workItems.list', {
                input: { id: 'task:t-001' },
            });
            expect(afterClear.priority).toBe('P2');

            // 非法枚举 → 拒
            await expect(
                binding.invoke('diy.workItems.setPriority', {
                    input: { id: 'task:t-001', workItemId: a, priority: 'P9' },
                }),
            ).rejects.toThrow();
        } finally {
            transport.close();
        }
    });

    it('在办委派判据：lease active 挡验收；pending 但租约已终态（released）不挡验收', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const seed = openStore(join(home, 'diy.db'));
            try {
                seed.saveWorkItem({ workId: 'task:t-001', workitem: '待验收条目', status: 'done' });
            } finally {
                seed.db.close();
            }
            const delegated = await binding.invoke<
                unknown,
                {
                    delegation: {
                        id: string;
                        leaseId: string;
                        childWorkId: string | null;
                        reviewState: string;
                    };
                    work: { id: string };
                }
            >('diy.delegation.delegate', {
                input: {
                    parentWorkId: 'task:t-001',
                    requestId: 'accept-gate-1',
                    title: '验收闸门的在办委派',
                    prompt: '做这件事',
                    autoStart: false,
                },
            });
            // active 租约（还没请审）→ 挡验收
            await expect(
                binding.invoke('diy.works.accept', {
                    input: { id: 'task:t-001', actor: { kind: 'human' } },
                }),
            ).rejects.toThrow(/在办委派/);

            // 请审后 lease 仍 active、reviewState=pending → 仍挡
            const childWorkId = delegated.delegation.childWorkId;
            expect(childWorkId).toBeTruthy();
            await binding.invoke('diy.delegation.report', {
                input: { childWorkId, kind: 'review-request', artifactVersion: 1 },
            });
            const listActive = await binding.invoke<
                unknown,
                { delegations: Array<{ reviewState: string; leaseStatus: string | null }> }
            >('diy.delegation.list', { input: { parentWorkId: 'task:t-001' } });
            expect(listActive.delegations[0]).toMatchObject({ reviewState: 'pending', leaseStatus: 'active' });
            await expect(
                binding.invoke('diy.works.accept', {
                    input: { id: 'task:t-001', actor: { kind: 'human' } },
                }),
            ).rejects.toThrow(/在办委派/);

            // 租约 released（终态）但 reviewState 仍 pending → 不算在办，不挡验收
            await binding.invoke('diy.workerLeases.release', {
                input: { leaseId: delegated.delegation.leaseId },
            });
            const inspect = openStore(join(home, 'diy.db'));
            try {
                expect(inspect.listDelegations({ parentWorkId: 'task:t-001' })[0]).toMatchObject({
                    reviewState: 'pending',
                    leaseStatus: 'released',
                });
            } finally {
                inspect.db.close();
            }
            const accepted = await binding.invoke<unknown, { ok: boolean; status: string }>('diy.works.accept', {
                input: { id: 'task:t-001', actor: { kind: 'human' } },
            });
            expect(accepted).toMatchObject({ ok: true, status: 'closed' });
        } finally {
            transport.close();
        }
    });

    it('打回：done → open，原因写进 journal（append-only）', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const seed = openStore(join(home, 'diy.db'));
            try {
                seed.saveWorkItem({ workId: 'task:t-001', workitem: '待打回条目', status: 'done' });
            } finally {
                seed.db.close();
            }
            const rejected = await binding.invoke<unknown, { ok: boolean; status: string }>('diy.works.reject', {
                input: { id: 'task:t-001', reason: '文件名不对', actor: { kind: 'human' } },
            });
            expect(rejected.status).toBe('open');
            const journal = await binding.invoke<unknown, { entries: Array<{ kind: string; text: string }> }>(
                'diy.journal.list',
                { input: { id: 'task:t-001' } },
            );
            expect(
                journal.entries.some((entry) => entry.kind === 'decision' && entry.text.includes('文件名不对')),
            ).toBe(true);
        } finally {
            transport.close();
        }
    });

    it('账本变化走房间事件：写 WorkItem 后广播 ledger.changed（2026-12-20，u39）', async () => {
        const hub = new StreamHub({ rpcUrl, timeoutMs: 2_000 });
        const events: Array<{ kind?: string }> = [];
        const off = hub.subscribe('chat:task:t-001', (event) => events.push(event as { kind?: string }));
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            await waitFor(() => events.some((event) => event.kind === 'ready'));
            const seed = openStore(join(home, 'diy.db'));
            let wid = '';
            try {
                wid = seed.saveWorkItem({ workId: 'task:t-001', workitem: '事件测试条目', status: 'open' }).id;
            } finally {
                seed.db.close();
            }
            await binding.invoke('diy.workItems.setWorkItem', {
                input: { id: 'task:t-001', workItemId: wid, workitem: '事件测试条目改' },
            });
            await waitFor(() => events.some((event) => event.kind === 'ledger.changed'));
            expect(events.some((event) => event.kind === 'ledger.changed')).toBe(true);
        } finally {
            off();
            transport.close();
            hub.close();
        }
    });

    it('Work 新建 / 验收 → 所属项目房广播 ledger.changed（项目左栏不刷新就变）+ ready 声明 keepaliveMs', async () => {
        const hub = new StreamHub({ rpcUrl, timeoutMs: 2_000 });
        const events: Array<{ kind?: string; keepaliveMs?: number }> = [];
        const off = hub.subscribe('chat:proj:diy', (event) => events.push(event as { kind?: string }));
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            await waitFor(() => events.some((event) => event.kind === 'ready'));
            // ready 帧带上服务端保活间隔声明（新客户端据此启用静默看门狗；老服务端没这个字段）
            expect(events[0]).toMatchObject({ kind: 'ready', keepaliveMs: 10_000 });

            // 新建 Work 也广播：项目页 / 导航蜂窝立即看到新 Work
            const created = await binding.invoke<unknown, { id: string }>('diy.works.create', {
                input: { projectId: 'proj:diy', title: '验收广播测试' },
            });
            await waitFor(() => events.some((event) => event.kind === 'ledger.changed'));

            // 种一条 done 的 WorkItem（直接落库绕过模型）→ 可验收
            const seed = openStore(join(home, 'diy.db'));
            try {
                seed.saveWorkItem({ workId: created.id, workitem: '验收广播测试条目', status: 'done' });
            } finally {
                seed.db.close();
            }
            const before = events.filter((event) => event.kind === 'ledger.changed').length;
            const accepted = await binding.invoke<unknown, { ok: boolean; status: string }>('diy.works.accept', {
                input: { id: created.id, actor: { kind: 'human' } },
            });
            expect(accepted).toMatchObject({ ok: true, status: 'closed' });
            // 验收 → 项目房立刻再广播一次 ledger.changed（左栏收到就重拉 works，不必等 30s 轮询）
            await waitFor(() => events.filter((event) => event.kind === 'ledger.changed').length > before);

            const listed = await binding.invoke<unknown, { works: Array<{ id: string; status: string }> }>(
                'diy.works.list',
                { input: { projectId: 'proj:diy' } },
            );
            expect(listed.works.find((work) => work.id === created.id)?.status).toBe('closed');
        } finally {
            off();
            transport.close();
            hub.close();
        }
    });

    it('客户端 StreamHub：subscribe 能收到 ready 与房间事件，close 后停', async () => {
        const hub = new StreamHub({ rpcUrl, timeoutMs: 2_000 });
        const events: Array<{ kind?: string }> = [];
        const off = hub.subscribe('chat:task:t-001', (event) => events.push(event as { kind?: string }));
        try {
            await waitFor(() => events.some((event) => event.kind === 'ready'));
            // 用另一条连接删房间（广播 done）
            const admin = new ChannelClientBinding(new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 })));
            await admin.invoke('diy.works.remove', { input: { id: 'task:t-001' } });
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

describe('委派走 worker 租约（tasks.spawn · PR-B 委派切流）', () => {
    it('spawn 带 parentWorkItemId → 建 worker bot + Session + 租约；不建子 task / 子批 / delegates 边；父删除连 worker 一起清', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const seed = openStore(join(home, 'diy.db'));
            let workitemId = '';
            try {
                workitemId = seed.saveWorkItem({
                    workId: 'task:t-001',
                    workitem: '子任务：核对账本',
                    status: 'open',
                }).id;
            } finally {
                seed.db.close();
            }
            const spawned = await binding.invoke<unknown, { work: { id: string; title?: string; type?: string } }>(
                'diy.works.spawn',
                {
                    input: {
                        parentId: 'task:t-001',
                        title: '子任务：核对账本',
                        workItems: ['列出账本条目'],
                        plan: '只读核对，不改数据',
                        parentWorkItemId: workitemId,
                    },
                },
            );
            const sessionId = spawned.work.id;
            // task 字段是 worker Session 的投影（id=sessionId · type=worker）；无子 task 行 / 无子批
            expect(spawned.work.type).toBe('worker');
            expect(spawned.work.title).toBe('任务树与多会话'); // u78：worker 会话标题 = 它领的 Work 标题
            expect(sessionId).not.toBe('task:t-001');

            let leaseId = '';
            let workerBotId = '';
            const inspect = openStore(join(home, 'diy.db'));
            try {
                expect(inspect.workOf(sessionId)).toBeUndefined();
                expect(inspect.listWorkItems(sessionId)).toEqual([]);
                // 不再有 work_links 表（159 删；旧 delegates 边已随 153 退役）
                // 委派行挂 sessionId + lease_id；租约 active、挂在该父 WorkItem 上
                const row = inspect
                    .listDelegations({ parentWorkId: 'task:t-001' })
                    .find((item) => item.childWorkId === sessionId);
                expect(row).toBeDefined();
                expect(row?.leaseId).toBeTruthy();
                leaseId = row?.leaseId ?? '';
                const lease = inspect.workerLeaseOf(leaseId);
                expect(lease).toMatchObject({ workId: 'task:t-001', sessionId, status: 'active' });
                expect('workitemId' in (lease ?? {})).toBe(false);
                workerBotId = lease?.workerBotId ?? '';
                // worker bot：type=worker · parent_bot_id = Work.owner_bot_id（批 11 / u43：dir bot）
                const parentBotId = inspect.listBots().find((bot) => bot.domainId === 'proj:diy')?.id;
                const botRow = inspect.db
                    .prepare('SELECT type, parent_bot_id, domain_id FROM agent_bots WHERE id = ?')
                    .get(workerBotId) as Record<string, unknown>;
                expect(botRow).toEqual({
                    type: 'worker',
                    parent_bot_id: parentBotId,
                    domain_id: sessionId,
                });
                // u78：租约是 Work 级 —— 不写某条 WorkItem 的 assignee；159 起那一列也删了
                expect(
                    inspect.db
                        .prepare("SELECT 1 AS x FROM pragma_table_info('work_items') WHERE name = 'assignee_bot_id'")
                        .get(),
                ).toBeUndefined();
            } finally {
                inspect.db.close();
            }

            // worker Session 不进侧栏（chat.list 没有它）
            const listChats = () =>
                binding.invoke<unknown, Array<Record<string, unknown>>>('diy.chat.list', { input: {} });
            expect((await listChats()).find((row) => row['id'] === sessionId)).toBeUndefined();

            // 父删除 → worker 租约 / worker bot 一起清（不留孤儿）
            await binding.invoke('diy.works.remove', { input: { id: 'task:t-001' } });
            const after = openStore(join(home, 'diy.db'));
            try {
                expect(after.workerLeaseOf(leaseId)).toBeUndefined();
                expect(after.db.prepare('SELECT 1 AS x FROM agent_bots WHERE id = ?').get(workerBotId)).toBeUndefined();
            } finally {
                after.db.close();
            }
        } finally {
            transport.close();
        }
    });
});

describe('委派不建子 task（worker 租约）', () => {
    it('PR-B：新委派不建子 task —— worker Session 不进 chat.list，tasks.update 找不到它（不是 task）', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const seed = openStore(join(home, 'diy.db'));
            let workitemId = '';
            try {
                workitemId = seed.saveWorkItem({
                    workId: 'task:t-001',
                    workitem: '委派（worker 租约）不建子 task',
                    status: 'open',
                }).id;
            } finally {
                seed.db.close();
            }
            const spawned = await binding.invoke<unknown, { work: { id: string } }>('diy.works.spawn', {
                input: {
                    parentId: 'task:t-001',
                    title: '进行中的委派（worker）',
                    workItems: ['做一件事'],
                    parentWorkItemId: workitemId,
                },
            });
            const sessionId = spawned.work.id;
            const chats = await binding.invoke<unknown, Array<Record<string, unknown>>>('diy.chat.list', { input: {} });
            expect(chats.find((row) => row['id'] === sessionId)).toBeUndefined();
            // tasks.update 碰到 worker 会话会拒（它不是 task：Chat 只承载 project / task）
            await expect(
                binding.invoke('diy.works.update', { input: { id: sessionId, status: 'closed' } }),
            ).rejects.toThrow(/Chat 只承载 project \/ work|worker 是实体类型/);
        } finally {
            transport.close();
        }
    });
});

describe('委派（delegation.delegate · 幂等键落库）', () => {
    it('同一 parentWorkId + requestId 再 delegate：不建第二个子，返回同一条委派记录', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            interface Delegated {
                created: boolean;
                delegation: {
                    id: string;
                    parentWorkId: string;
                    parentWorkItemId: string | null;
                    childWorkId: string | null;
                    requestId: string;
                    reviewState: string;
                    leaseId?: string | null;
                };
                leaseId?: string | null;
                work: { id: string; title?: string; type?: string };
            }
            // PR-B：新委派走 worker 租约 —— 必须先有父 WorkItem（saveWorkItem 发号 u1）
            const seed = openStore(join(home, 'diy.db'));
            let workitemId = '';
            let workitem2Id = '';
            try {
                workitemId = seed.saveWorkItem({
                    workId: 'task:t-001',
                    workitem: '幂等派活的 WorkItem',
                    status: 'open',
                }).id;
                workitem2Id = seed.saveWorkItem({
                    workId: 'task:t-001',
                    workitem: '第二个 WorkItem（换 requestId）',
                    status: 'open',
                }).id;
            } finally {
                seed.db.close();
            }
            const input = {
                parentWorkId: 'task:t-001',
                parentWorkItemId: workitemId,
                requestId: 'rpc-idem-1',
                title: '幂等派活子任务',
                plan: '轻量委派：不传 workItems 也不建子批',
                prompt: '做这件事',
                autoStart: false,
            };
            const first = await binding.invoke<unknown, Delegated>('diy.delegation.delegate', { input });
            expect(first.created).toBe(true);
            // task 是 worker Session 投影（u78：title = 它领的 Work 标题；id = sessionId · type=worker）
            expect(first.work.title).toBe('任务树与多会话');
            expect(first.work.type).toBe('worker');
            expect(first.delegation).toMatchObject({
                parentWorkId: 'task:t-001',
                parentWorkItemId: workitemId,
                requestId: 'rpc-idem-1',
                reviewState: 'not_requested',
            });
            expect(first.delegation.childWorkId).toBe(first.work.id);
            expect(first.delegation.leaseId).toBeTruthy();

            const second = await binding.invoke<unknown, Delegated>('diy.delegation.delegate', { input });
            expect(second.created).toBe(false);
            expect(second.work.id).toBe(first.work.id);
            expect(second.delegation.id).toBe(first.delegation.id);

            const list = await binding.invoke<
                unknown,
                { delegations: Array<{ id: string; childWorkId: string | null }> }
            >('diy.delegation.list', { input: { parentWorkId: 'task:t-001' } });
            expect(list.delegations).toHaveLength(1);
            expect(list.delegations[0]?.childWorkId).toBe(first.work.id);

            // 轻量委派：子账本没有派活批 / 子WorkItem；worker Session 不进 chat.list
            const board = await binding.invoke<unknown, WorkItemBoard>('diy.workItems.list', {
                input: { id: first.work.id },
            });
            expect(board.rows).toEqual([]);
            // worker Session 不进侧栏；租约 active 挂在该父 WorkItem 上（fencing token = 1）
            const chats = await binding.invoke<unknown, Array<Record<string, unknown>>>('diy.chat.list', {
                input: {},
            });
            expect(chats.find((row) => row['id'] === first.work.id)).toBeUndefined();
            const leases = await binding.invoke<
                unknown,
                {
                    leases: Array<{
                        id: string;
                        workId: string;
                        sessionId: string;
                        status: string;
                        fencingToken: number;
                    }>;
                }
            >('diy.workerLeases.list', { input: { workId: 'task:t-001' } });
            const lease = leases.leases.find((row) => row.id === first.delegation.leaseId);
            expect(lease).toMatchObject({
                workId: 'task:t-001',
                sessionId: first.work.id,
                status: 'active',
                fencingToken: 1,
            });

            // u78（租约改 Work 级）：同 Work 只一条 active 租约 → 换 requestId（换条父 WorkItem）再派会被拒
            await expect(
                binding.invoke('diy.delegation.delegate', {
                    input: { ...input, requestId: 'rpc-idem-2', parentWorkItemId: workitem2Id, title: '第二个子' },
                }),
            ).rejects.toThrow(/已有 active 租约/);
            // 旧租约释放后才可再派（fencing token 按 Work 递增 → 第二个租约 token = 2）
            await binding.invoke('diy.workerLeases.release', { input: { leaseId: first.delegation.leaseId ?? '' } });
            const third = await binding.invoke<unknown, Delegated>('diy.delegation.delegate', {
                input: { ...input, requestId: 'rpc-idem-2', parentWorkItemId: workitem2Id, title: '第二个子' },
            });
            expect(third.created).toBe(true);
            expect(third.work.id).not.toBe(first.work.id);
            const tokens = await binding.invoke<unknown, { leases: Array<{ id: string; fencingToken: number }> }>(
                'diy.workerLeases.list',
                { input: { workId: 'task:t-001' } },
            );
            expect(tokens.leases.find((row) => row.id === third.delegation.leaseId)?.fencingToken).toBe(2);
        } finally {
            transport.close();
        }
    });
});

describe('任务级工作流（tasks.update flowId）', () => {
    it('启用工作 → flow_current 置待评估；评估选阶段；关闭再启用同样置待评估；spawn 不继承父 flowId', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const currentOf = async (): Promise<string | null | undefined> => {
                const { works: list } = await binding.invoke<unknown, { works: Array<Record<string, unknown>> }>(
                    'diy.works.list',
                    { input: {} },
                );
                const row = list.find((item) => item['id'] === 'task:t-001');
                return row?.['flowCurrent'] as string | null | undefined;
            };
            // 启用工作：flow_current 置待评估（不算 flow 走完）
            const enabled = await binding.invoke<unknown, { flowCurrent?: string | null }>('diy.works.update', {
                input: { id: 'task:t-001', flowId: 'dev' },
            });
            expect(enabled.flowCurrent).toBe('__assess__');
            expect(await currentOf()).toBe('__assess__');

            // 评估选回「开发」阶段
            const assessed = await binding.invoke<
                unknown,
                { work: { flowCurrent?: string | null; flowView?: { current: string | null } } }
            >('diy.flows.assess', { input: { id: 'task:t-001', to: 'dev', actor: { kind: 'human' } } });
            expect(assessed.work.flowView?.current).toBe('dev');
            expect(await currentOf()).toBe('dev');

            // 推进到下一阶段（verify）
            const advanced = await binding.invoke<unknown, { work: { flowCurrent?: string | null } }>(
                'diy.flows.advance',
                { input: { id: 'task:t-001', actor: { kind: 'human' } } },
            );
            expect(advanced.work.flowCurrent).toBe('verify');

            // 关闭工作 → 再启用：又置待评估
            await binding.invoke('diy.works.update', { input: { id: 'task:t-001', flowId: null } });
            await binding.invoke('diy.works.update', { input: { id: 'task:t-001', flowId: 'dev' } });
            expect(await currentOf()).toBe('__assess__');

            // spawn 的子任务不继承父 flowId
            const seedFlow = openStore(join(home, 'diy.db'));
            let flowWorkitemId = '';
            try {
                flowWorkitemId = seedFlow.saveWorkItem({
                    workId: 'task:t-001',
                    workitem: '不继承工作流的派活',
                    status: 'open',
                }).id;
            } finally {
                seedFlow.db.close();
            }
            const spawned = await binding.invoke<unknown, { work: { id: string; flowId?: string | null } }>(
                'diy.works.spawn',
                {
                    input: {
                        parentId: 'task:t-001',
                        parentWorkItemId: flowWorkitemId,
                        title: '子任务：不继承工作流',
                        workItems: ['子WorkItem'],
                    },
                },
            );
            expect(spawned.work.flowId ?? null).toBeNull();

            // data.flowId 不能绕过顶层校验
            const bypassed = await binding.invoke<unknown, { flowId?: string | null }>('diy.works.update', {
                input: { id: 'task:t-001', data: { flowId: 'not-a-flow' } },
            });
            expect(bypassed.flowId).toBe('dev');
        } finally {
            transport.close();
        }
    });

    it('改模板：当前阶段还在 → 保留游标；当前阶段被删 → 待评估', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            await binding.invoke('diy.works.update', { input: { id: 'task:t-001', flowId: 'dev' } });
            await binding.invoke('diy.flows.assess', {
                input: { id: 'task:t-001', to: 'dev', actor: { kind: 'human' } },
            });
            const currentOf = async (): Promise<string | null | undefined> => {
                const { works: list } = await binding.invoke<unknown, { works: Array<Record<string, unknown>> }>(
                    'diy.works.list',
                    { input: {} },
                );
                return list.find((item) => item['id'] === 'task:t-001')?.['flowCurrent'] as string | null | undefined;
            };
            expect(await currentOf()).toBe('dev');

            const baseSteps = [
                { id: 'dev', title: '开发' },
                { id: 'verify', title: '自审' },
                { id: 'review', title: 'review' },
                { id: 'pr', title: 'PR' },
                { id: 'merge', title: '合入' },
            ];
            await binding.invoke('diy.flows.saveFlow', {
                input: { id: 'dev', name: 'WorkItem开发', steps: [...baseSteps, { id: 'extra', title: '附加' }] },
            });
            expect(await currentOf()).toBe('dev');

            // 把当前阶段 dev 删掉 → 待评估
            await binding.invoke('diy.flows.saveFlow', {
                input: { id: 'dev', name: 'WorkItem开发', steps: baseSteps.slice(1) },
            });
            expect(await currentOf()).toBe('__assess__');
        } finally {
            transport.close();
        }
    });

    it('flows 动作：advance / skip / reject / events（Work 级执行事件）', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            await binding.invoke('diy.works.update', { input: { id: 'task:t-001', flowId: 'dev' } });
            await binding.invoke('diy.flows.assess', {
                input: { id: 'task:t-001', to: 'verify', actor: { kind: 'human' } },
            });
            const advanced = await binding.invoke<unknown, { ok: boolean; work: { flowCurrent?: string | null } }>(
                'diy.flows.advance',
                { input: { id: 'task:t-001', actor: { kind: 'human' } } },
            );
            expect(advanced.work.flowCurrent).toBe('review');
            const skipped = await binding.invoke<unknown, { ok: boolean; work: { flowCurrent?: string | null } }>(
                'diy.flows.skip',
                { input: { id: 'task:t-001', actor: { kind: 'human' } } },
            );
            expect(skipped.work.flowCurrent).toBe('pr');
            const rejected = await binding.invoke<unknown, { ok: boolean; work: { flowCurrent?: string | null } }>(
                'diy.flows.reject',
                { input: { id: 'task:t-001', to: 'dev', reason: '回炉', actor: { kind: 'human' } } },
            );
            expect(rejected.work.flowCurrent).toBe('dev');

            const events = await binding.invoke<unknown, { events: Array<{ kind: string; reason?: string }> }>(
                'diy.flows.events',
                { input: { id: 'task:t-001' } },
            );
            expect(events.events.map((event) => event.kind)).toEqual(['switch', 'assess', 'advance', 'skip', 'reject']);
            expect(events.events.at(-1)?.reason).toBe('回炉');
        } finally {
            transport.close();
        }
    });

    it('归档的流不能再被任务选；取消归档真正生效后可再选', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            await binding.invoke('diy.flows.archiveFlow', { input: { id: 'dev' } });
            await expect(
                binding.invoke('diy.works.update', { input: { id: 'task:t-001', flowId: 'dev' } }),
            ).rejects.toThrow('已归档');

            // 取消归档后：流回到可选（archived 真被摘掉，不是仍标已归档）
            const restored = await binding.invoke<unknown, { flows: Array<{ id: string; archived?: boolean }> }>(
                'diy.flows.unarchiveFlow',
                { input: { id: 'dev' } },
            );
            expect(restored.flows.find((flow) => flow.id === 'dev')?.archived).toBeUndefined();
            const work = await binding.invoke<unknown, { flowId?: string | null }>('diy.works.update', {
                input: { id: 'task:t-001', flowId: 'dev' },
            });
            expect(work.flowId).toBe('dev');
        } finally {
            transport.close();
        }
    });
});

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
            >('diy.attachment.put', {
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

            const got = await binding.invoke<unknown, { base64: string; mime: string }>('diy.attachment.get', {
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
                binding.invoke('diy.attachment.get', { input: { ref: { ...base, relPath: '../../etc/passwd' } } }),
            ).rejects.toThrow(/相对路径|逃逸|unsafe/);

            await expect(
                binding.invoke('diy.attachment.put', { input: { base64: '', source: 'paste' } }),
            ).rejects.toThrow();
        } finally {
            transport.close();
        }
    });
});

describe('压缩配置 RPC（compact.get / compact.save，2026-12-16）', () => {
    type CompactConfig = { triggerTokens: number | null; keepTurns: number };

    it('get 默认 {triggerTokens:null, keepTurns:0}；save 落地 + **就地**改 config.compact（热生效）', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            expect(await binding.invoke<unknown, CompactConfig>('diy.compact.get', { input: {} })).toEqual({
                triggerTokens: null,
                keepTurns: 0,
            });

            const saved = await binding.invoke<unknown, CompactConfig>('diy.compact.save', {
                input: { triggerTokens: 2000, keepTurns: 2 },
            });
            expect(saved).toEqual({ triggerTokens: 2000, keepTurns: 2 });
            // 落盘：<home>/compact.json
            expect(JSON.parse(readFileSync(join(home, 'compact.json'), 'utf8'))).toEqual({
                triggerTokens: 2000,
                keepTurns: 2,
            });
            // **同一对象**被就地改写（不换引用）：已建好的 TurnEngine 的 deps.budget 就是它
            expect(config.compact.keepTurns).toBe(2);
            expect(config.compact.triggerTokens).toBe(2000);

            // 只改一项不覆盖另一项；null = 该项复位（keepTurns → 0）
            const resetKeep = await binding.invoke<unknown, CompactConfig>('diy.compact.save', {
                input: { keepTurns: null },
            });
            expect(resetKeep).toEqual({ triggerTokens: 2000, keepTurns: 0 });
            expect(config.compact.keepTurns).toBe(0);
            expect(config.compact.triggerTokens).toBe(2000);

            const resetTrigger = await binding.invoke<unknown, CompactConfig>('diy.compact.save', {
                input: { triggerTokens: null },
            });
            expect(resetTrigger).toEqual({ triggerTokens: null, keepTurns: 0 });
            expect(config.compact.triggerTokens).toBeUndefined();
        } finally {
            transport.close();
        }
    });
});

describe('压缩面板 UI RPC（compact.ui.contextPanel，依赖倒置挂载）', () => {
    it('WS 上挂成 diy.compact.ui.contextPanel，回包是面板语义快照', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const snapshot = await binding.invoke<
                unknown,
                {
                    chatId: string;
                    botId: string;
                    info: { usedTokens: number; turns: number; rows: unknown[] };
                    keepTurns: { value: number; max: number; default: number };
                    tabs: string[];
                    tab: string;
                    estimate: { tokens: number; compress: { tokens: number }; after: { tokens: number } };
                    chart: {
                        useCached: boolean;
                        optionLabel: string;
                        maxBars: number;
                        requests: unknown[];
                        forecast: { compress: unknown; after: { tokens: number } };
                    };
                }
            >('diy.compact.ui.contextPanel', { input: { id: 'proj:diy' } });
            expect(snapshot.chatId).toBe('proj:diy');
            expect(typeof snapshot.botId).toBe('string');
            expect(typeof snapshot.info.usedTokens).toBe('number');
            expect(snapshot.info.rows).toHaveLength(1);
            expect(typeof snapshot.keepTurns.max).toBe('number');
            expect(snapshot.tabs).toEqual(['recall', 'summary', 'reset']);
            expect(snapshot.tab).toBe('recall');
            expect(typeof snapshot.estimate.tokens).toBe('number');
            expect(snapshot.chart.useCached).toBe(true);
            expect(snapshot.chart.maxBars).toBe(32);
            expect(Array.isArray(snapshot.chart.requests)).toBe(true);
            expect(typeof snapshot.chart.forecast.after.tokens).toBe('number');

            // 选项透传：摘要 tab + 无缓存开关
            const summarized = await binding.invoke<
                unknown,
                { tab: string; chart: { useCached: boolean; optionLabel: string } }
            >('diy.compact.ui.contextPanel', { input: { id: 'proj:diy', summarize: true, useCached: false } });
            expect(summarized.tab).toBe('summary');
            expect(summarized.chart.useCached).toBe(false);
            expect(summarized.chart.optionLabel).toBe('摘要');

            // 房间不存在 → RPC 错误
            await expect(
                binding.invoke('diy.compact.ui.contextPanel', { input: { id: 'no-such-chat' } }),
            ).rejects.toThrow();
        } finally {
            transport.close();
        }
    });
});

describe('flow-loop（上层监督：默认自动挡（bot 代驾）/ 只读可关闭 / 手动扫描）', () => {
    it('settings 默认自动挡（非只读 + 自动挡开）；saveSettings 落盘 flow/flow-loop.json 并回读', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            interface LoopSettings {
                readonly: boolean;
                autoAccept: boolean;
                notify: boolean;
                staleAfterMs: number;
                scanIntervalMs: number;
            }
            const settings = await binding.invoke<unknown, LoopSettings>('diy.flowLoop.settings', { input: {} });
            expect(settings).toMatchObject({
                readonly: false,
                autoAccept: true,
                notify: true,
                staleAfterMs: 30 * 60 * 1000,
                scanIntervalMs: 60 * 1000,
            });
            const saved = await binding.invoke<unknown, LoopSettings>('diy.flowLoop.saveSettings', {
                input: { scanIntervalMs: 0, staleAfterMs: 5 * 60_000 },
            });
            expect(saved).toMatchObject({
                scanIntervalMs: 0,
                staleAfterMs: 5 * 60_000,
                readonly: false,
                autoAccept: true,
            });
            const disk = JSON.parse(readFileSync(join(home, 'flow', 'flow-loop.json'), 'utf8')) as Record<
                string,
                unknown
            >;
            expect(disk['scanIntervalMs']).toBe(0);
            expect(disk['readonly']).toBe(false);
        } finally {
            transport.close();
        }
    });

    it('只读模式只记录不验收；打开自动挡（非只读）→ 重读 + 授权 + CAS 内自动收掉 done WorkItem', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            interface ScanResult {
                findings: Array<{ kind: string; workId: string; eligibility?: { eligible: boolean } }>;
                actions: Array<{ state: string; workId: string }>;
                notified: unknown[];
            }
            const seed = openStore(join(home, 'diy.db'));
            let workItemId = '';
            try {
                workItemId = seed.saveWorkItem({
                    workId: 'task:t-001',
                    workitem: '要收的活',
                    status: 'done',
                }).id;
            } finally {
                seed.db.close();
            }

            // 主动关闭（readonly=true）：只记录 findings，不验收、不通知
            await binding.invoke('diy.flowLoop.saveSettings', { input: { readonly: true, scanIntervalMs: 0 } });
            const first = await binding.invoke<unknown, ScanResult>('diy.flowLoop.scan', { input: {} });
            const hit = first.findings.find((item) => item.kind === 'awaiting-accept' && item.workId === 'task:t-001');
            expect(hit?.eligibility?.eligible).toBe(true);
            expect(first.actions).toEqual([]);
            expect(first.notified).toEqual([]);
            const boardBefore = await binding.invoke<unknown, WorkItemBoard>('diy.workItems.list', {
                input: { id: 'task:t-001' },
            });
            expect(boardBefore.rows.find((row) => row.id === workItemId)?.status).toBe('done');

            await binding.invoke('diy.flowLoop.saveSettings', {
                input: { readonly: false, autoAccept: true, notify: false, scanIntervalMs: 0 },
            });
            const second = await binding.invoke<unknown, ScanResult>('diy.flowLoop.scan', { input: {} });
            expect(
                second.findings.some((item) => item.kind === 'awaiting-accept' && item.workId === 'task:t-001'),
            ).toBe(false);
            const board = await binding.invoke<unknown, WorkItemBoard>('diy.workItems.list', {
                input: { id: 'task:t-001' },
            });
            expect(board.rows.find((row) => row.id === workItemId)?.status).toBe('closed');

            const status = await binding.invoke<
                unknown,
                { scanCount: number; recentActions: Array<{ state: string }>; findings: unknown[] }
            >('diy.flowLoop.status', { input: {} });
            expect(status.scanCount).toBeGreaterThanOrEqual(2);
            expect(status.recentActions.some((item) => item.state === 'accepted')).toBe(true);

            // 自动挡也会把「WorkItem 全 closed + 无 flow」的完成 Work 自动 close 归档（u74）
            await binding.invoke('diy.flowLoop.scan', { input: {} });
            const tasksAfter = await binding.invoke<unknown, { works: Array<{ id: string; status?: string }> }>(
                'diy.works.list',
                { input: {} },
            );
            expect(tasksAfter.works.find((work) => work.id === 'task:t-001')?.status).toBe('closed');
            // 自动归档落一条 journal + 房间公告（flow-loop 自动挡）
            const journalAfter = await binding.invoke<unknown, { entries: Array<{ kind: string; text: string }> }>(
                'diy.journal.list',
                { input: { id: 'task:t-001' } },
            );
            expect(
                journalAfter.entries.some(
                    (entry) => entry.kind === 'decision' && entry.text.includes('flow-loop 自动挡验收通过'),
                ),
            ).toBe(true);
            const seen = openStore(join(home, 'diy.db'));
            try {
                const archiveItem = seen
                    .itemsOf('proj:diy', 0)
                    .find((item) => JSON.stringify(item).includes('flow-loop 自动挡验收通过'));
                expect(archiveItem).toBeDefined();
                // 口径（2026-12-30 用户定 C）：自动挡动作结果（归档公告）保持 quiet（只留痕不叫醒）
                expect(archiveItem?.author?.id).toBe('flow-loop');
                expect(archiveItem?.target?.recipients).toEqual([]);
                expect(archiveItem?.target?.reason).toContain('只留痕');
            } finally {
                seen.db.close();
            }
        } finally {
            transport.close();
        }
    });

    it('监督通知（findings）激活房间 bot 一轮：不 quiet（有 recipients、无 quiet 标记）', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const seed = openStore(join(home, 'diy.db'));
            try {
                seed.saveWorkItem({
                    workId: 'task:t-001',
                    workitem: '等验收的活（监督通知要叫醒 bot）',
                    status: 'done',
                });
            } finally {
                seed.db.close();
            }
            // 自动档验收关（否则 done 会被直接收掉、finding 消失）；通知开 → awaiting-accept finding 走 notifier
            await binding.invoke('diy.flowLoop.saveSettings', {
                input: { readonly: false, autoAccept: false, notify: true, scanIntervalMs: 0 },
            });
            await binding.invoke('diy.flowLoop.scan', { input: {} });

            const seen = openStore(join(home, 'diy.db'));
            try {
                const notice = seen
                    .itemsOf('proj:diy', 0)
                    .find(
                        (item) => item.notify?.kind === 'flow-loop' && (item.notify['text'] ?? '').includes('待人验收'),
                    );
                expect(notice).toBeDefined();
                expect(notice?.author?.id).toBe('flow-loop');
                expect(notice?.author?.role).toBe('system');
                // 用户定 C：监督通知进房间即激活 bot 一轮（不是 quiet）→ recipients 非空、target.reason 没有 quiet 标记
                expect((notice?.target?.recipients ?? []).length).toBeGreaterThan(0);
                expect(notice?.target?.reason).toBeUndefined();
            } finally {
                seen.db.close();
            }
        } finally {
            transport.close();
        }
    });
});

describe('委派 P0-4 可审回执闭环（外部项目 #143 场景）', () => {
    it('父批 + 两子 → 请审 → 父 inbox → 打回 / 通过 → 授权合入防重 → 子回执 → 父回收', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            interface DelegationRow {
                id: string;
                parentWorkId: string;
                parentWorkItemId: string | null;
                childWorkId: string | null;
                leaseStatus: string | null;
                leaseId: string;
                requestId: string;
                revision: number;
                attempt: number;
                reviewState: string;
            }
            interface Delegated {
                created: boolean;
                delegation: DelegationRow;
                work: { id: string };
                batch: { id: string } | null;
            }
            interface EventRow {
                seq: number;
                eventId: string;
                delegationId: string;
                parentWorkId: string;
                kind: string;
                replyTo: string | null;
                artifactVersion: number | null;
                attempt: number;
                at: number;
                data: Record<string, unknown> | null;
            }
            interface Decision {
                created: boolean;
                event: EventRow;
                delegation: DelegationRow;
            }
            const parentWorkId = 'task:t-001';
            /** 房间时间线条目（chat.history）：用来分辨 quiet 系统通知 vs 唤醒式指令 */
            const itemsOf = async (id: string): Promise<Array<Record<string, unknown>>> => {
                const res = await binding.invoke<unknown, { items: Array<Record<string, unknown>> }>(
                    'diy.chat.history',
                    { input: { id, limit: 200 } },
                );
                return res.items;
            };
            const findItem = (
                items: Array<Record<string, unknown>>,
                needle: string,
            ): Record<string, unknown> | undefined =>
                items.find((item) => {
                    const data = item['data'] as Record<string, unknown> | undefined;
                    return typeof data?.['text'] === 'string' && (data['text'] as string).includes(needle);
                });
            const recipientsOf = (item: Record<string, unknown> | undefined): string[] =>
                (item?.['target'] as { recipients?: string[] } | undefined)?.recipients ?? [];
            const authorRoleOf = (item: Record<string, unknown> | undefined): string | undefined =>
                (item?.['author'] as { role?: string } | undefined)?.role;
            const textHas =
                (needle: string) =>
                (item: Record<string, unknown>): boolean => {
                    const data = item['data'] as Record<string, unknown> | undefined;
                    return typeof data?.['text'] === 'string' && (data['text'] as string).includes(needle);
                };
            /** 轮询等一个条目出现（唤醒那一轮的收口是异步的，不能只查一次） */
            const waitForItem = async (
                id: string,
                predicate: (item: Record<string, unknown>) => boolean,
            ): Promise<Record<string, unknown> | undefined> => {
                const deadline = Date.now() + 3_000;
                for (;;) {
                    const hit = (await itemsOf(id)).find(predicate);
                    if (hit !== undefined) return hit;
                    if (Date.now() > deadline) return undefined;
                    await new Promise((resolve) => setTimeout(resolve, 25));
                }
            };

            // ① 父任务 + 父批 + 两条父WorkItem（ST-3 / ST-4）
            // u78（租约改 Work 级）：同 Work 只一条 active 租约 → 两条并行子各挂一个父 Work
            const secondParent = await binding.invoke<unknown, { id: string }>('diy.works.create', {
                input: { projectId: 'proj:diy', title: 'ST-4 的父 Work（并行的第二个父）' },
            });
            const parent2 = secondParent.id;
            const seed = openStore(join(home, 'diy.db'));
            let req3 = '';
            let req4 = '';
            try {
                req3 = seed.saveWorkItem({
                    workId: parentWorkId,
                    workitem: 'ST-3 行级 provenance（父WorkItem：父复核后仍由父 bot 自己标 done）',
                    status: 'open',
                }).id;
                req4 = seed.saveWorkItem({
                    workId: parent2,
                    workitem: 'ST-4 TS 读取选择 API（父WorkItem）',
                    status: 'open',
                }).id;
            } finally {
                seed.db.close();
            }
            // ② 一次幂等 delegate 启动两个子（各绑一条父WorkItem）；重复 requestId 不重复建
            const base = { parentWorkId, autoStart: false };
            const st3Input = {
                ...base,
                parentWorkItemId: req3,
                requestId: '外部项目-P1-ST3-v1',
                title: 'ST-3 行级 provenance 与 PEG 多输入',
                plan: '交 PR 后等父复核再合入',
            };
            const st4Input = {
                ...base,
                parentWorkId: parent2,
                parentWorkItemId: req4,
                requestId: '外部项目-P1-ST4-v1',
                title: 'ST-4 TS 读取选择 API',
                plan: '单独工作树和分支',
            };
            const st3 = await binding.invoke<unknown, Delegated>('diy.delegation.delegate', { input: st3Input });
            const st4 = await binding.invoke<unknown, Delegated>('diy.delegation.delegate', { input: st4Input });
            expect(st3.created).toBe(true);
            expect(st4.created).toBe(true);
            expect(st3.delegation).toMatchObject({
                parentWorkId,
                parentWorkItemId: req3,
                attempt: 1,
                reviewState: 'not_requested',
                leaseStatus: 'active',
            });
            expect(st4.delegation).toMatchObject({
                parentWorkId: parent2,
                parentWorkItemId: req4,
                attempt: 1,
                reviewState: 'not_requested',
                leaseStatus: 'active',
            });
            expect(st3.delegation.id).not.toBe(st4.delegation.id);
            expect(st3.work.id).not.toBe(st4.work.id);
            const d3 = st3.delegation.id;
            const d4 = st4.delegation.id;
            const child3 = st3.work.id;
            const child4 = st4.work.id;
            // 轻量委派：子任务不建子账本（其余链路不变）
            const child3Board = await binding.invoke<unknown, WorkItemBoard>('diy.workItems.list', {
                input: { id: child3 },
            });
            expect(child3Board.rows).toEqual([]);

            // 重复 requestId（超时补发 / 重试）→ 不建第二个子，返回同一条委派
            const st3Again = await binding.invoke<unknown, Delegated>('diy.delegation.delegate', { input: st3Input });
            expect(st3Again.created).toBe(false);
            expect(st3Again.delegation.id).toBe(d3);
            expect(st3Again.work.id).toBe(child3);
            const listed = await binding.invoke<unknown, { delegations: DelegationRow[] }>('diy.delegation.list', {
                input: { parentWorkId },
            });
            const listed2 = await binding.invoke<unknown, { delegations: DelegationRow[] }>('diy.delegation.list', {
                input: { parentWorkId: parent2 },
            });
            expect(
                [...listed.delegations, ...listed2.delegations].filter((row) => row.id === d3 || row.id === d4),
            ).toHaveLength(2);

            // ③ 子请审：ST-3 交 v1；ST-4 先报 blocked（等接口冻结）再交 v1
            const r3v1 = await binding.invoke<unknown, { created: boolean; event: EventRow }>('diy.delegation.report', {
                input: { childWorkId: child3, kind: 'review-request', artifactVersion: 1, data: { head: 'V1' } },
            });
            expect(r3v1.created).toBe(true);
            // 重复同一份请审 → 幂等（不重复落行 / 不重复通知）
            const r3v1Again = await binding.invoke<unknown, { created: boolean; event: EventRow }>(
                'diy.delegation.report',
                { input: { childWorkId: child3, kind: 'review-request', artifactVersion: 1, data: { head: 'V1' } } },
            );
            expect(r3v1Again.created).toBe(false);
            expect(r3v1Again.event.eventId).toBe(r3v1.event.eventId);
            const r4Blocked = await binding.invoke<unknown, { created: boolean; event: EventRow }>(
                'diy.delegation.report',
                { input: { childWorkId: child4, kind: 'blocked', data: { reason: '等接口冻结' } } },
            );
            expect(r4Blocked.created).toBe(true);
            const r4v1 = await binding.invoke<unknown, { created: boolean; event: EventRow }>('diy.delegation.report', {
                input: { childWorkId: child4, kind: 'review-request', artifactVersion: 1, data: { head: 'V1' } },
            });
            expect(r4v1.created).toBe(true);

            // ④ 父收 inbox：两条请审 + 一条 blocked 各带完整字段；各归各的委派（不串绑）
            const fullInbox = await binding.invoke<unknown, { events: EventRow[] }>('diy.delegation.inbox', {
                input: { parentWorkId },
            });
            const fullInbox2 = await binding.invoke<unknown, { events: EventRow[] }>('diy.delegation.inbox', {
                input: { parentWorkId: parent2 },
            });
            const review3 = fullInbox.events.find(
                (event) => event.delegationId === d3 && event.kind === 'review-request',
            );
            const review4 = fullInbox2.events.find(
                (event) => event.delegationId === d4 && event.kind === 'review-request',
            );
            const blocked4 = fullInbox2.events.find((event) => event.delegationId === d4 && event.kind === 'blocked');
            expect(review3).toMatchObject({ delegationId: d3, kind: 'review-request', artifactVersion: 1, attempt: 1 });
            expect(review3?.eventId).toBeTruthy();
            expect(review3?.at).toBeGreaterThan(0);
            expect(review3?.parentWorkId).toBe(parentWorkId);
            expect('replyTo' in (review3 ?? {})).toBe(true);
            expect(review4?.artifactVersion).toBe(1);
            expect(blocked4).toMatchObject({ delegationId: d4, kind: 'blocked', attempt: 1, artifactVersion: null });
            expect(review3?.eventId).not.toBe(review4?.eventId);
            // 按 delegationId 筛 inbox：ST-3 只有自己那一条请审（不串到 ST-4）
            const d3Inbox = await binding.invoke<unknown, { events: EventRow[] }>('diy.delegation.inbox', {
                input: { parentWorkId, delegationId: d3 },
            });
            expect(d3Inbox.events.map((event) => event.kind)).toEqual(['review-request']);
            // 状态类通知（回执进父房间）：quiet 系统条目 —— 作者 system、recipients 为空（不叫醒父轮）
            // 批 11 / u43：父 Work 没有自己的房 —— quiet 回执落到所属项目的 dir bot 房（proj:diy）
            const parentReceipt = findItem(await itemsOf('proj:diy'), '【委派回执】');
            expect(parentReceipt).toBeDefined();
            expect(authorRoleOf(parentReceipt)).toBe('system');
            expect(recipientsOf(parentReceipt)).toEqual([]);

            // ⑤ 父打回 ST-3 的 v1（带原因）→ 委派回 active；非父任务不能下指令
            const rejected = await binding.invoke<unknown, Decision>('diy.delegation.reject', {
                input: { delegationId: d3, actorWorkId: parentWorkId, reason: '补多输入验证证据', artifactVersion: 1 },
            });
            expect(rejected.created).toBe(true);
            expect(rejected.event).toMatchObject({
                kind: 'reject',
                delegationId: d3,
                artifactVersion: 1,
                attempt: 1,
                replyTo: review3?.eventId ?? '',
            });
            expect(rejected.event.data?.['reason']).toBe('补多输入验证证据');
            expect(rejected.delegation.reviewState).toBe('rejected');
            // 指令类（打回）：唤醒式投递 —— 父 bot → 子房间的普通消息，recipients 非空（叫醒子起一轮按指令走）
            const rejectItem = await waitForItem(child3, textHas('【父复核 · 打回】'));
            expect(rejectItem).toBeDefined();
            expect(authorRoleOf(rejectItem)).toBe('bot');
            expect(recipientsOf(rejectItem).length).toBeGreaterThan(0);
            expect((rejectItem?.['data'] as { text?: string } | undefined)?.text).toContain('补多输入验证证据');
            // 真起了一轮：测试数据根（隔离）没有模型配置 → 这一轮立刻报「没有指定模型」收口（error 条目）
            expect(await waitForItem(child3, (item) => item['type'] === 'error')).toBeDefined();
            // 同一原因重复打回 → 幂等
            const rejectedAgain = await binding.invoke<unknown, Decision>('diy.delegation.reject', {
                input: { delegationId: d3, actorWorkId: parentWorkId, reason: '补多输入验证证据', artifactVersion: 1 },
            });
            expect(rejectedAgain.created).toBe(false);
            await expect(
                binding.invoke('diy.delegation.reject', {
                    input: { delegationId: d3, actorWorkId: child3, reason: '子不能自己打回' },
                }),
            ).rejects.toThrow(/只有父任务/);

            // ⑥ ST-3 重做后交 v2；旧版本 v1 被新提交取代 → 授权合入传 v1 报 stale
            const r3v2 = await binding.invoke<unknown, { created: boolean; event: EventRow }>('diy.delegation.report', {
                input: { childWorkId: child3, kind: 'review-request', artifactVersion: 2, replyTo: r3v1.event.eventId },
            });
            expect(r3v2.created).toBe(true);
            await expect(
                binding.invoke('diy.delegation.authorizeMerge', {
                    input: { delegationId: d3, actorWorkId: parentWorkId, artifactVersion: 1 },
                }),
            ).rejects.toThrow(/版本已过期/);

            // ⑦ 父通过 ST-3 v2（通过一次）+ 通过 ST-4 v1；重复通过幂等
            const approved3 = await binding.invoke<unknown, Decision>('diy.delegation.approve', {
                input: { delegationId: d3, actorWorkId: parentWorkId, artifactVersion: 2, note: 'v2 证据齐了' },
            });
            expect(approved3.created).toBe(true);
            expect(approved3.event).toMatchObject({
                kind: 'review-approved',
                delegationId: d3,
                artifactVersion: 2,
                attempt: 1,
                replyTo: r3v2.event.eventId,
            });
            const approved3Again = await binding.invoke<unknown, Decision>('diy.delegation.approve', {
                input: { delegationId: d3, actorWorkId: parentWorkId },
            });
            expect(approved3Again.created).toBe(false);
            const approved4 = await binding.invoke<unknown, Decision>('diy.delegation.approve', {
                input: { delegationId: d4, actorWorkId: parent2, artifactVersion: 1 },
            });
            expect(approved4.event).toMatchObject({ kind: 'review-approved', delegationId: d4, artifactVersion: 1 });

            // ⑧ 授权合入（ST-3 v2 / ST-4 v1）：同 attempt + 版本只允许一次 → 重复调用幂等
            const merge3 = await binding.invoke<unknown, Decision>('diy.delegation.authorizeMerge', {
                input: { delegationId: d3, actorWorkId: parentWorkId },
            });
            expect(merge3.created).toBe(true);
            expect(merge3.event).toMatchObject({
                kind: 'merge-authorized',
                delegationId: d3,
                artifactVersion: 2,
                attempt: 1,
                replyTo: r3v2.event.eventId,
            });
            const merge3Again = await binding.invoke<unknown, Decision>('diy.delegation.authorizeMerge', {
                input: { delegationId: d3, actorWorkId: parentWorkId },
            });
            expect(merge3Again.created).toBe(false);
            expect(merge3Again.event.eventId).toBe(merge3.event.eventId);
            const merge4 = await binding.invoke<unknown, Decision>('diy.delegation.authorizeMerge', {
                input: { delegationId: d4, actorWorkId: parent2, artifactVersion: 1 },
            });
            expect(merge4.created).toBe(true);
            const merge4Again = await binding.invoke<unknown, Decision>('diy.delegation.authorizeMerge', {
                input: { delegationId: d4, actorWorkId: parent2, artifactVersion: 1 },
            });
            expect(merge4Again.created).toBe(false);
            expect(merge4Again.event.eventId).toBe(merge4.event.eventId);
            // 授权合入指令同样是唤醒式投递（子房间普通消息，叫醒子按指令合入并回执）；重复调用不重复投
            const mergeItem = await waitForItem(child3, textHas('【父复核 · 授权合入】'));
            expect(mergeItem).toBeDefined();
            expect(authorRoleOf(mergeItem)).toBe('bot');
            expect(recipientsOf(mergeItem).length).toBeGreaterThan(0);
            expect((mergeItem?.['data'] as { text?: string } | undefined)?.text).toContain(merge3.event.eventId);
            expect((await itemsOf(child3)).filter(textHas('【父复核 · 授权合入】'))).toHaveLength(1);

            // ⑨ 子回执 merged：replyTo 指向授权指令 → attempt / artifactVersion 自动对齐
            const merged3 = await binding.invoke<unknown, { created: boolean; event: EventRow }>(
                'diy.delegation.report',
                {
                    input: {
                        childWorkId: child3,
                        kind: 'merged',
                        replyTo: merge3.event.eventId,
                        data: { mergeCommit: 'abc123' },
                    },
                },
            );
            expect(merged3.event).toMatchObject({
                kind: 'merged',
                delegationId: d3,
                artifactVersion: 2,
                attempt: 1,
                replyTo: merge3.event.eventId,
            });
            const merged4 = await binding.invoke<unknown, { created: boolean; event: EventRow }>(
                'diy.delegation.report',
                { input: { childWorkId: child4, kind: 'merged', artifactVersion: 1, replyTo: merge4.event.eventId } },
            );
            expect(merged4.event).toMatchObject({ kind: 'merged', delegationId: d4, artifactVersion: 1, attempt: 1 });
            // 合入回执缺版本（既不显式给、replyTo 也不指向授权指令）→ 明确拒
            await expect(
                binding.invoke('diy.delegation.report', {
                    input: { childWorkId: child4, kind: 'merged', eventId: 'merged-without-version' },
                }),
            ).rejects.toThrow(/artifactVersion/);

            // ⑩ 父回收两个子；重复回收幂等；回收后不再接受新指令
            const reclaimed3 = await binding.invoke<unknown, Decision>('diy.delegation.reclaim', {
                input: { delegationId: d3, actorWorkId: parentWorkId, note: '核对主线：v2 已合' },
            });
            expect(reclaimed3.created).toBe(true);
            expect(reclaimed3.event).toMatchObject({
                kind: 'reclaimed',
                delegationId: d3,
                artifactVersion: 2,
                attempt: 1,
            });
            expect(reclaimed3.delegation.reviewState).toBe('merged');
            const reclaimed3Again = await binding.invoke<unknown, Decision>('diy.delegation.reclaim', {
                input: { delegationId: d3, actorWorkId: parentWorkId },
            });
            expect(reclaimed3Again.created).toBe(false);
            expect(reclaimed3Again.event.eventId).toBe(reclaimed3.event.eventId);
            const reclaimed4 = await binding.invoke<unknown, Decision>('diy.delegation.reclaim', {
                input: { delegationId: d4, actorWorkId: parent2 },
            });
            expect(reclaimed4.created).toBe(true);
            expect(reclaimed4.event.artifactVersion).toBe(1);
            // PR-B：委派收口映射到 worker 租约 —— 子回报 merged → release（不再有子 task 可关）；
            // 父 WorkItem 的 assignee 被清掉（租约结束即「没人在做了」）
            const leaseRows = await binding.invoke<unknown, { leases: Array<{ status: string; sessionId: string }> }>(
                'diy.workerLeases.list',
                { input: { workId: parentWorkId } },
            );
            const leaseRows2 = await binding.invoke<unknown, { leases: Array<{ status: string; sessionId: string }> }>(
                'diy.workerLeases.list',
                { input: { workId: parent2 } },
            );
            expect(leaseRows.leases.find((row) => row.sessionId === child3)?.status).toBe('released');
            expect(leaseRows2.leases.find((row) => row.sessionId === child4)?.status).toBe('released');
            const inspectAfter = openStore(join(home, 'diy.db'));
            try {
                expect(
                    inspectAfter.db
                        .prepare("SELECT 1 AS x FROM pragma_table_info('work_items') WHERE name = 'assignee_bot_id'")
                        .get(),
                ).toBeUndefined();
            } finally {
                inspectAfter.db.close();
            }
            // 回收通知是 quiet 系统条目（F3：只留痕、不唤醒子再干活）；重复回收不重复投
            const reclaimItem = await waitForItem(child3, textHas('【父回收】'));
            expect(reclaimItem).toBeDefined();
            expect(authorRoleOf(reclaimItem)).toBe('system');
            expect(recipientsOf(reclaimItem)).toEqual([]);
            expect((await itemsOf(child3)).filter(textHas('【父回收】'))).toHaveLength(1);
            await expect(
                binding.invoke('diy.delegation.authorizeMerge', {
                    input: { delegationId: d3, actorWorkId: parentWorkId },
                }),
            ).rejects.toThrow(/已由父任务回收/);

            // 父WorkItem仍 open：父复核 / 父回收不自动改父WorkItem状态（done 由父 bot 自己 workitem_upsert，验收归人）
            const board = await binding.invoke<unknown, WorkItemBoard>('diy.workItems.list', {
                input: { id: parentWorkId },
            });
            const board2 = await binding.invoke<unknown, WorkItemBoard>('diy.workItems.list', {
                input: { id: parent2 },
            });
            expect(board.rows.find((row) => row.id === req3)?.status).toBe('open');
            expect(board2.rows.find((row) => row.id === req4)?.status).toBe('open');

            // 审计：整条委派的事件按 seq 正序（回执 + 父指令同表，字段完整）
            const trail = await binding.invoke<unknown, { events: EventRow[] }>('diy.delegation.events', {
                input: { delegationId: d3 },
            });
            expect(trail.events.map((event) => event.kind)).toEqual([
                'review-request',
                'reject',
                'review-request',
                'review-approved',
                'merge-authorized',
                'merged',
                'reclaimed',
            ]);
            for (const event of trail.events) {
                expect(event.delegationId).toBe(d3);
                expect(event.attempt).toBe(1);
                expect(event.eventId).toBeTruthy();
                expect('replyTo' in event).toBe(true);
                expect('artifactVersion' in event).toBe(true);
                expect(event.at).toBeGreaterThan(0);
            }
            const seqs = trail.events.map((event) => event.seq);
            expect(seqs).toEqual([...seqs].sort((a, b) => a - b));

            // 清理：worker 租约随临时数据根一起清（不动 seed 父任务 / 父批）
        } finally {
            transport.close();
        }
    });
});

describe('委派场景补测（parentWorkItemId 产物归属 + 幂等往返）', () => {
    it('父WorkItem绑定：parentWorkItemId 落委派行；父WorkItem能挂产物（workItems.artifacts 按WorkItem筛得到）', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            interface Delegated {
                delegation: { id: string; parentWorkItemId: string | null };
                work: { id: string };
            }
            const parentWorkId = 'task:t-001';
            const seed = openStore(join(home, 'diy.db'));
            let reqId = '';
            try {
                reqId = seed.saveWorkItem({
                    workId: parentWorkId,
                    workitem: '父WorkItem（委派产物归属）',
                    status: 'open',
                }).id;
            } finally {
                seed.db.close();
            }
            const delegated = await binding.invoke<unknown, Delegated>('diy.delegation.delegate', {
                input: {
                    parentWorkId,
                    parentWorkItemId: reqId,
                    requestId: 'req-parent-artifact-1',
                    title: '子任务（产物挂父WorkItem）',
                    autoStart: false,
                },
            });
            expect(delegated.delegation.parentWorkItemId).toBe(reqId);

            // 存储层（work_artifact 工具走的就是这一步）：把子任务交付物显式挂到父WorkItem上
            const seed2 = openStore(join(home, 'diy.db'));
            try {
                const row = seed2.attachArtifact(parentWorkId, {
                    url: 'https://example.test/pr/1',
                    kind: 'evidence',
                    title: '子任务交付 PR',
                    workItemId: reqId,
                });
                expect(row.workItemId).toBe(reqId);
            } finally {
                seed2.db.close();
            }

            const artifacts = await binding.invoke<
                unknown,
                { rows: Array<{ url: string; workItemId: string; title: string }> }
            >('diy.workItems.artifacts', { input: { id: parentWorkId, workItemId: reqId } });
            expect(
                artifacts.rows.some((row) => row.url === 'https://example.test/pr/1' && row.workItemId === reqId),
            ).toBe(true);
            // 父WorkItem状态不被委派 / 产物挂载改写（仍 open；done 由父 bot 自己标、验收归人）
            const board = await binding.invoke<unknown, WorkItemBoard>('diy.workItems.list', {
                input: { id: parentWorkId },
            });
            expect(board.rows.find((row) => row.id === reqId)?.status).toBe('open');
        } finally {
            transport.close();
        }
    });

    it('幂等往返：同一 requestId 并发重放也只建一个子 / 只一条委派记录；worker Session 投影对得上 parentWorkItem', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            interface Delegated {
                created: boolean;
                delegation: { id: string; childWorkId: string | null; parentWorkItemId: string | null };
                work: { id: string };
            }
            const parentWorkId = 'task:t-001';
            const seed = openStore(join(home, 'diy.db'));
            let reqId = '';
            try {
                reqId = seed.saveWorkItem({
                    workId: parentWorkId,
                    workitem: '父WorkItem（幂等往返）',
                    status: 'open',
                }).id;
            } finally {
                seed.db.close();
            }
            const input = {
                parentWorkId,
                parentWorkItemId: reqId,
                requestId: 'req-idem-roundtrip-1',
                title: '幂等派活子任务（并发重放）',
                autoStart: false,
            };
            // 父 bot 自己 delegate：两次并发请求（超时 / 重试场景）→ 唯一约束只让一条落库
            const [first, second] = await Promise.all([
                binding.invoke<unknown, Delegated>('diy.delegation.delegate', { input }),
                binding.invoke<unknown, Delegated>('diy.delegation.delegate', { input }),
            ]);
            expect([first.created, second.created].filter(Boolean)).toHaveLength(1);
            expect(first.delegation.id).toBe(second.delegation.id);
            expect(first.work.id).toBe(second.work.id);
            // 再来一次顺序重放：同样不建第二个子
            const again = await binding.invoke<unknown, Delegated>('diy.delegation.delegate', { input });
            expect(again.created).toBe(false);
            expect(again.delegation.id).toBe(first.delegation.id);
            const list = await binding.invoke<unknown, { delegations: Array<{ id: string }> }>('diy.delegation.list', {
                input: { parentWorkId },
            });
            expect(list.delegations.filter((row) => row.id === first.delegation.id)).toHaveLength(1);
            expect(list.delegations).toHaveLength(1);

            // worker Session 不在侧栏；租约挂在父 WorkItem 上（1:1），委派行记着 lease_id
            const chats = await binding.invoke<unknown, Array<Record<string, unknown>>>('diy.chat.list', {
                input: {},
            });
            expect(chats.find((row) => row['id'] === first.work.id)).toBeUndefined();
            const leases = await binding.invoke<
                unknown,
                { leases: Array<{ workId: string; sessionId: string; status: string }> }
            >('diy.workerLeases.list', { input: { workId: parentWorkId } });
            expect(leases.leases.find((row) => row.sessionId === first.work.id)).toMatchObject({
                workId: parentWorkId,
                status: 'active',
            });
        } finally {
            transport.close();
        }
    });

    it('delegation.pending 读口：一次拿全（委派 + 待处理回执 + nextActions），与 inbox 并存不替代', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            interface Delegated {
                delegation: { id: string };
                work: { id: string };
            }
            interface PendingView {
                parentWorkId: string;
                items: Array<{
                    delegation: { id: string; reviewState: string };
                    latestReceipt: { kind: string; eventId: string } | null;
                    nextActions: string[];
                    nextActionText: string;
                    artifactVersion: number | null;
                }>;
                events: Array<{ kind: string }>;
                cursor: number;
            }
            const parentWorkId = 'task:t-001';
            const seed = openStore(join(home, 'diy.db'));
            let workitemId = '';
            try {
                workitemId = seed.saveWorkItem({
                    workId: parentWorkId,
                    workitem: 'pending 读口（父 WorkItem）',
                    status: 'open',
                }).id;
            } finally {
                seed.db.close();
            }
            const delegated = await binding.invoke<unknown, Delegated>('diy.delegation.delegate', {
                input: {
                    parentWorkId,
                    parentWorkItemId: workitemId,
                    requestId: 'req-pending-rpc-1',
                    title: 'pending 读口子任务',
                    autoStart: false,
                },
            });
            const childId = delegated.work.id;
            const review = await binding.invoke<unknown, { event: { eventId: string; seq: number } }>(
                'diy.delegation.report',
                { input: { childWorkId: childId, kind: 'review-request', artifactVersion: 1 } },
            );
            const view = await binding.invoke<unknown, PendingView>('diy.delegation.pending', {
                input: { parentWorkId },
            });
            const item = view.items.find((row) => row.delegation.id === delegated.delegation.id);
            expect(item?.latestReceipt?.kind).toBe('review-request');
            expect(item?.latestReceipt?.eventId).toBe(review.event.eventId);
            expect(item?.nextActions).toEqual(['approve', 'reject', 'authorizeMerge']);
            expect(item?.nextActionText).toContain('v1');
            expect(item?.artifactVersion).toBe(1);
            expect(view.events.some((event) => event.kind === 'review-request')).toBe(true);
            expect(view.cursor).toBe(review.event.seq);
            // 原始读口还在（pending 是便利聚合，不替代 inbox）
            const inbox = await binding.invoke<unknown, { events: Array<{ kind: string }> }>('diy.delegation.inbox', {
                input: { parentWorkId, delegationId: delegated.delegation.id },
            });
            expect(inbox.events.map((event) => event.kind)).toEqual(['review-request']);
        } finally {
            transport.close();
        }
    });
});

describe('actor 过渡参数（2026-12-25）', () => {
    it('人参与挡只收 actor.kind=human（bot actor 验收被拒）；flow 事件 by 按 actor 记', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            await binding.invoke('diy.works.update', {
                input: { id: 'task:t-001', flowId: 'dev', approvalMode: 'human' },
            });
            await binding.invoke('diy.flows.assess', {
                input: { id: 'task:t-001', to: 'dev', actor: { kind: 'human' } },
            });
            await binding.invoke('diy.flows.advance', {
                input: { id: 'task:t-001', actor: { kind: 'bot', id: 'bot-x' } },
            });
            const events = await binding.invoke<unknown, { events: Array<{ kind: string; by: string }> }>(
                'diy.flows.events',
                { input: { id: 'task:t-001' } },
            );
            expect(events.events.find((event) => event.kind === 'advance')?.by).toBe('bot');

            const seed = openStore(join(home, 'diy.db'));
            try {
                seed.saveWorkItem({ workId: 'task:t-001', workitem: 'actor 测试条目', status: 'done' });
            } finally {
                seed.db.close();
            }
            // 先把 flow 推进到走完（Work 级验收要求 flow 完成）
            for (let i = 0; i < 4; i += 1) {
                await binding.invoke('diy.flows.advance', {
                    input: { id: 'task:t-001', actor: { kind: 'human' } },
                });
            }
            // 人参与挡：bot actor 验收 / 打回都被拒
            await expect(
                binding.invoke('diy.works.accept', {
                    input: { id: 'task:t-001', actor: { kind: 'bot', id: 'bot-x' } },
                }),
            ).rejects.toThrow(/人参与/);
            await expect(
                binding.invoke('diy.works.reject', {
                    input: { id: 'task:t-001', reason: 'bot 不能打回', actor: { kind: 'bot', id: 'bot-x' } },
                }),
            ).rejects.toThrow(/人参与/);
            // human actor 能过鉴权
            const accepted = await binding.invoke<unknown, { ok: boolean; status: string }>('diy.works.accept', {
                input: { id: 'task:t-001', actor: { kind: 'human', id: '我' } },
            });
            expect(accepted.status).toBe('closed');
        } finally {
            transport.close();
        }
    });
});

describe('worker 租约 RPC（workerLeases.*·批 11 / u42 接线）', () => {
    it('list / reclaimExpired 空跑 + acquire 校验（workitem 不存在 / work 不存在）', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const created = await binding.invoke<unknown, { id: string }>('diy.works.create', {
                input: { title: 'worker 租约 RPC 任务', projectId: 'proj:diy' },
            });
            try {
                const empty = await binding.invoke<unknown, { leases: unknown[]; activity: Record<string, unknown> }>(
                    'diy.workerLeases.list',
                    { input: { workId: created.id } },
                );
                expect(empty.leases).toEqual([]);
                // u85：没有租约 → activity 空对象（不白查库）
                expect(empty.activity).toEqual({});

                const swept = await binding.invoke<unknown, { expired: number; leases: unknown[] }>(
                    'diy.workerLeases.reclaimExpired',
                    { input: { workId: created.id } },
                );
                expect(swept.expired).toBe(0);

                // 任务存在、owner bot 从 domain 反查 → acquire 整 Work 租约成功（u78：无 workitemId）
                const acquired = await binding.invoke<
                    unknown,
                    { lease: { workId: string; status: string; workitemId?: unknown } }
                >('diy.workerLeases.acquire', { input: { workId: created.id } });
                expect(acquired.lease).toMatchObject({ workId: created.id, status: 'active' });
                expect(acquired.lease.workitemId).toBeUndefined();

                // u85：list 按 Work 投影 worker 活动（新租约的 worker 会话什么都没干 → 全零）
                const withActivity = await binding.invoke<
                    unknown,
                    { leases: unknown[]; activity: Record<string, Record<string, unknown>> }
                >('diy.workerLeases.list', { input: { workId: created.id } });
                expect(withActivity.activity[created.id]).toEqual({
                    running: false,
                    queued: 0,
                    pendingAsks: 0,
                    unread: 0,
                    broken: false,
                });

                // activity: false = 只要租约行（不算 activity 投影；项目页左栏批量拉租约时用）
                const noActivity = await binding.invoke<
                    unknown,
                    { leases: unknown[]; activity: Record<string, unknown> }
                >('diy.workerLeases.list', { input: { workId: created.id, activity: false } });
                expect(noActivity.leases.length).toBeGreaterThan(0);
                expect(noActivity.activity).toEqual({});

                // workIds 批量过滤（蜂窝只算未归档 Work 的活动）
                const byWorkIds = await binding.invoke<
                    unknown,
                    { leases: Array<{ workId?: string }>; activity: Record<string, unknown> }
                >('diy.workerLeases.list', { input: { workIds: [created.id] } });
                expect(byWorkIds.leases.every((lease) => lease.workId === created.id)).toBe(true);
                expect(byWorkIds.activity[created.id]).toMatchObject({ broken: false });

                await expect(
                    binding.invoke('diy.workerLeases.acquire', {
                        input: { workId: 'task:no-such-work' },
                    }),
                ).rejects.toThrow(/Work 不存在/);
            } finally {
                await binding.invoke('diy.works.remove', { input: { id: created.id } });
            }
        } finally {
            transport.close();
        }
    });

    it('租约变化广播 lease.changed 到项目房：acquire / release 各一次，heartbeat 不广播（u84）', async () => {
        const hub = new StreamHub({ rpcUrl, timeoutMs: 2_000 });
        const events: Array<{ kind?: string }> = [];
        const off = hub.subscribe('chat:proj:diy', (event) => events.push(event as { kind?: string }));
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        const leaseEvents = (): Array<{ kind?: string }> => events.filter((event) => event.kind === 'lease.changed');
        try {
            await waitFor(() => events.some((event) => event.kind === 'ready'));
            const created = await binding.invoke<unknown, { id: string }>('diy.works.create', {
                input: { title: '租约广播测试', projectId: 'proj:diy' },
            });
            try {
                const acquired = await binding.invoke<unknown, { lease: { id: string; fencingToken: number } }>(
                    'diy.workerLeases.acquire',
                    { input: { workId: created.id } },
                );
                await waitFor(() => leaseEvents().length >= 1);

                // 心跳只是续期（租约状态没变）→ 不广播，界面不该白拉一遍
                await binding.invoke('diy.workerLeases.heartbeat', {
                    input: { leaseId: acquired.lease.id, token: acquired.lease.fencingToken },
                });
                await new Promise((resolve) => setTimeout(resolve, 100));
                expect(leaseEvents()).toHaveLength(1);

                // release 改变了状态 → 再广播一次
                await binding.invoke('diy.workerLeases.release', { input: { leaseId: acquired.lease.id } });
                await waitFor(() => leaseEvents().length >= 2);
                expect(leaseEvents()).toHaveLength(2);
            } finally {
                await binding.invoke('diy.works.remove', { input: { id: created.id } });
            }
        } finally {
            off();
            transport.close();
            hub.close();
        }
    });
});

describe('委派走 worker 租约（PR-B 委派切流）', () => {
    async function seedWorkitem(binding: ChannelClientBinding, workId: string, text: string): Promise<string> {
        void binding;
        const seed = openStore(join(home, 'diy.db'));
        try {
            return seed.saveWorkItem({ workId, workitem: text, status: 'open' }).id;
        } finally {
            seed.db.close();
        }
    }

    it('不带 parentWorkItemId → 整 Work 委派（u78）：lease.workitem_id=NULL、覆盖整个 Work', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            interface Delegated {
                created: boolean;
                delegation: { id: string; childWorkId: string | null; parentWorkItemId: string | null };
                work: { id: string; type?: string; title?: string };
            }
            const delegated = await binding.invoke<unknown, Delegated>('diy.delegation.delegate', {
                input: {
                    parentWorkId: 'task:t-001',
                    requestId: 'prb-whole-work',
                    title: '整 Work 委派',
                    autoStart: false,
                },
            });
            expect(delegated.created).toBe(true);
            expect(delegated.delegation.parentWorkItemId).toBeNull();
            expect(delegated.work.type).toBe('worker');
            const leases = await binding.invoke<
                unknown,
                { leases: Array<{ id: string; workId: string; status: string }> }
            >('diy.workerLeases.list', { input: { workId: 'task:t-001' } });
            expect(leases.leases).toHaveLength(1);
            expect(leases.leases[0]).toMatchObject({ workId: 'task:t-001', status: 'active' });
        } finally {
            transport.close();
        }
    });

    it('delegate(autoStart) 把首条 prompt 投进 worker Session 叫醒 worker；worker report 回执闭环 + reclaim revoke 租约', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            interface Delegated {
                created: boolean;
                delegation: {
                    id: string;
                    childWorkId: string | null;
                    leaseId?: string | null;
                    reviewState: string;
                };
                work: { id: string; type?: string; title?: string };
            }
            const parentWorkId = 'task:t-001';
            const workitemId = await seedWorkitem(binding, parentWorkId, 'PR-B：worker 跑起来并回报');
            const delegated = await binding.invoke<unknown, Delegated>('diy.delegation.delegate', {
                input: {
                    parentWorkId,
                    parentWorkItemId: workitemId,
                    requestId: 'prb-e2e-1',
                    title: 'PR-B worker 委派',
                    prompt: '请做这件事并在完成后回报',
                    autoStart: true,
                },
            });
            const sessionId = delegated.work.id;
            expect(delegated.delegation.leaseId).toBeTruthy();
            expect(delegated.delegation.childWorkId).toBe(sessionId);
            expect(delegated.delegation.reviewState).toBe('not_requested');

            // worker Session 可运行：首条 prompt 投进了它的房间（chat.history 能读到）；
            // 不进侧栏（chat.list 没有它）
            interface HistoryOut {
                items: Array<{ data?: { text?: string }; author?: { role?: string } }>;
            }
            const deadline = Date.now() + 3_000;
            let history: HistoryOut = { items: [] };
            for (;;) {
                history = await binding.invoke<unknown, HistoryOut>('diy.chat.history', {
                    input: { id: sessionId, limit: 50 },
                });
                if (history.items.some((item) => (item.data?.text ?? '').includes('请做这件事并在完成后回报'))) break;
                if (Date.now() > deadline) break;
                await new Promise((resolve) => setTimeout(resolve, 30));
            }
            expect(history.items.some((item) => (item.data?.text ?? '').includes('请做这件事并在完成后回报'))).toBe(
                true,
            );
            const chats = await binding.invoke<unknown, Array<Record<string, unknown>>>('diy.chat.list', { input: {} });
            expect(chats.find((row) => row['id'] === sessionId)).toBeUndefined();

            // worker 回报（childWorkId = 自己的 sessionId）→ 父 inbox / pending 收到
            const review = await binding.invoke<unknown, { event: { eventId: string } }>('diy.delegation.report', {
                input: { childWorkId: sessionId, kind: 'review-request', artifactVersion: 1 },
            });
            const pending = await binding.invoke<
                unknown,
                { items: Array<{ delegation: { id: string }; nextActions: string[] }> }
            >('diy.delegation.pending', { input: { parentWorkId } });
            const item = pending.items.find((row) => row.delegation.id === delegated.delegation.id);
            expect(item?.nextActions).toEqual(['approve', 'reject', 'authorizeMerge']);

            // 打回 → worker Session 被叫醒（收到指令消息），租约仍 active（子还在返工）
            await binding.invoke('diy.delegation.reject', {
                input: { delegationId: delegated.delegation.id, actorWorkId: parentWorkId, reason: '再补个测试' },
            });
            const leasesActive = await binding.invoke<
                unknown,
                { leases: Array<{ id: string; status: string; sessionId: string }> }
            >('diy.workerLeases.list', { input: { workId: parentWorkId } });
            expect(leasesActive.leases.find((row) => row.sessionId === sessionId)?.status).toBe('active');

            // 重新请审（v2）→ 父回收 → 委派 settled（收口映射 revoke 租约 + 清父 WorkItem assignee）
            await binding.invoke('diy.delegation.report', {
                input: { childWorkId: sessionId, kind: 'review-request', artifactVersion: 2 },
            });
            const reclaimed = await binding.invoke<
                unknown,
                { event: { kind: string }; delegation: { reviewState: string } }
            >('diy.delegation.reclaim', {
                input: { delegationId: delegated.delegation.id, actorWorkId: parentWorkId },
            });
            expect(reclaimed.event.kind).toBe('reclaimed');
            // pending 未结论就回收 → abandoned
            expect(reclaimed.delegation.reviewState).toBe('abandoned');

            const leasesAfter = await binding.invoke<
                unknown,
                { leases: Array<{ id: string; status: string; sessionId: string }> }
            >('diy.workerLeases.list', { input: { workId: parentWorkId } });
            expect(leasesAfter.leases.find((row) => row.sessionId === sessionId)?.status).toBe('revoked');
            const inspectAfterReclaim = openStore(join(home, 'diy.db'));
            try {
                expect(
                    inspectAfterReclaim.db
                        .prepare("SELECT 1 AS x FROM pragma_table_info('work_items') WHERE name = 'assignee_bot_id'")
                        .get(),
                ).toBeUndefined();
            } finally {
                inspectAfterReclaim.db.close();
            }
            // 回报的事件确实挂在同一个 delegation 上（eventId 幂等）
            expect(review.event.eventId).toBeTruthy();
        } finally {
            transport.close();
        }
    });
});
