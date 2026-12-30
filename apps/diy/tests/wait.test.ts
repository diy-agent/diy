// tests/wait.test.ts —— 通用等待三件套走真 socket 验接线：wait.watch / wait.idle / wait.op。
//
// 核的语义边界在 wait-bus.test.ts 里钉；这里只验：
//   · 变更（房间事件 / 领本）会被发布到总线上，watch 能醒来；
//   · cursor 先拿 → 再发生的变化不会丢；
//   · idle 本来就闲能短路、给了锚点会等变化；
//   · 受理型 RPC 回 opId → wait.op 能等出 done（chat.compact）。

import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ChannelClientBinding } from '@diy-agent/rpc';
import { WsTransport, connectWs } from '@diy-agent/rpc/ws/browser';
import { openStore } from '@diy-agent/entity-runtime';
import { seedSampleChats } from '@diy-agent/diy-maintenance';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createDiyApp, type DiyApp } from '../server/app';
import { resolveConfig } from '@diy-agent/diy-runtime';

const moduleDir = join(import.meta.dirname, '..');

interface WaitEvent {
    cursor: number;
    scope: string;
    kind: string;
    at: number;
}
interface WatchResult {
    cursor: number;
    cursorExpired: boolean;
    timedOut: boolean;
    events: WaitEvent[];
}
interface IdleResult {
    idle: boolean;
    timedOut: boolean;
    reason: string;
    scope: string;
    cursor: number;
    lastSettlement?: Record<string, unknown>;
}
interface CompactResult {
    requestId: string;
    opId: string;
}
interface OpResult {
    opId: string;
    state: string;
    timedOut: boolean;
    result?: Record<string, unknown>;
    error?: string;
}

let home = '';
let app: DiyApp;
let server: Server;
let transport: WsTransport;
let binding: ChannelClientBinding;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'diy-wait-'));
    const fixture = openStore(join(home, 'diy.db'));
    seedSampleChats(fixture);
    fixture.db.close();
    app = await createDiyApp({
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
    transport = new WsTransport(await connectWs(`ws://127.0.0.1:${address.port}/rpc`, { timeoutMs: 2_000 }));
    binding = new ChannelClientBinding(transport);
});

afterEach(async () => {
    transport.close();
    app.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
});

function call<T>(method: string, input: unknown = {}): Promise<T> {
    return binding.invoke<unknown, T>(`diy.${method}`, { input });
}

describe('wait.watch', () => {
    it('不传 sinceCursor = 回当前 cursor；之后房间里的变化能等到（scope 过滤）', async () => {
        const begin = await call<WatchResult>('wait.watch', {});
        expect(begin.cursor).toBeGreaterThanOrEqual(0);
        expect(begin.events).toEqual([]);

        const pending = call<WatchResult>('wait.watch', {
            scopes: ['chat:task:t-001'],
            sinceCursor: begin.cursor,
            timeoutMs: 2_000,
        });
        await sleep(20);
        // 删房间会广播 { kind: 'done' }（不跑模型）
        await call('works.remove', { id: 'task:t-001' });
        const woke = await pending;
        expect(woke.timedOut).toBe(false);
        expect(woke.cursorExpired).toBe(false);
        expect(woke.events.some((event) => event.scope === 'chat:task:t-001' && event.kind === 'done')).toBe(true);
        expect(woke.cursor).toBeGreaterThan(begin.cursor);
    });

    it('先拿 cursor → 变化已发生 → 带 cursor 等立即回（读-等之间不丢事件）', async () => {
        const { cursor } = await call<WatchResult>('wait.watch', {});
        await call('works.remove', { id: 'task:t-001' });
        const got = await call<WatchResult>('wait.watch', {
            scopes: ['chat:task:t-001'],
            sinceCursor: cursor,
            timeoutMs: 1_000,
        });
        expect(got.timedOut).toBe(false);
        expect(got.events.some((event) => event.kind === 'done')).toBe(true);
    });

    it('没变化 → timedOut（不算错）；过期 cursor → cursorExpired', async () => {
        const silent = await call<WatchResult>('wait.watch', {
            scopes: ['chat:不存在的房间'],
            sinceCursor: 0,
            timeoutMs: 40,
        });
        expect(silent.timedOut).toBe(true);
        expect(silent.events).toEqual([]);

        const stale = await call<WatchResult>('wait.watch', { sinceCursor: 999_999 });
        expect(stale.cursorExpired).toBe(true);
    });
});

describe('wait.idle', () => {
    it('本来就闲 → 立即返回 idle（带 scope 与 active 计数）', async () => {
        const result = await call<IdleResult>('wait.idle', {
            scope: 'chat:task:t-001',
            quietMs: 10,
            timeoutMs: 500,
        });
        expect(result.idle).toBe(true);
        expect(result.timedOut).toBe(false);
        expect(result.scope).toBe('chat:task:t-001');
    });

    it('给了 sinceCursor 锚点：没看到变化不判闲（超时）；来了变化再判闲', async () => {
        const { cursor } = await call<WatchResult>('wait.watch', {});
        const anchored = await call<IdleResult>('wait.idle', {
            scope: 'chat:task:t-001',
            quietMs: 10,
            timeoutMs: 80,
            sinceCursor: cursor,
        });
        expect(anchored.timedOut).toBe(true);
        expect(anchored.idle).toBe(false);

        const waiting = call<IdleResult>('wait.idle', {
            scope: 'chat:task:t-001',
            quietMs: 10,
            timeoutMs: 2_000,
            sinceCursor: cursor,
        });
        await sleep(20);
        await call('works.remove', { id: 'task:t-001' });
        const ok = await waiting;
        expect(ok.timedOut).toBe(false);
        expect(ok.idle).toBe(true);
    });

    it('不认识的 scope → 报错（不静默当 global）', async () => {
        await expect(call('wait.idle', { scope: 'nope:1' })).rejects.toThrow(/未知 scope/);
    });
});

describe('wait.op', () => {
    it('chat.compact 回 opId → wait.op 立即得 done（示例房间没可压内容也算完成）', async () => {
        // 批 11 / u43：任务房已退场 → 用 dir bot 房（proj:diy）
        const chats = await call<Array<{ id: string; botId?: string }>>('chat.list');
        const chat = chats.find((row) => row.id === 'proj:diy');
        expect(chat?.botId).toBeTruthy();

        const compact = await call<CompactResult>('chat.compact', { id: 'proj:diy', botId: chat?.botId });
        expect(compact.opId).toMatch(/^compact:/);
        expect(compact.requestId).not.toBe('');

        const op = await call<OpResult>('wait.op', { opId: compact.opId, timeoutMs: 1_000 });
        expect(op.state).toBe('done');
        expect(op.timedOut).toBe(false);
        expect(op.result).toMatchObject({ dropped: 0 });
    });

    it('未知 opId → 报错（重启前 / 过期 → 调用方重读状态）', async () => {
        await expect(call('wait.op', { opId: 'nope:404' })).rejects.toThrow(/未知 opId/);
    });
});
