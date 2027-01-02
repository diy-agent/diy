// tests/rpc.test.ts —— `/rpc`（WS）上的房间事件流 + 订阅观测。
//
// 只验接线：一条连接 → 订阅房间 → 首帧 ready → 房间事件（cancel 广播 done）能推回来，
// 以及 `streams` 能看见「谁在订什么」。LLM 不参与（发消息会真跑模型）。

import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
                { input: { projectId: 'proj:diy', title: 'RPC 任务', workItems: [{ workitem: '做 RPC 任务', priority: 'P2' }] } },
            );
            expect(created.id).toMatch(/^[0-9a-f-]{36}$/);
            expect(created.number).toBeGreaterThan(0);
            expect(created.taskDir).toMatch(/tasks\/\d{4}-\d{2}-\d{2}\//);
            // 2026-12-31 Work #311：入库必设优先级 —— 建 Work 时每条 WorkItem 的 priority 落库
            const createdBoard = await binding.invoke<unknown, WorkItemBoard>('diy.workItems.list', {
                input: { id: created.id },
            });
            expect(createdBoard.rows[0]?.priority).toBe('P2');
            // 不合规新建（没带 priority）→ 协议层直接拒
            await expect(
                binding.invoke('diy.works.create', {
                    input: { projectId: 'proj:diy', title: '缺优先级', workItems: ['没带优先级'] },
                }),
            ).rejects.toThrow();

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

            // 需求收纳台账（Work #274 u1）：按约定扫 <repo>.worktrees/<号>-* 并归到 Work 行
            const ledgerProject = await binding.invoke<unknown, { id: string }>('diy.projects.create', {
                input: { name: 'ledger-smoke', dir: join(home, 'ledger-proj') },
            });
            const ledgerWork = await binding.invoke<unknown, { id: string; number: number }>('diy.works.create', {
                input: {
                    projectId: ledgerProject.id,
                    title: '台账冒烟',
                    workItems: [{ workitem: '一条需求', priority: 'P2' }],
                },
            });
            // 新命名（<projectname>-<Work 号>-<主题>）与旧命名存一份都要被汇总
            mkdirSync(join(home, 'ledger-proj.worktrees', `ledger-smoke-${String(ledgerWork.number)}-new`), {
                recursive: true,
            });
            mkdirSync(join(home, 'ledger-proj.worktrees', `${String(ledgerWork.number)}-old`), { recursive: true });
            const ledger = await binding.invoke<
                unknown,
                {
                    rows: Array<{
                        number: number;
                        workItems: Array<{ workitem: string }>;
                        worktrees: Array<{ name: string }>;
                    }>;
                }
            >('diy.works.ledger', { input: { projectId: ledgerProject.id } });
            const ledgerRow = ledger.rows.find((row) => row.number === ledgerWork.number);
            expect(ledgerRow?.workItems.map((item) => item.workitem)).toEqual(['一条需求']);
            expect(ledgerRow?.worktrees.map((wt) => wt.name)).toEqual(
                expect.arrayContaining([`ledger-smoke-${String(ledgerWork.number)}-new`, `${String(ledgerWork.number)}-old`]),
            );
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
                input: { id: 'task:t-001' },
            }, { header: { actor: { kind: 'human' } } });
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
                    input: { id: 'task:t-001' },
                }, { header: { actor: { kind: 'human' } } }),
            ).rejects.toThrow(/open/);

            // Work 级打回：done 条目回 open（原因写 journal）
            const rejected = await binding.invoke<unknown, { ok: boolean; status: string }>('diy.works.reject', {
                input: { id: 'task:t-001', reason: '口径不对' },
            }, { header: { actor: { kind: 'human' } } });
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
                input: { id: 'task:t-001' },
            }, { header: { actor: { kind: 'human' } } });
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

    it('workItems.move：跨 Work 移动（目标重新分配号；正文 / 优先级带走；同 Work 拒）', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const seed = openStore(join(home, 'diy.db'));
            let itemId = '';
            try {
                itemId = seed.saveWorkItem({
                    workId: 'task:t-001',
                    workitem: '零碎需求',
                    status: 'open',
                    priority: 'P1',
                }).id;
                seed.attachArtifact('task:t-001', {
                    url: 'https://example.com/moved',
                    kind: 'link',
                    workItemId: itemId,
                });
            } finally {
                seed.db.close();
            }
            const created = await binding.invoke<unknown, { id: string }>('diy.works.create', {
                input: {
                    projectId: 'proj:diy',
                    title: '归并目标 Work',
                    workItems: [{ workitem: '已有条目', priority: 'P2' }],
                },
            });
            const moved = await binding.invoke<
                unknown,
                { ok: boolean; item: { id: string; number: number; workitem: string; priority: string } }
            >('diy.workItems.move', {
                input: { id: 'task:t-001', workItemId: itemId, toWorkId: created.id },
            });
            expect(moved.ok).toBe(true);
            expect(moved.item).toMatchObject({ workitem: '零碎需求', priority: 'P1', number: 2 });
            const src = await binding.invoke<unknown, WorkItemBoard>('diy.workItems.list', {
                input: { id: 'task:t-001' },
            });
            expect(src.rows.some((row) => row.id === itemId)).toBe(false);
            const dst = await binding.invoke<unknown, WorkItemBoard>('diy.workItems.list', {
                input: { id: created.id },
            });
            expect(dst.rows.map((row) => row.workitem)).toEqual(['已有条目', '零碎需求']);
            expect(dst.priority).toBe('P1');
            // 挂在 WorkItem 名下的产物跟着搬到目标 Work + 新 id
            const movedArtifacts = await binding.invoke<unknown, { rows: Array<{ url: string }> }>(
                'diy.workItems.artifacts',
                { input: { id: created.id, workItemId: moved.item.id } },
            );
            expect(movedArtifacts.rows.some((row) => row.url === 'https://example.com/moved')).toBe(true);
            await expect(
                binding.invoke('diy.workItems.move', {
                    input: { id: created.id, workItemId: moved.item.id, toWorkId: created.id },
                }),
            ).rejects.toThrow();
            // 目标是已归档的 Work → 拒
            const closedTarget = await binding.invoke<unknown, { id: string }>('diy.works.create', {
                input: {
                    projectId: 'proj:diy',
                    title: '归档目标',
                    workItems: [{ workitem: '归档目标条目', priority: 'P2' }],
                },
            });
            await binding.invoke('diy.works.update', { input: { id: closedTarget.id, status: 'closed' } });
            await expect(
                binding.invoke('diy.workItems.move', {
                    input: { id: created.id, workItemId: moved.item.id, toWorkId: closedTarget.id },
                }),
            ).rejects.toThrow(/已归档/);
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

    it('在办执行者判据（v3 派生）：review_state=pending 挡验收；打回后不挡验收（归档触发执行者回 owner）', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const seed = openStore(join(home, 'diy.db'));
            try {
                seed.saveWorkItem({ workId: 'task:t-001', workitem: '待验收条目', status: 'done' });
            } finally {
                seed.db.close();
            }
            const spawned = await binding.invoke<unknown, { work: { id: string }; worker: { sessionId: string } }>(
                'diy.works.spawn',
                {
                    input: { workId: 'task:t-001', requestId: 'accept-gate-1', prompt: '做这件事', autoStart: false },
                },
            );
            expect(spawned.work.id).toBe(spawned.worker.sessionId);

            // 请审 → review_state=pending = 在办（Work open 且 review_state=pending）→ 挡验收
            await binding.invoke('diy.works.report', {
                input: { workId: 'task:t-001', kind: 'review-request', artifactVersion: 1 },
            });
            const listed = await binding.invoke<
                unknown,
                { workers: Array<{ botId: string; kind: string; sessionId: string | null; workerBotId: string | null }> }
            >('diy.works.worker.list', { input: { workId: 'task:t-001' } });
            expect(listed.workers[0]).toMatchObject({
                kind: 'worker',
                sessionId: spawned.worker.sessionId,
            });
            await expect(
                binding.invoke('diy.works.accept', {
                    input: { id: 'task:t-001' },
                }, { header: { actor: { kind: 'human' } } }),
            ).rejects.toThrow(/在办/);

            // 父复核打回 → review_state=rejected（不在办）→ 验收可过
            await binding.invoke('diy.works.reviewReject', {
                input: { workId: 'task:t-001', reason: '改一下' },
            });
            const accepted = await binding.invoke<unknown, { ok: boolean; status: string }>('diy.works.accept', {
                input: { id: 'task:t-001' },
            }, { header: { actor: { kind: 'human' } } });
            expect(accepted).toMatchObject({ ok: true, status: 'closed' });

            // Work 归档触发换执行者：执行者回 owner（清 worker 列；fencing token +1）
            const inspect = openStore(join(home, 'diy.db'));
            try {
                expect(inspect.workOf('task:t-001')).toMatchObject({
                    workerBotId: null,
                    fencingToken: 2,
                });
                expect(inspect.executorOfWork('task:t-001')).toMatchObject({ kind: 'owner', sessionId: null });
            } finally {
                inspect.db.close();
            }
            const events = await binding.invoke<unknown, { events: Array<{ kind: string; data: Record<string, unknown> | null }> }>(
                'diy.works.events',
                { input: { id: 'task:t-001' } },
            );
            const executorEvents = events.events.filter((event) => event.kind === 'executor_changed');
            expect(executorEvents.length).toBeGreaterThanOrEqual(2);
            expect(executorEvents.at(-1)?.data).toMatchObject({ toKind: 'owner' });
            expect(String(executorEvents.at(-1)?.data?.['reason'] ?? '')).toContain('Work 归档');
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
                input: { id: 'task:t-001', reason: '文件名不对' },
            }, { header: { actor: { kind: 'human' } } });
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
                input: {
                    projectId: 'proj:diy',
                    title: '验收广播测试',
                    workItems: [{ workitem: '验收广播条目', priority: 'P2' }],
                },
            });
            await waitFor(() => events.some((event) => event.kind === 'ledger.changed'));

            // 建 Work 时带的那条 WorkItem 标 done（直接落库绕过模型）→ 可验收
            const seed = openStore(join(home, 'diy.db'));
            try {
                const item = seed.listWorkItems(created.id)[0];
                if (item === undefined) throw new Error('建 Work 时没建出 WorkItem');
                seed.saveWorkItem({ workId: created.id, id: item.id, workitem: item.workitem, status: 'done' });
            } finally {
                seed.db.close();
            }
            const before = events.filter((event) => event.kind === 'ledger.changed').length;
            const accepted = await binding.invoke<unknown, { ok: boolean; status: string }>('diy.works.accept', {
                input: { id: created.id },
            }, { header: { actor: { kind: 'human' } } });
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

    it('store 写钩子（WorkItem / worker / 评审 / flow）都广播到所属项目房 ledger.changed（2026-12-30）', async () => {
        const hub = new StreamHub({ rpcUrl, timeoutMs: 2_000 });
        const events: Array<{ kind?: string }> = [];
        const off = hub.subscribe('chat:proj:diy', (event) => events.push(event as { kind?: string }));
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        const ledgerCount = (): number => events.filter((event) => event.kind === 'ledger.changed').length;
        try {
            await waitFor(() => events.some((event) => event.kind === 'ready'));

            // ① 写 WorkItem（store 写钩子 onLedgerChange(workId)）：只报 workId，服务端要补投到所属项目房
            const seed = openStore(join(home, 'diy.db'));
            let wid = '';
            try {
                wid = seed.saveWorkItem({ workId: 'task:t-001', workitem: '项目房广播测试条目', status: 'open' }).id;
            } finally {
                seed.db.close();
            }
            const beforeItem = ledgerCount();
            await binding.invoke('diy.workItems.setWorkItem', {
                input: { id: 'task:t-001', workItemId: wid, workitem: '项目房广播测试条目改' },
            });
            await waitFor(() => ledgerCount() > beforeItem);

            // ② 评审事件（appendWorkEvent 同事务改 review_state，之前完全不广播）
            await binding.invoke('diy.works.spawn', {
                input: { workId: 'task:t-001', requestId: 'broadcast-r1', prompt: '做', autoStart: false },
            });
            const beforeReview = ledgerCount();
            await binding.invoke('diy.works.report', {
                input: { workId: 'task:t-001', kind: 'review-request', artifactVersion: 1 },
            });
            await waitFor(() => ledgerCount() > beforeReview);

            // ③ flow 游标动作（moveWorkFlow 改 flow_current，之前不广播）
            await binding.invoke('diy.works.update', { input: { id: 'task:t-001', flowId: 'normal' } });
            await binding.invoke('diy.flows.assess', {
                input: { id: 'task:t-001', to: 'accept' },
            }, { header: { actor: { kind: 'human' } } });
            const beforeFlow = ledgerCount();
            await binding.invoke('diy.flows.advance', { input: { id: 'task:t-001' } }, { header: { actor: { kind: 'human' } } });
            await waitFor(() => ledgerCount() > beforeFlow);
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

describe('works.spawn：给 Work 派执行者（worker；Work #281：1:1）', () => {
    it('spawn 建 worker bot + Session 写进 Work 执行者列；不建子 Work；删 Work 连 worker 一起清', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const created = await binding.invoke<unknown, { id: string }>('diy.works.create', {
                input: {
                    title: 'spawn 任务',
                    projectId: 'proj:diy',
                    workItems: [{ workitem: '做 spawn 任务', priority: 'P2' }],
                },
            });
            const spawned = await binding.invoke<
                unknown,
                { work: { id: string; type: string; title: string }; worker: { sessionId: string; workerBotId: string }; created: boolean }
            >('diy.works.spawn', {
                input: { workId: created.id, title: '子任务', prompt: '做这件事', autoStart: false },
            });
            expect(spawned.created).toBe(true);
            expect(spawned.work.type).toBe('worker');
            expect(spawned.work.title).toBe('spawn 任务');
            const sessionId = spawned.worker.sessionId;
            expect(sessionId).not.toBe(created.id);
            expect(spawned.work.id).toBe(sessionId);

            const inspect = openStore(join(home, 'diy.db'));
            let workerBotId = '';
            try {
                expect(inspect.workOf(sessionId)).toBeUndefined();
                expect(inspect.listWorkItems(sessionId)).toEqual([]);
                const workRow = inspect.workOf(created.id);
                expect(workRow).toMatchObject({
                    fencingToken: 1,
                });
                const worker = inspect.executorOfWork(created.id);
                expect(worker).toMatchObject({ workId: created.id, sessionId, kind: 'worker' });
                workerBotId = worker?.workerBotId ?? '';
                // worker_session_id 列已删（迁移 165）：session 由 worker bot 反查（domain_id）
                expect(inspect.sessionOfBot(workerBotId)).toBe(sessionId);
                const parentBotId = inspect.listBots().find((bot) => bot.domainId === 'proj:diy')?.id;
                const botRow = inspect.db
                    .prepare('SELECT type, parent_bot_id, domain_id FROM agent_bots WHERE id = ?')
                    .get(workerBotId) as Record<string, unknown>;
                expect(botRow).toEqual({ type: 'worker', parent_bot_id: parentBotId, domain_id: sessionId });
            } finally {
                inspect.db.close();
            }

            // worker Session 不进侧栏（chat.list 没有它）
            const listChats = () =>
                binding.invoke<unknown, Array<Record<string, unknown>>>('diy.chat.list', { input: {} });
            expect((await listChats()).find((row) => row['id'] === sessionId)).toBeUndefined();

            // 删 Work → worker bot / 会话 / work_events 一起清（不留孤儿）
            await binding.invoke('diy.works.remove', { input: { id: created.id } });
            const after = openStore(join(home, 'diy.db'));
            try {
                expect(after.executorOfWork(created.id)).toBeUndefined();
                expect(after.db.prepare('SELECT 1 AS x FROM agent_bots WHERE id = ?').get(workerBotId)).toBeUndefined();
                expect(after.listWorkEvents(created.id)).toEqual([]);
            } finally {
                after.db.close();
            }
        } finally {
            transport.close();
        }
    });

    it('同一 workId + requestId 再 spawn 幂等（不建第二个执行者）', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const created = await binding.invoke<unknown, { id: string }>('diy.works.create', {
                input: {
                    title: '幂等 spawn',
                    projectId: 'proj:diy',
                    workItems: [{ workitem: '做幂等 spawn', priority: 'P2' }],
                },
            });
            const first = await binding.invoke<unknown, { worker: { workerBotId: string }; created: boolean }>(
                'diy.works.spawn',
                { input: { workId: created.id, requestId: 'spawn-r1', prompt: 'p', autoStart: false } },
            );
            const second = await binding.invoke<unknown, { worker: { workerBotId: string }; created: boolean }>(
                'diy.works.spawn',
                { input: { workId: created.id, requestId: 'spawn-r1', prompt: 'p', autoStart: false } },
            );
            expect(first.created).toBe(true);
            expect(second.created).toBe(false);
            expect(second.worker.workerBotId).toBe(first.worker.workerBotId);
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
                input: { id: 'task:t-001', flowId: 'normal' },
            });
            expect(enabled.flowCurrent).toBe('__assess__');
            expect(await currentOf()).toBe('__assess__');

            // 评估选回「接单」阶段
            const assessed = await binding.invoke<
                unknown,
                { work: { flowCurrent?: string | null; flowView?: { current: string | null } } }
            >('diy.flows.assess', { input: { id: 'task:t-001', to: 'accept' } }, { header: { actor: { kind: 'human' } } });
            expect(assessed.work.flowView?.current).toBe('accept');
            expect(await currentOf()).toBe('accept');

            // 推进到下一阶段（work）
            const advanced = await binding.invoke<unknown, { work: { flowCurrent?: string | null } }>(
                'diy.flows.advance',
                { input: { id: 'task:t-001' } }, { header: { actor: { kind: 'human' } } });
            expect(advanced.work.flowCurrent).toBe('work');

            // 关闭工作 → 再启用：又置待评估
            await binding.invoke('diy.works.update', { input: { id: 'task:t-001', flowId: null } });
            await binding.invoke('diy.works.update', { input: { id: 'task:t-001', flowId: 'normal' } });
            expect(await currentOf()).toBe('__assess__');

            // worker 会话投影不继承父 flowId（worker 只是这个 Work 的执行者会话）
            const spawned = await binding.invoke<unknown, { work: { id: string; flowId?: string | null } }>(
                'diy.works.spawn',
                {
                    input: {
                        workId: 'task:t-001',
                        title: 'worker：不继承工作流',
                        workItems: ['子WorkItem'],
                        autoStart: false,
                    },
                },
            );
            expect(spawned.work.flowId ?? null).toBeNull();

            // data.flowId 不能绕过顶层校验
            const bypassed = await binding.invoke<unknown, { flowId?: string | null }>('diy.works.update', {
                input: { id: 'task:t-001', data: { flowId: 'not-a-flow' } },
            });
            expect(bypassed.flowId).toBe('normal');
        } finally {
            transport.close();
        }
    });

    it('改模板：当前阶段还在 → 保留游标；当前阶段被删 → 待评估', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            await binding.invoke('diy.works.update', { input: { id: 'task:t-001', flowId: 'normal' } });
            await binding.invoke('diy.flows.assess', {
                input: { id: 'task:t-001', to: 'accept' },
            }, { header: { actor: { kind: 'human' } } });
            const currentOf = async (): Promise<string | null | undefined> => {
                const { works: list } = await binding.invoke<unknown, { works: Array<Record<string, unknown>> }>(
                    'diy.works.list',
                    { input: {} },
                );
                return list.find((item) => item['id'] === 'task:t-001')?.['flowCurrent'] as string | null | undefined;
            };
            expect(await currentOf()).toBe('accept');

            const baseSteps = [
                { id: 'accept', title: '接单' },
                { id: 'work', title: '做事' },
                { id: 'wrap', title: '收尾' },
            ];
            await binding.invoke('diy.flows.saveFlow', {
                input: { id: 'normal', name: '普通工作', steps: [...baseSteps, { id: 'extra', title: '附加' }] },
            });
            expect(await currentOf()).toBe('accept');

            // 把当前阶段 accept 删掉 → 待评估
            await binding.invoke('diy.flows.saveFlow', {
                input: { id: 'normal', name: '普通工作', steps: baseSteps.slice(1) },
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
            await binding.invoke('diy.works.update', { input: { id: 'task:t-001', flowId: 'normal' } });
            await binding.invoke('diy.flows.assess', {
                input: { id: 'task:t-001', to: 'accept' },
            }, { header: { actor: { kind: 'human' } } });
            const advanced = await binding.invoke<unknown, { ok: boolean; work: { flowCurrent?: string | null } }>(
                'diy.flows.advance',
                { input: { id: 'task:t-001' } }, { header: { actor: { kind: 'human' } } });
            expect(advanced.work.flowCurrent).toBe('work');
            const skipped = await binding.invoke<unknown, { ok: boolean; work: { flowCurrent?: string | null } }>(
                'diy.flows.skip',
                { input: { id: 'task:t-001' } }, { header: { actor: { kind: 'human' } } });
            expect(skipped.work.flowCurrent).toBe('wrap');
            const rejected = await binding.invoke<unknown, { ok: boolean; work: { flowCurrent?: string | null } }>(
                'diy.flows.reject',
                { input: { id: 'task:t-001', to: 'accept', reason: '回炉' } }, { header: { actor: { kind: 'human' } } });
            expect(rejected.work.flowCurrent).toBe('accept');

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
            await binding.invoke('diy.flows.archiveFlow', { input: { id: 'normal' } });
            await expect(
                binding.invoke('diy.works.update', { input: { id: 'task:t-001', flowId: 'normal' } }),
            ).rejects.toThrow('已归档');

            // 取消归档后：流回到可选（archived 真被摘掉，不是仍标已归档）
            const restored = await binding.invoke<unknown, { flows: Array<{ id: string; archived?: boolean }> }>(
                'diy.flows.unarchiveFlow',
                { input: { id: 'normal' } },
            );
            expect(restored.flows.find((flow) => flow.id === 'normal')?.archived).toBeUndefined();
            const work = await binding.invoke<unknown, { flowId?: string | null }>('diy.works.update', {
                input: { id: 'task:t-001', flowId: 'normal' },
            });
            expect(work.flowId).toBe('normal');
        } finally {
            transport.close();
        }
    });

    it('#352 u7 RPC 接线：saveFlow 透传 desc / saveSpec 透传 types / works.update 接 type（切 flow + 游标重置首步）', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const steps = [
                { id: 'accept', title: '接单' },
                { id: 'work', title: '做事' },
                { id: 'wrap', title: '收尾' },
            ];
            // flows.saveFlow 透传 desc
            const withDesc = await binding.invoke<unknown, { flows: Array<{ id: string; desc?: string }> }>(
                'diy.flows.saveFlow',
                { input: { id: 'normal', name: '普通工作', desc: '先看 /skill:dev-flow-index', steps } },
            );
            expect(withDesc.flows.find((flow) => flow.id === 'normal')?.desc).toBe('先看 /skill:dev-flow-index');
            // 不给 desc = 沿用已有（不清掉）
            const kept = await binding.invoke<unknown, { flows: Array<{ id: string; desc?: string }> }>(
                'diy.flows.saveFlow',
                { input: { id: 'normal', name: '普通工作', steps } },
            );
            expect(kept.flows.find((flow) => flow.id === 'normal')?.desc).toBe('先看 /skill:dev-flow-index');

            // flows.saveSpec 透传 types（多 type 可指同一 flow）
            const savedSpec = await binding.invoke<
                unknown,
                { specs: Array<{ id: string; types?: Array<{ id: string; name: string; flowId: string }> }> }
            >('diy.flows.saveSpec', {
                input: {
                    id: 'default',
                    name: '默认规范',
                    flows: ['normal'],
                    types: [
                        { id: 'normal', name: '普通工作', flowId: 'normal' },
                        { id: 'side', name: '支线', flowId: 'normal' },
                    ],
                },
            });
            expect(savedSpec.specs.find((spec) => spec.id === 'default')?.types).toEqual([
                { id: 'normal', name: '普通工作', flowId: 'normal' },
                { id: 'side', name: '支线', flowId: 'normal' },
            ]);

            // works.update 接 type：先走一步再换 type → flow 切到 type 的 flow 且游标重置到首步
            await binding.invoke('diy.works.update', { input: { id: 'task:t-001', flowId: 'normal' } });
            await binding.invoke(
                'diy.flows.assess',
                { input: { id: 'task:t-001', to: 'work' } },
                { header: { actor: { kind: 'human' } } },
            );
            const switched = await binding.invoke<
                unknown,
                { typeId?: string; flowId?: string | null; flowCurrent?: string | null }
            >('diy.works.update', { input: { id: 'task:t-001', type: 'side' } });
            expect(switched.typeId).toBe('side');
            expect(switched.flowId).toBe('normal');
            expect(switched.flowCurrent).toBe('accept');

            // data.type 不能绕过顶层校验（不掉 typeId）
            const bypassed = await binding.invoke<unknown, { typeId?: string }>('diy.works.update', {
                input: { id: 'task:t-001', data: { type: 'nope' } },
            });
            expect(bypassed.typeId).toBe('side');
            // type 与 flowId 不能同时给
            await expect(
                binding.invoke('diy.works.update', { input: { id: 'task:t-001', type: 'normal', flowId: 'normal' } }),
            ).rejects.toThrow('不能同时给');
            // 不存在的 type 拒切
            await expect(
                binding.invoke('diy.works.update', { input: { id: 'task:t-001', type: 'nope' } }),
            ).rejects.toThrow('没有工作类型');
        } finally {
            transport.close();
        }
    });

    it('#354 u2/u3 RPC 接线：works.create 带 type 一步挂 flow；flows.advance / skip 带 reason 写进事件', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            // 工作规范里挂一个 type（types: normal → flow normal）
            await binding.invoke('diy.flows.saveSpec', {
                input: {
                    id: 'default',
                    name: '默认规范',
                    flows: ['normal'],
                    types: [{ id: 'normal', name: '普通工作', flowId: 'normal' }],
                },
            });
            // u2：建 Work 一步带 type → typeId / flowId / 游标置首步
            const created = await binding.invoke<
                unknown,
                { id: string; typeId?: string; flowId?: string | null; flowCurrent?: string | null }
            >('diy.works.create', {
                input: {
                    projectId: 'proj:diy',
                    title: '建完就挂 type',
                    type: 'normal',
                    workItems: [{ workitem: '做这件事', priority: 'P2' }],
                },
            });
            expect(created.typeId).toBe('normal');
            expect(created.flowId).toBe('normal');
            expect(created.flowCurrent).toBe('accept');

            // 规范里没有这个 type → 拒
            await expect(
                binding.invoke('diy.works.create', {
                    input: {
                        projectId: 'proj:diy',
                        title: '坏 type',
                        type: 'nope',
                        workItems: [{ workitem: '做这件事', priority: 'P2' }],
                    },
                }),
            ).rejects.toThrow('没有工作类型');

            // u3：advance / skip 带 reason → 写进 work_flow_events.reason
            await binding.invoke(
                'diy.flows.advance',
                { input: { id: created.id, reason: '这一步做完了' } },
                { header: { actor: { kind: 'human' } } },
            );
            await binding.invoke(
                'diy.flows.skip',
                { input: { id: created.id, reason: '这步不需要' } },
                { header: { actor: { kind: 'human' } } },
            );
            const events = await binding.invoke<unknown, { events: Array<{ kind: string; reason?: string }> }>(
                'diy.flows.events',
                { input: { id: created.id } },
            );
            expect(events.events.find((event) => event.kind === 'advance')?.reason).toBe('这一步做完了');
            expect(events.events.find((event) => event.kind === 'skip')?.reason).toBe('这步不需要');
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

describe('压缩配置 RPC（compact.get / compact.save；Work #350：4 字段 + compact.yaml）', () => {
    type CompactSettings = DiyConfig['compact'];

    it('get 返回缺省全部字段；save 落 <home>/bot/compact/compact.yaml + **就地**改 config.compact（热生效）', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const defaults = await binding.invoke<unknown, CompactSettings>('diy.compact.get', { input: {} });
            expect(defaults.strategy).toBe('recall');
            expect(defaults.ceilingRatio).toBe(0.9);
            expect(defaults.keepTurns).toBe(0);
            expect(defaults.cacheTtlFallbackMs).toBe(24 * 60 * 60_000);

            const saved = await binding.invoke<unknown, CompactSettings>('diy.compact.save', {
                input: { strategy: 'summary', ceilingRatio: 0.8, keepTurns: 2, cacheTtlFallbackMs: 2 * 60 * 60_000 },
            });
            expect(saved.strategy).toBe('summary');
            expect(saved.ceilingRatio).toBe(0.8);
            expect(saved.keepTurns).toBe(2);
            expect(saved.cacheTtlFallbackMs).toBe(2 * 60 * 60_000);
            // 落盘：<home>/bot/compact/compact.yaml
            const yaml = readFileSync(join(home, 'bot/compact/compact.yaml'), 'utf8');
            expect(yaml).toContain('strategy: summary');
            expect(yaml).toContain('ceilingRatio: 0.8');
            expect(yaml).toContain('keepTurns: 2');
            expect(yaml).toContain('cacheTtlFallbackMs: 7200000');
            // **同一对象**被就地改写（不换引用）：已建好的房间读的是同一个 config.compact
            expect(config.compact.strategy).toBe('summary');
            expect(config.compact.ceilingRatio).toBe(0.8);
            expect(config.compact.keepTurns).toBe(2);

            // 只改一项不覆盖另一项；null = 该项复位（keepTurns → 0）
            const resetKeep = await binding.invoke<unknown, CompactSettings>('diy.compact.save', {
                input: { keepTurns: null },
            });
            expect(resetKeep.keepTurns).toBe(0);
            expect(resetKeep.ceilingRatio).toBe(0.8);
            expect(config.compact.keepTurns).toBe(0);

            // 非法值被拒（旧词汇 fold 不兼容）、不改内存值
            await expect(
                binding.invoke('diy.compact.save', { input: { strategy: 'fold' } }),
            ).rejects.toThrow();
            expect(config.compact.strategy).toBe('summary');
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
            >('diy.compact.ui.contextPanel', { input: { id: 'proj:diy', strategy: 'summary', useCached: false } });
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

describe('Work 评审闭环（works.report / reviewApprove / reviewReject / reviewAuthorizeMerge / reviewReclaim）', () => {
    it('请审 → inbox/pending → 打回 → 重新请审 → 通过 → 授权合入防重 → merged → 收敛', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const created = await binding.invoke<unknown, { id: string }>('diy.works.create', {
                input: {
                    title: '评审闭环',
                    projectId: 'proj:diy',
                    workItems: [{ workitem: '走评审闭环', priority: 'P2' }],
                },
            });
            const workId = created.id;
            await binding.invoke('diy.works.spawn', {
                input: { workId, requestId: 'review-1', prompt: '做', autoStart: false },
            });

            // 请审
            const reported = await binding.invoke<unknown, { created: boolean; event: { kind: string; seq: number } }>(
                'diy.works.report',
                { input: { workId, kind: 'review-request', artifactVersion: 1 } },
            );
            expect(reported.created).toBe(true);
            expect(reported.event.kind).toBe('review-request');

            const inbox = await binding.invoke<unknown, { events: Array<{ kind: string }> }>('diy.works.reviewInbox', {
                input: { workId },
            });
            expect(inbox.events.map((event) => event.kind)).toEqual(['review-request']);

            const pending = await binding.invoke<
                unknown,
                { items: Array<{ nextActions: string[]; artifactVersion: number }> }
            >('diy.works.reviewPending', { input: { workId } });
            expect(pending.items[0]?.nextActions).toEqual(['approve', 'reject', 'authorizeMerge']);
            expect(pending.items[0]?.artifactVersion).toBe(1);

            // 打回（reason 必填）
            const rejected = await binding.invoke<unknown, { created: boolean; work: { reviewState: string } }>(
                'diy.works.reviewReject',
                { input: { workId, reason: '改一下' } },
            );
            expect(rejected.work.reviewState).toBe('rejected');

            // 重新请审 v2；旧版本审核判 stale
            await binding.invoke('diy.works.report', {
                input: { workId, kind: 'review-request', artifactVersion: 2 },
            });
            await expect(
                binding.invoke('diy.works.reviewApprove', { input: { workId, artifactVersion: 1 } }),
            ).rejects.toThrow(/stale|过期/);

            const approved = await binding.invoke<unknown, { created: boolean; work: { reviewState: string } }>(
                'diy.works.reviewApprove',
                { input: { workId, artifactVersion: 2 } },
            );
            expect(approved.work.reviewState).toBe('approved');

            // 授权合入：同 attempt + 版本只一次（重复调用幂等）
            const auth1 = await binding.invoke<unknown, { created: boolean }>('diy.works.reviewAuthorizeMerge', {
                input: { workId, artifactVersion: 2 },
            });
            const auth2 = await binding.invoke<unknown, { created: boolean }>('diy.works.reviewAuthorizeMerge', {
                input: { workId, artifactVersion: 2 },
            });
            expect(auth1.created).toBe(true);
            expect(auth2.created).toBe(false);

            // 合入回执 → merged（终态）；执行者仍是这个 worker（v3 没有 release 状态机）
            const merged = await binding.invoke<unknown, { work: { reviewState: string } }>(
                'diy.works.report',
                { input: { workId, kind: 'merged', artifactVersion: 2 } },
            );
            expect(merged.work.reviewState).toBe('merged');
            const afterMerge = await binding.invoke<unknown, { workers: Array<{ kind: string }> }>(
                'diy.works.worker.list',
                { input: { workId } },
            );
            expect(afterMerge.workers[0]).toMatchObject({ kind: 'worker' });

            // 全部事件留痕（works.events 统一读口：executor_changed + 评审事件）
            const all = await binding.invoke<unknown, { events: Array<{ kind: string }> }>('diy.works.events', {
                input: { id: workId },
            });
            const kinds = all.events.map((event) => event.kind);
            expect(kinds).toContain('executor_changed');
            expect(kinds).toContain('review-request');
            expect(kinds).toContain('reject');
            expect(kinds).toContain('review-approved');
            expect(kinds).toContain('merge-authorized');
            expect(kinds).toContain('merged');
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
                input: { id: 'task:t-001', flowId: 'normal', approvalMode: 'human' },
            });
            await binding.invoke('diy.flows.assess', {
                input: { id: 'task:t-001', to: 'accept' },
            }, { header: { actor: { kind: 'human' } } });
            await binding.invoke('diy.flows.advance', {
                input: { id: 'task:t-001' },
            }, { header: { actor: { kind: 'bot', id: 'bot-x' } } });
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
            for (let i = 0; i < 2; i += 1) {
                await binding.invoke('diy.flows.advance', {
                    input: { id: 'task:t-001' },
                }, { header: { actor: { kind: 'human' } } });
            }
            // 人参与挡：bot actor 验收 / 打回都被拒
            await expect(
                binding.invoke('diy.works.accept', {
                    input: { id: 'task:t-001' },
                }, { header: { actor: { kind: 'bot', id: 'bot-x' } } }),
            ).rejects.toThrow(/人参与/);
            await expect(
                binding.invoke('diy.works.reject', {
                    input: { id: 'task:t-001', reason: 'bot 不能打回' },
                }, { header: { actor: { kind: 'bot', id: 'bot-x' } } }),
            ).rejects.toThrow(/人参与/);
            // human actor 能过鉴权
            const accepted = await binding.invoke<unknown, { ok: boolean; status: string }>('diy.works.accept', {
                input: { id: 'task:t-001' },
            }, { header: { actor: { kind: 'human', id: '我' } } });
            expect(accepted.status).toBe('closed');
        } finally {
            transport.close();
        }
    });

    it('WorkItem 删除公告写清真实操作者（header 带 bot 身份）；没带 header 记「客户端」', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const created = await binding.invoke<unknown, { id: string }>('diy.works.create', {
                input: {
                    projectId: 'proj:diy',
                    title: '操作者公告测试',
                    workItems: [
                        { workitem: 'bot 删的条目', priority: 'P2' },
                        { workitem: '客户端删的条目', priority: 'P2' },
                    ],
                },
            });
            const board = await binding.invoke<unknown, WorkItemBoard>('diy.workItems.list', {
                input: { id: created.id },
            });
            const [first, second] = board.rows;
            expect(first?.id).toBeTruthy();
            expect(second?.id).toBeTruthy();
            await binding.invoke(
                'diy.workItems.remove',
                { input: { id: created.id, workItemId: first!.id } },
                { header: { actor: { kind: 'bot', id: 'bot-9' } } },
            );
            await binding.invoke('diy.workItems.remove', {
                input: { id: created.id, workItemId: second!.id },
            });
            const seen = openStore(join(home, 'diy.db'));
            try {
                const notices = seen
                    .itemsOf('proj:diy', 0)
                    .map((item) => item.notify)
                    .filter((notify): notify is NonNullable<typeof notify> => notify !== undefined)
                    .map((notify) => notify.text ?? '');
                expect(notices.some((text) => text.includes('bot bot-9') && text.includes('bot 删的条目'))).toBe(
                    true,
                );
                expect(notices.some((text) => text.includes('客户端') && text.includes('客户端删的条目'))).toBe(
                    true,
                );
            } finally {
                seen.db.close();
            }
        } finally {
            transport.close();
        }
    });
});

