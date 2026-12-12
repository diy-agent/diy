// traces-read.test.ts —— 观测数据的读口（u84）：一轮怎么定位、每步发什么、曲线怎么算。
//
// 这三件以前各写一份（HTTP 端点 / CLI / UI 各自拼），u84 收成 `./traces-read` 一处后
// 用测试钉住三件**口径**：
//   ① `roomId` 能凭 trace 骨架解析出「这个房间最近一轮」（正文仓索引里没有房间，别假装有）；
//   ② 拿不到时给 `source:'none'` + `note`，**不返空数组**（空数组会被当成「这一轮没请求」）；
//   ③ `series` 一轮一行，数字与 `turn`/`step` 同一份（不另算一套）。

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { listSteps, recordRequest } from '../server/content-store';
import { resolveTurn, seriesOf, stepOf, turnOf, turnsOf, turnsOfRoom } from '../server/traces-read';

let home = '';

/** 等旁路写盘落定（`recordRequest` 是按天排队的，不等就只能读到一半） */
async function flush(turnId: string): Promise<void> {
    for (let i = 0; i < 100; i += 1) {
        if ((await listSteps(home, turnId)).length > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('内容仓写盘超时');
}

/** 一份最小的 OpenAI 形状请求体：system 在 `messages[0]`（真机就是这样） */
function bodyOf(userText: string): string {
    return JSON.stringify({
        model: 'demo-model',
        messages: [
            { role: 'system', content: 'preamble\nhelp:\n  about: x\nvars:\n  a: 1\n' },
            { role: 'user', content: userText },
        ],
        tools: [{ type: 'function', function: { name: 'bash' } }],
    });
}

/** 写一行 trace 骨架：房间 → 轮次 的映射只有这里有 */
async function writeTrace(roomId: string, turnId: string, at: string): Promise<void> {
    const dir = join(home, 'log', 'trace');
    await mkdir(dir, { recursive: true });
    const line = JSON.stringify({
        at,
        trace_id: `trace-${turnId}`,
        span_id: `span-${turnId}`,
        name: 'diy2.turn',
        duration_ms: 10,
        status: 'ok',
        attrs: { 'diy2.room.id': roomId, 'diy2.turn.id': turnId },
    });
    await writeFile(join(dir, `${at.slice(0, 10)}.jsonl`), `${line}\n`, { flag: 'a' });
}

beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'traces-read-'));
    await mkdir(join(home, 'content'), { recursive: true });
});

afterEach(async () => {
    await rm(home, { recursive: true, force: true });
});

