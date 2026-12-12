// turns-api.test.ts —— 两块「不属于观测」的 core API：`chat.turns` / `usage.byTurn`（##88）。
//
// 判据（用户 2026-12-12 定）：一个域的方法只读自己的真源，跨域拼接交给调用方 ——
//   · 房间轮次索引的真源是会话/房间域的 `turns` 表，**不是** `log/trace`；
//   · 用量/花费属于 usage 域，`traces.series` 不内嵌它。
//
// 所以这个测试**一个 trace 文件都不写**（`<home>/log/trace` 根本不存在）：
// 两条口仍然要给出轮次与用量 —— 那正是「trace 只留两天、会被采样，不能当索引」的反证。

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
const ROOM = 'task:t-001';
const BOT = 'bot-demo';
const startedOld = Date.parse('2026-12-12T10:00:00.000Z');
const endedOld = Date.parse('2026-12-12T10:03:00.000Z');
const startedLive = Date.parse('2026-12-12T11:00:00.000Z');

let home = '';
let app: Diy2App;
let server: Server;
let rpcUrl = '';

beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'diy2-turns-'));
    /*
     * 造两轮：一轮已结算（有 usage / cost / steps），一轮还开着（`ended_at IS NULL`）。
     * 走 store 的写端（`openTurn` / `saveSettlement`）而不是裸 SQL —— 形状由真实现保证。
     */
    const fixture = openStore(join(home, 'diy2.db'));
    seedSampleRooms(fixture);
    fixture.openTurn(ROOM, { botId: BOT, turn: 1, turnId: 'turn-old', at: startedOld });
    fixture.saveSettlement(ROOM, {
        botId: BOT,
        turnId: 'turn-old',
        turn: 1,
        startedAt: startedOld,
        endedAt: endedOld,
        usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 900, cacheWriteTokens: 20 },
        cost: 0.0123,
        modelKey: 'demo-model',
        reason: { type: 'completed', steps: 4 },
    });
    fixture.openTurn(ROOM, { botId: BOT, turn: 2, turnId: 'turn-live', at: startedLive });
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

interface TurnRowOut {
    turnId: string;
    at?: string;
    botId: string;
    turn: number;
    open: boolean;
    steps?: number;
}

describe('api.chat.turns / api.usage.byTurn', () => {
    it('没有 trace 文件也能给出轮次（新→旧，开着的轮也在里面，steps 从 reason 取）', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const { rows, note } = await binding.invoke<unknown, { rows: TurnRowOut[]; note?: string }>(
                'diy2.chat.turns',
                { input: { roomId: ROOM } },
            );
            expect(note).toBeUndefined();
            expect(rows.map((row) => row.turnId)).toEqual(['turn-live', 'turn-old']);
            expect(rows[0]).toMatchObject({ open: true, at: new Date(startedLive).toISOString(), botId: BOT });
            expect(rows[1]).toMatchObject({ open: false, at: new Date(startedOld).toISOString(), steps: 4 });
        } finally {
            transport.close();
        }
    });

    it('房间 id 对不上时说清「不存在」，不返看不出原因的空数组', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const { rows, note } = await binding.invoke<unknown, { rows: TurnRowOut[]; note?: string }>(
                'diy2.chat.turns',
                { input: { roomId: 'room-nope' } },
            );
            expect(rows).toEqual([]);
            expect(note).toContain('不存在');
        } finally {
            transport.close();
        }
    });

    it('一轮一行的用量与 usage.summary 同一轮对得上（只算已结算的轮）', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const { rows } = await binding.invoke<
                unknown,
                { rows: Array<{ turnId: string; inputTokens: number; outputTokens: number; cacheHit?: number; cost?: number; modelKey?: string }> }
            >('diy2.usage.byTurn', { input: { roomId: ROOM } });
            expect(rows).toHaveLength(1);
            expect(rows[0]).toMatchObject({
                turnId: 'turn-old',
                inputTokens: 1000,
                outputTokens: 200,
                cacheHit: 90,
                cost: 0.0123,
                modelKey: 'demo-model',
            });

            const summary = await binding.invoke<unknown, { total: { turns: number; inputTokens: number; outputTokens: number; cost: number } }>(
                'diy2.usage.summary',
                { input: { roomId: ROOM, groupBy: 'room' } },
            );
            expect(summary.total.turns).toBe(rows.length);
            expect(summary.total.inputTokens).toBe(rows[0]?.inputTokens);
            expect(summary.total.outputTokens).toBe(rows[0]?.outputTokens);
            expect(summary.total.cost).toBeCloseTo(rows[0]?.cost ?? 0, 10);
        } finally {
            transport.close();
        }
    });

    it('traces.turn({ roomId }) 的轮次解析走它（没有 trace 文件也定位得到那一轮）', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const report = await binding.invoke<unknown, { turnId: string; source: string }>('diy2.traces.turn', {
                input: { roomId: ROOM },
            });
            // 索引给的是「最近一轮」；正文仓里没有它（这个 home 里没请求过）→ source 说明原因，
            // 但 turnId **必须**是 turn-live —— 那一步只能来自轮次索引。
            expect(report.turnId).toBe('turn-live');
            expect(report.source).toBe('none');
        } finally {
            transport.close();
        }
    });
});