describe('works.worker.* RPC（v3：assign 换人 / list 派生读模型+activity / write fencing）', () => {
    it('assign → write → 换人（token 2，旧 token 拒）→ list（executor_changed 事件）', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const created = await binding.invoke<unknown, { id: string }>('diy.works.create', {
                input: {
                    title: 'worker RPC 任务',
                    projectId: 'proj:diy',
                    workItems: [{ workitem: '做 worker RPC 任务', priority: 'P2' }],
                },
            });
            const workId = created.id;
            const seed = openStore(join(home, 'diy.db'));
            let workitemId = '';
            try {
                workitemId = seed.saveWorkItem({ workId, workitem: '写交付', status: 'open' }).id;
            } finally {
                seed.db.close();
            }

            // 没派 worker 时 executor = owner（owner 自做，无「未分配」态）
            const initial = await binding.invoke<
                unknown,
                { workers: Array<{ kind: string; botId: string; sessionId: string | null }> }
            >('diy.works.worker.list', { input: { workId } });
            expect(initial.workers).toHaveLength(1);
            expect(initial.workers[0]).toMatchObject({ kind: 'owner', sessionId: null });

            const first = await binding.invoke<unknown, { worker: { workerBotId: string; fencingToken: number; kind: string } }>(
                'diy.works.worker.assign',
                { input: { workId } },
            );
            expect(first.worker.fencingToken).toBe(1);
            expect(first.worker.kind).toBe('worker');

            // fencing 写（当前 token 可写；错 token 拒）
            await binding.invoke('diy.works.worker.write', {
                input: {
                    workId,
                    workitemId,
                    workerBotId: first.worker.workerBotId,
                    token: 1,
                    deliverable: '交付正文',
                },
            });
            await expect(
                binding.invoke('diy.works.worker.write', {
                    input: {
                        workId,
                        workitemId,
                        workerBotId: first.worker.workerBotId,
                        token: 99,
                        deliverable: 'x',
                    },
                }),
            ).rejects.toThrow(/token/);

            // 直接换人（v3：不需要先 release / revoke）→ token 2；旧 token 写被拒
            const second = await binding.invoke<unknown, { worker: { fencingToken: number; workerBotId: string } }>(
                'diy.works.worker.assign',
                { input: { workId, reason: '换一个' } },
            );
            expect(second.worker.fencingToken).toBe(2);
            await expect(
                binding.invoke('diy.works.worker.write', {
                    input: {
                        workId,
                        workitemId,
                        workerBotId: first.worker.workerBotId,
                        token: 1,
                        deliverable: 'x',
                    },
                }),
            ).rejects.toThrow(/持有者|token/);

            // list 显示当前执行者（worker）
            const listed = await binding.invoke<unknown, { workers: Array<{ kind: string; fencingToken: number }> }>(
                'diy.works.worker.list',
                { input: { workId } },
            );
            expect(listed.workers[0]).toMatchObject({ kind: 'worker', fencingToken: 2 });

            // 事件只写 executor_changed（from/to/reason）
            const events = await binding.invoke<unknown, { events: Array<{ kind: string; data: Record<string, unknown> | null }> }>(
                'diy.works.events',
                { input: { id: workId } },
            );
            const changed = events.events.filter((event) => event.kind === 'executor_changed');
            expect(changed).toHaveLength(2);
            expect(changed[1]?.data).toMatchObject({ toKind: 'worker', reason: '换一个' });
            expect(events.events.some((event) => ['worker_assigned', 'worker_released', 'worker_revoked', 'worker_expired'].includes(event.kind))).toBe(false);

            // worker 不能换执行者（caller 取 ctx.actor bot id = worker → 拒）
            await expect(
                binding.invoke(
                    'diy.works.worker.assign',
                    { input: { workId } },
                    { header: { actor: { kind: 'bot', id: second.worker.workerBotId } } },
                ),
            ).rejects.toThrow(/不能派 \/ 换执行者/);
        } finally {
            transport.close();
        }
    });

    it('works.worker.list 带 activity 投影（按 Work 给执行者会话的活动）', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const created = await binding.invoke<unknown, { id: string }>('diy.works.create', {
                input: {
                    title: 'activity 任务',
                    projectId: 'proj:diy',
                    workItems: [{ workitem: '做 activity 任务', priority: 'P2' }],
                },
            });
            await binding.invoke('diy.works.worker.assign', { input: { workId: created.id } });
            const listed = await binding.invoke<
                unknown,
                { workers: unknown[]; activity: Record<string, { running: boolean }> }
            >('diy.works.worker.list', { input: { workId: created.id } });
            expect(listed.workers).toHaveLength(1);
            expect(listed.activity[created.id]).toBeDefined();
            const noActivity = await binding.invoke<unknown, { workers: unknown[]; activity: Record<string, unknown> }>(
                'diy.works.worker.list',
                { input: { workId: created.id, activity: false } },
            );
            expect(noActivity.activity).toEqual({});

            // 已归档（closed）的 Work 不算活动（#309 服务端兜底）：执行者行照样返回，activity 不给
            await binding.invoke('diy.works.update', { input: { id: created.id, status: 'closed' } });
            const closed = await binding.invoke<
                unknown,
                { workers: unknown[]; activity: Record<string, unknown> }
            >('diy.works.worker.list', { input: { workId: created.id } });
            expect(closed.workers).toHaveLength(1);
            expect(closed.activity).toEqual({});
        } finally {
            transport.close();
        }
    });
});