describe('traces-read', () => {
    it('roomId 能解析出最近的 turnId（房间只在 trace 骨架里）', async () => {
        await writeTrace('room-a', 'turn-old', '2026-12-11T10:00:00.000+0800');
        await writeTrace('room-a', 'turn-new', '2026-12-12T10:00:00.000+0800');
        await writeTrace('room-b', 'turn-other', '2026-12-12T11:00:00.000+0800');

        expect(turnsOfRoom(home, 'room-a').map((turn) => turn.turnId)).toEqual(['turn-new', 'turn-old']);
        expect(resolveTurn({ home, roomId: 'room-a' })).toEqual({ turnId: 'turn-new' });
        // 什么都没给 → 说清为什么，不返回空 id
        expect(resolveTurn({ home }).note).toContain('turnId');
        expect(resolveTurn({ home, roomId: 'room-nope' }).note).toContain('room-nope');
    });

    it('房间 → 轮次优先走注入的索引：trace 骨架不在也能定位（落点回退才扫 trace）', async () => {
        // 一个 trace 文件都不写：等价于 `<home>/log/trace` 被挪走 / 只留最近两天
        recordRequest(home, {
            at: Date.parse('2026-12-12T10:00:00.000+0800'),
            turnId: 'turn-idx',
            seq: 1,
            url: 'u',
            method: 'POST',
            body: bodyOf('hi'),
        });
        await flush('turn-idx');
        await new Promise((resolve) => setTimeout(resolve, 30));

        /** 主路：会话/房间域的轮次索引（生产里就是 `roomTurns(store.db, …)`） */
        const index = (roomId: string, limit: number): { turnId: string; at: string }[] =>
            roomId === 'room-a'
                ? [{ turnId: 'turn-idx', at: '2026-12-12T02:00:00.000Z' }].slice(0, Math.max(1, limit))
                : [];

        expect(resolveTurn({ home, roomId: 'room-a', turns: index })).toEqual({ turnId: 'turn-idx' });
        const series = await seriesOf({ home, roomId: 'room-a', turns: index });
        expect(series.rows.map((row) => row.turnId)).toEqual(['turn-idx']);

        // 不注入源时仍然退回 trace 骨架；这里没有 trace → 要说清原因，而不是编一轮
        const fallback = resolveTurn({ home, roomId: 'room-a' });
        expect(fallback.turnId).toBeUndefined();
        expect(fallback.note).toContain('没有轮次');
    });

    it('一轮的分段与字节：system 三节、段数与 diff 都在', async () => {
        await writeTrace('room-a', 'turn-1', '2026-12-12T10:00:00.000+0800');
        recordRequest(home, { at: Date.parse('2026-12-12T10:00:00.000+0800'), turnId: 'turn-1', seq: 1, url: 'u', method: 'POST', body: bodyOf('hi') });
        recordRequest(home, { at: Date.parse('2026-12-12T10:00:05.000+0800'), turnId: 'turn-1', seq: 2, url: 'u', method: 'POST', body: bodyOf('hi again') });
        await flush('turn-1');
        await new Promise((resolve) => setTimeout(resolve, 50));

        const report = await turnOf({ home, roomId: 'room-a' });
        expect(report.turnId).toBe('turn-1');
        expect(report.source).toBe('content');
        expect(report.steps.map((step) => step.seq)).toEqual([1, 2]);
        const system = report.steps[0]?.segments.find((segment) => segment.label === 'system');
        expect(system?.chunks?.map((chunk) => chunk.label)).toEqual(['preamble', 'help', 'vars']);
        // 第二张只差 user 那条：diff 只说「变了哪个角色」，不逐字节
        expect(report.steps[1]?.diffFromPrev?.some((change) => change.change === 'changed')).toBe(true);
        // `limit` 取最后 N 步（长轮次只看刚刚发生了什么）
        expect((await turnOf({ home, turnId: 'turn-1', limit: 1 })).steps.map((step) => step.seq)).toEqual([2]);
    });

    it('某一步的原文能读出来（system 认 message:system 这种形状）', async () => {
        recordRequest(home, {
            at: Date.parse('2026-12-12T10:00:00.000+0800'),
            turnId: 'turn-2',
            seq: 1,
            url: 'u',
            method: 'POST',
            body: bodyOf('hi'),
        });
        await flush('turn-2');

        const step = await stepOf({ home, turnId: 'turn-2', seq: 1 });
        expect(step.ok).toBe(true);
        expect(step.reconstructed).toBe(true);
        const body = String(step.body);
        // system 被认出来了（否则重组出来的 body 里没有这个键，界面上就是空面板）
        expect(body).toContain('"system"');
        expect(body).toContain('preamble');
        // 而且它是**正文**，不是整条 message 的 JSON —— 双重编码会把界面上的系统提示词
        // 变成一行带 `{"role":"system"` 前缀的转义文本（2026-12-12 实测踩过）。
        const parsedBody = JSON.parse(body) as { system?: string };
        expect(parsedBody.system).toBe('preamble\nhelp:\n  about: x\nvars:\n  a: 1\n');
        expect(parsedBody.system ?? '').not.toContain('"role"');
        expect(step.missingCount).toBe(0);
        // 不存在的步要说清「这一轮共几步」，不静默 404 一个空对象
        const missing = await stepOf({ home, turnId: 'turn-2', seq: 9 });
        expect(missing.ok).toBe(false);
        expect(missing.reason).toContain('共 1 步');
    });

    it('一轮一行：series 的数字与 turn/step 同一份', async () => {
        await writeTrace('room-a', 'turn-3', '2026-12-12T10:00:00.000+0800');
        recordRequest(home, { at: Date.parse('2026-12-12T10:00:00.000+0800'), turnId: 'turn-3', seq: 1, url: 'u', method: 'POST', body: bodyOf('hi') });
        await flush('turn-3');
        await new Promise((resolve) => setTimeout(resolve, 30));

        const series = await seriesOf({ home, roomId: 'room-a' });
        const row = series.rows.find((item) => item.turnId === 'turn-3');
        expect(row?.steps).toBe(1);
        expect(row?.systemBytes).toBeGreaterThan(0);
        expect(row?.toolsBytes).toBeGreaterThan(0);
        expect(row?.systemHash).toHaveLength(12);
        expect(row?.totalBytes).toBe((row?.systemBytes ?? 0) + (row?.toolsBytes ?? 0) + (row?.messagesBytes ?? 0));

        const listed = (await turnsOf({ home, roomId: 'room-a' })).rows.find((item) => item.turnId === 'turn-3');
        expect(listed?.systemBytes).toBe(row?.systemBytes);
    });

    it('series 少了几轮要说清为什么（不给一个看不出原因的空数组）', async () => {
        await writeTrace('room-a', 'turn-nocontent', '2026-12-12T11:00:00.000+0800');
        const series = await seriesOf({ home, roomId: 'room-a' });
        expect(series.rows).toEqual([]);
        expect(series.note).toContain('没有正文仓记录');
    });

    it('正文仓里没有这一轮时说明原因，而不是给个空数组', async () => {
        const report = await turnOf({ home, turnId: 'turn-none' });
        expect(report.source).toBe('none');
        expect(report.steps).toEqual([]);
        expect(report.note).toBeTruthy();
    });
});