describe('RPC 上下文：身份与来源走 header（Work #336）', () => {
    it('chat.send：human actor + via 落盘；bot actor 以 bot 身份发；没身份 / system 拒', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            // bot actor 用 proj:diy 的 dir bot（每次发送由服务端反查 bot 名字当 label）
            const seed = openStore(join(home, 'diy.db'));
            let projBotId = '';
            try {
                projBotId = seed.listBots().find((item) => item.domainId === 'proj:diy')?.id ?? '';
            } finally {
                seed.db.close();
            }
            expect(projBotId).not.toBe('');
            const botIdentities = await binding.invoke<unknown, Array<{ id: string; name: string }>>(
                'diy.chat.bots',
                { input: {} },
            );
            const projBotName = botIdentities.find((bot) => bot.id === projBotId)?.name ?? '';
            expect(projBotName).not.toBe('');

            // human：via 由 header 带（api，区别于 UI 的 ui）
            await binding.invoke(
                'diy.chat.send',
                { input: { chatId: 'proj:diy', text: '人从 api 说一句' } },
                { header: { actor: { kind: 'human', id: '我' }, via: 'api' } },
            );
            // bot：以来源 bot 身份投递
            await binding.invoke(
                'diy.chat.send',
                { input: { chatId: 'proj:diy', text: 'bot 说一句' } },
                { header: { actor: { kind: 'bot', id: projBotId } } },
            );
            // 没带身份（兜底 client）/ system 都不是发言者 → 拒（不悄悄变成人说的）
            await expect(
                binding.invoke('diy.chat.send', { input: { chatId: 'proj:diy', text: 'x' } }),
            ).rejects.toThrow(/human \/ bot/);
            await expect(
                binding.invoke(
                    'diy.chat.send',
                    { input: { chatId: 'proj:diy', text: 'x' } },
                    { header: { actor: { kind: 'system', id: 'monitor' } } },
                ),
            ).rejects.toThrow(/human \/ bot/);

            const inspect = openStore(join(home, 'diy.db'));
            try {
                const items = inspect.itemsOf('proj:diy', 0).filter((item) => item.type === 'chat');
                const humanItem = items.find((item) => item.data.text === '人从 api 说一句');
                expect(humanItem?.author).toMatchObject({ id: 'human:我', name: '我', role: 'human' });
                expect(humanItem?.source).toEqual({ kind: 'human', id: 'human:我', label: '我', via: 'api' });
                const botItem = items.find((item) => item.data.text === 'bot 说一句');
                expect(botItem?.author).toMatchObject({ role: 'bot', name: projBotName });
                expect(botItem?.source).toEqual({ kind: 'bot', botId: projBotId, label: projBotName });
            } finally {
                inspect.db.close();
            }
        } finally {
            transport.close();
        }
    });

    it('works.spawn / worker.assign：caller 取 ctx.actor（worker 被拒）；parentBotId 缺省由 ctx / owner 推', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const created = await binding.invoke<unknown, { id: string }>('diy.works.create', {
                input: {
                    projectId: 'proj:diy',
                    title: 'ctx 身份',
                    workItems: [{ workitem: '看 caller 与 parent', priority: 'P2' }],
                },
            });
            const workId = created.id;
            const ownerBotId = await (async () => {
                const store = openStore(join(home, 'diy.db'));
                try {
                    return store.listBots().find((item) => item.domainId === 'proj:diy')?.id ?? '';
                } finally {
                    store.db.close();
                }
            })();
            expect(ownerBotId).not.toBe('');

            // spawn 没带 header（client）→ caller 空（不拒）；parent 缺省取 owner
            const first = await binding.invoke<
                unknown,
                { worker: { workerBotId: string; fencingToken: number } }
            >('diy.works.spawn', { input: { workId, autoStart: false } });
            expect(first.worker.fencingToken).toBe(1);

            // worker bot 调 spawn（header actor = worker）→ 拒（caller 取 ctx.actor）
            await expect(
                binding.invoke(
                    'diy.works.spawn',
                    { input: { workId, autoStart: false } },
                    { header: { actor: { kind: 'bot', id: first.worker.workerBotId } } },
                ),
            ).rejects.toThrow(/不能派 \/ 换执行者/);

            // human 调 assign → parentBotId 缺省取 owner
            const byHuman = await binding.invoke<
                unknown,
                { worker: { workerBotId: string; fencingToken: number } }
            >(
                'diy.works.worker.assign',
                { input: { workId, reason: '人换' } },
                { header: { actor: { kind: 'human', id: '我' } } },
            );
            expect(byHuman.worker.fencingToken).toBe(2);

            // bot 调 assign（另一个项目的 dir bot，非 worker）→ parentBotId 缺省取 ctx.actor bot id
            const other = await binding.invoke<unknown, { id: string }>('diy.projects.create', {
                input: { name: 'ctx 别的项目', dir: join(home, 'ctx-other-proj') },
            });
            const otherBotId = await (async () => {
                const store = openStore(join(home, 'diy.db'));
                try {
                    return store.listBots().find((item) => item.domainId === other.id)?.id ?? '';
                } finally {
                    store.db.close();
                }
            })();
            expect(otherBotId).not.toBe('');
            const byBot = await binding.invoke<
                unknown,
                { worker: { workerBotId: string; fencingToken: number } }
            >(
                'diy.works.worker.assign',
                { input: { workId, reason: 'bot 换' } },
                { header: { actor: { kind: 'bot', id: otherBotId } } },
            );
            expect(byBot.worker.fencingToken).toBe(3);

            // 校验 worker bot 的 parent_bot_id（agent_bots）：human → owner；bot → ctx.actor
            const inspect = openStore(join(home, 'diy.db'));
            try {
                const parentOf = (botId: string): unknown =>
                    (inspect.db.prepare('SELECT parent_bot_id FROM agent_bots WHERE id = ?').get(botId) as
                        | Record<string, unknown>
                        | undefined)?.['parent_bot_id'];
                expect(parentOf(first.worker.workerBotId)).toBe(ownerBotId);
                expect(parentOf(byHuman.worker.workerBotId)).toBe(ownerBotId);
                expect(parentOf(byBot.worker.workerBotId)).toBe(otherBotId);
            } finally {
                inspect.db.close();
            }
        } finally {
            transport.close();
        }
    });
});
