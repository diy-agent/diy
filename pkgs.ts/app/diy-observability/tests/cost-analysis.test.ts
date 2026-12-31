// cost-analysis.test.ts —— 花费分析数据源：manifest 比较纯函数 + 端到端（真写正文仓 + 真读回）。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';

import {
    attributeOf,
    attributeOfVerdict,
    clearCostAnalysisCache,
    compareManifests,
    diffTextOf,
    kindOf,
    parsePrefixVerdict,
    readCostAnalysis,
    summarizeSegments,
    type ManifestSummary,
} from '../src/cost-analysis';
import { listSteps, recordRequest } from '@diy-agent/diy-storage';
import { builtinModelPricing } from '@diy-agent/llm-provider/cost';

const pricing = builtinModelPricing();

const summary = (msgs: string[], tools = 'tools-a', sys = 'sys-a'): ManifestSummary => ({
    msgShas: msgs,
    msgLabels: msgs.map((_, i) => (i === 0 ? 'system' : 'user')),
    toolsShas: tools,
    sysChunks: [{ label: 'preamble', sha: sys }],
});

describe('manifest 比较（纯函数）', () => {
    it('纯追加且 tools 一致 = append → 服务商侧', () => {
        const cmp = compareManifests(summary(['s1', 'm1']), summary(['s1', 'm1', 'm2']));
        expect(cmp.state).toBe('append');
        expect(attributeOf('miss', cmp)).toBe('provider');
    });

    it('不是纯追加 = changed → 我们破坏前缀，带第一处变化', () => {
        const cmp = compareManifests(summary(['s1', 'm1'], 'tools-a', 'sys-a'), summary(['s2', 'm1'], 'tools-a', 'sys-b'));
        expect(cmp.state).toBe('changed');
        expect(attributeOf('miss', cmp)).toBe('self');
        expect(diffTextOf(cmp)).toContain('system.preamble 变');
    });

    it('tools 变了也算我们破坏', () => {
        const cmp = compareManifests(summary(['s1'], 'tools-a'), summary(['s1'], 'tools-b'));
        expect(cmp.state).toBe('tools-changed');
        expect(attributeOf('miss', cmp)).toBe('self');
        expect(diffTextOf(cmp)).toBe('tools 变');
    });

    it('消息变短 = shrunk → 我们破坏', () => {
        const cmp = compareManifests(summary(['s1', 'm1', 'm2']), summary(['s1']));
        expect(cmp.state).toBe('shrunk');
        expect(attributeOf('miss', cmp)).toBe('self');
    });

    it('前缀变了但有已登记换段（known reset）→ known-reset（不算 bug）', () => {
        const cmp = compareManifests(summary(['s1', 'm1']), summary(['s2', 'm1']));
        expect(cmp.state).toBe('changed');
        expect(attributeOf('miss', cmp, 'compact · auto')).toBe('known-reset');
        expect(attributeOf('miss', cmp, null)).toBe('self');
    });

    it('命中不依赖依赖比较；无比较 = unknown', () => {
        expect(attributeOf('hit', null)).toBe('hit');
        expect(attributeOf('miss', null)).toBe('unknown');
        expect(kindOf(0.8)).toBe('hit');
        expect(kindOf(0.3)).toBe('partial');
        expect(kindOf(0.29)).toBe('miss');
    });

    it('summarizeSegments：message 与 tools 分开、sha 截 8 位、system chunks 留 label', () => {
        const s = summarizeSegments([
            { role: 'message', label: 'system', sha: 'aaaaaaaa1111', chunks: [{ label: 'vars', sha: 'bbbbbbbb2222' }] },
            { role: 'message', label: 'user', sha: 'cccccccc3333' },
            { role: 'tools', sha: 'dddddddd4444' },
        ]);
        expect(s.msgShas).toEqual(['aaaaaaaa', 'cccccccc']);
        expect(s.msgLabels).toEqual(['system', 'user']);
        expect(s.toolsShas).toBe('dddddddd');
        expect(s.sysChunks).toEqual([{ label: 'vars', sha: 'bbbbbbbb' }]);
    });
});

describe('readCostAnalysis 端到端', () => {
    let home: string;
    afterEach(() => {
        clearCostAnalysisCache();
        if (home !== undefined) rmSync(home, { recursive: true, force: true });
    });

    it('命中 / 服务商侧 / 我们破坏 三种归因 + 按房间过滤 + 全部', async () => {
        home = mkdtempSync(join(tmpdir(), 'diy-cost-'));
        const db = new DatabaseSync(':memory:');
        db.exec(`CREATE TABLE agent_turn_requests (
            id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL, bot_id TEXT, turn INTEGER, turn_id TEXT,
            step INTEGER, kind TEXT, model_key TEXT, input_tokens INTEGER, output_tokens INTEGER,
            cache_read_tokens INTEGER, cache_write_tokens INTEGER, cost REAL, duration_ms INTEGER,
            status TEXT, finish_reason TEXT, at INTEGER, app_version TEXT
        )`);

        const t0 = 1797580000000;
        const ins = db.prepare(
            'INSERT INTO agent_turn_requests (chat_id, bot_id, turn, turn_id, step, kind, model_key, input_tokens, output_tokens, ' +
                'cache_read_tokens, cache_write_tokens, cost, duration_ms, status, finish_reason, at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        );
        // 1) 第一条（未命中）→ unknown（没有上一条可比）
        ins.run('c1', 'b1', 1, 't1', 0, 'main', null, 1000, 100, 0, 0, 0.01, 100, 'ok', 'stop', t0);
        // 2) 同一轮下一步：manifest 纯追加 → 未命中 → provider
        ins.run('c1', 'b1', 1, 't1', 1, 'main', null, 2000, 100, 0, 0, 0.02, 100, 'ok', 'stop', t0 + 5000);
        // 3) 命中（cacheRead 占比 >= 0.8）→ hit
        ins.run('c1', 'b1', 1, 't1', 2, 'main', null, 2000, 100, 1900, 0, 0.001, 100, 'ok', 'stop', t0 + 10000);
        // 4) 另一个房间的第一条 → unknown
        ins.run('c2', 'b1', 1, 't9', 0, 'main', null, 1000, 100, 0, 0, 0.01, 100, 'ok', 'stop', t0 + 15000);
        // 5) c1 下一轮：system 变了 → self
        ins.run('c1', 'b1', 2, 't2', 0, 'main', null, 3000, 100, 0, 0, 0.03, 100, 'ok', 'stop', t0 + 20000);

        const body = (system: string, messages: Array<{ role: string; content: string }>): string =>
            JSON.stringify({
                model: 'm',
                messages: [{ role: 'system', content: system }, ...messages],
                tools: [{ type: 'function', function: { name: 'read' } }],
            });

        recordRequest(home, { at: t0, turnId: 't1', seq: 0, url: '/x', method: 'POST', body: body('sys-A', [{ role: 'user', content: 'a' }]) });
        recordRequest(home, {
            at: t0 + 5000,
            turnId: 't1',
            seq: 1,
            url: '/x',
            method: 'POST',
            body: body('sys-A', [
                { role: 'user', content: 'a' },
                { role: 'assistant', content: 'b' },
            ]),
        });
        recordRequest(home, { at: t0 + 10000, turnId: 't1', seq: 2, url: '/x', method: 'POST', body: body('sys-A', [{ role: 'user', content: 'c' }]) });
        recordRequest(home, { at: t0 + 20000, turnId: 't2', seq: 0, url: '/x', method: 'POST', body: body('sys-B', [{ role: 'user', content: 'a' }]) });

        await expect.poll(async () => (await listSteps(home, 't1')).length, { timeout: 5000 }).toBe(3);
        await expect.poll(async () => (await listSteps(home, 't2')).length, { timeout: 5000 }).toBe(1);

        const chat = await readCostAnalysis({
            pricing,
            db,
            home,
            scope: 'chat',
            chatId: 'c1',
            env: {} as NodeJS.ProcessEnv,
        });
        expect(chat.requests.map((r) => r.attr)).toEqual(['unknown', 'provider', 'hit', 'self']);
        expect(chat.requests[3]?.diffText).toContain('system.');
        expect(chat.chats).toEqual([{ id: 'c1', name: 'c1' }]);

        const all = await readCostAnalysis({
            pricing,
            db,
            home,
            scope: 'all',
            env: {} as NodeJS.ProcessEnv,
        });
        expect(all.requests).toHaveLength(5);
        expect(all.chats.map((c) => c.id).sort()).toEqual(['c1', 'c2']);
    });

    it('manifest 按请求开始时刻配对（at - duration_ms）：不被下一请求的 manifest 吸走', async () => {
        home = mkdtempSync(join(tmpdir(), 'diy-cost-start-'));
        const db = new DatabaseSync(':memory:');
        db.exec(`CREATE TABLE agent_turn_requests (
            id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL, bot_id TEXT, turn INTEGER, turn_id TEXT,
            step INTEGER, kind TEXT, model_key TEXT, input_tokens INTEGER, output_tokens INTEGER,
            cache_read_tokens INTEGER, cache_write_tokens INTEGER, cost REAL, duration_ms INTEGER,
            status TEXT, finish_reason TEXT, at INTEGER, app_version TEXT
        )`);
        const t0 = 1797580000000;
        const ins = db.prepare(
            'INSERT INTO agent_turn_requests (chat_id, bot_id, turn, turn_id, step, kind, model_key, input_tokens, output_tokens, ' +
                'cache_read_tokens, cache_write_tokens, cost, duration_ms, status, finish_reason, at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        );
        // 上一条（命中前基准）：at=t0，duration 1000 → manifest 写于 t0-1000
        ins.run('c1', 'b1', 1, 't1', 0, 'main', null, 1000, 100, 0, 0, 0.01, 1000, 'ok', 'stop', t0);
        // 当前请求（miss）：at=t0+40_000，duration 30_000 → 自己的 manifest 写在 t0+10_000（system 变了）
        // 下一请求（同 turnId t2，紧接着开始）的 manifest 写在 t0+45_000（与上一条纯追加 → 若配错会判 provider）
        ins.run('c1', 'b1', 2, 't2', 0, 'main', null, 3000, 100, 0, 0, 0.03, 30_000, 'ok', 'stop', t0 + 40_000);
        ins.run('c1', 'b1', 2, 't2', 1, 'main', null, 3100, 100, 3000, 0, 0.001, 5_000, 'ok', 'stop', t0 + 50_000);

        const body = (system: string, extra: Array<{ role: string; content: string }> = []): string =>
            JSON.stringify({
                model: 'm',
                messages: [{ role: 'system', content: system }, { role: 'user', content: 'a' }, ...extra],
                tools: [{ type: 'function', function: { name: 'read' } }],
            });
        recordRequest(home, { at: t0 - 1000, turnId: 't1', seq: 0, url: '/x', method: 'POST', body: body('sys-A') });
        recordRequest(home, { at: t0 + 10_000, turnId: 't2', seq: 0, url: '/x', method: 'POST', body: body('sys-B') });
        recordRequest(home, {
            at: t0 + 45_000,
            turnId: 't2',
            seq: 1,
            url: '/x',
            method: 'POST',
            body: body('sys-A', [{ role: 'assistant', content: 'b' }]),
        });
        await expect.poll(async () => (await listSteps(home, 't1')).length, { timeout: 5000 }).toBe(1);
        await expect.poll(async () => (await listSteps(home, 't2')).length, { timeout: 5000 }).toBe(2);

        const chat = await readCostAnalysis({
            pricing,
            db,
            home,
            scope: 'chat',
            chatId: 'c1',
            env: {} as NodeJS.ProcessEnv,
        });
        // 自己的 manifest（sys-B）→ 前缀变 + 无换段记录 = self（配错成下一请求的纯追加 manifest 会判 provider）
        expect(chat.requests[1]?.attr).toBe('self');
        expect(chat.requests[1]?.diffText).toContain('变');
    });

    it('前缀变了但有 context_state.resets 记录 → known-reset（不是 self bug）', async () => {
        home = mkdtempSync(join(tmpdir(), 'diy-cost-reset-'));
        const db = new DatabaseSync(':memory:');
        db.exec(`CREATE TABLE agent_turn_requests (
            id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL, bot_id TEXT, turn INTEGER, turn_id TEXT,
            step INTEGER, kind TEXT, model_key TEXT, input_tokens INTEGER, output_tokens INTEGER,
            cache_read_tokens INTEGER, cache_write_tokens INTEGER, cost REAL, duration_ms INTEGER,
            status TEXT, finish_reason TEXT, at INTEGER, app_version TEXT
        )`);
        db.exec('CREATE TABLE agent_session_state (bot_id TEXT PRIMARY KEY, context_state TEXT)');
        const t0 = 1797580000000;
        db.prepare('INSERT INTO agent_session_state (bot_id, context_state) VALUES (?,?)').run(
            'b1',
            JSON.stringify({ resets: [{ at: t0 + 9_000, kind: 'uncontrolled-change', detail: 'tools-changed' }] }),
        );
        const ins = db.prepare(
            'INSERT INTO agent_turn_requests (chat_id, bot_id, turn, turn_id, step, kind, model_key, input_tokens, output_tokens, ' +
                'cache_read_tokens, cache_write_tokens, cost, duration_ms, status, finish_reason, at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        );
        ins.run('c1', 'b1', 1, 't1', 0, 'main', null, 1000, 100, 0, 0, 0.01, 100, 'ok', 'stop', t0);
        ins.run('c1', 'b1', 2, 't2', 0, 'main', null, 3000, 100, 0, 0, 0.03, 100, 'ok', 'stop', t0 + 20_000);
        const body = (system: string): string =>
            JSON.stringify({ model: 'm', messages: [{ role: 'system', content: system }, { role: 'user', content: 'a' }] });
        recordRequest(home, { at: t0, turnId: 't1', seq: 0, url: '/x', method: 'POST', body: body('sys-A') });
        recordRequest(home, { at: t0 + 20_000, turnId: 't2', seq: 0, url: '/x', method: 'POST', body: body('sys-B') });
        await expect.poll(async () => (await listSteps(home, 't1')).length, { timeout: 5000 }).toBe(1);
        await expect.poll(async () => (await listSteps(home, 't2')).length, { timeout: 5000 }).toBe(1);

        const chat = await readCostAnalysis({
            pricing,
            db,
            home,
            scope: 'chat',
            chatId: 'c1',
            env: {} as NodeJS.ProcessEnv,
        });
        expect(chat.requests.map((r) => r.attr)).toEqual(['unknown', 'known-reset']);
        expect(chat.requests[1]?.knownReset).toContain('uncontrolled-change');
        // 新能力分类：naked kind + 请求当时的版本 + 当前版本（告警收敛数据口子）
        expect(chat.requests[1]?.knownResetKind).toBe('uncontrolled-change');
        db.prepare('UPDATE agent_turn_requests SET app_version = ? WHERE turn_id = ?').run('v1', 't2');
        const chatV2 = await readCostAnalysis({
            pricing,
            db,
            home,
            scope: 'chat',
            chatId: 'c1',
            env: {} as NodeJS.ProcessEnv,
            appVersion: 'v2',
        });
        expect(chatV2.currentVersion).toBe('v2');
        expect(chatV2.requests[1]?.appVersion).toBe('v1');
    });

    it('异步 db 端口（store.db = AsyncDbWriter）下 prefix_verdict 列仍被读到 —— PRAGMA 探测必须 await', async () => {
        // 2026-12-25 事故：`PRAGMA table_info(...).all() as Array<…>` 在异步 db 下 .all() 是 Promise，
        // `.some` 抛错被 catch 吞成 false → prefix_verdict 列从来没被 SELECT → known-reset 被判 self。
        home = mkdtempSync(join(tmpdir(), 'diy-cost-asyncdb-'));
        const db = new DatabaseSync(':memory:');
        db.exec(`CREATE TABLE agent_turn_requests (
            id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL, bot_id TEXT, turn INTEGER, turn_id TEXT,
            step INTEGER, kind TEXT, model_key TEXT, input_tokens INTEGER, output_tokens INTEGER,
            cache_read_tokens INTEGER, cache_write_tokens INTEGER, cost REAL, duration_ms INTEGER,
            status TEXT, finish_reason TEXT, at INTEGER, app_version TEXT, prefix_verdict TEXT
        )`);
        const t0 = 1797580000000;
        db.prepare(
            'INSERT INTO agent_turn_requests (chat_id, bot_id, turn, turn_id, step, kind, model_key, input_tokens, output_tokens, ' +
                'cache_read_tokens, cache_write_tokens, cost, duration_ms, status, finish_reason, at, prefix_verdict) ' +
                'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        ).run(
            'c1',
            'b1',
            1,
            't1',
            0,
            'main',
            null,
            1000,
            100,
            0,
            0,
            0.01,
            100,
            'ok',
            'stop',
            t0,
            JSON.stringify({ kind: 'known-reset', reason: 'uncontrolled-change · 前缀预检未过' }),
        );
        // 只是把同步端口包成异步端口：.all()/.get() 返回 Promise（与生产 store.db 同形）
        const asyncDb = {
            prepare(sql: string) {
                const st = db.prepare(sql);
                return {
                    get: async (...params: unknown[]) => st.get(...(params as never[])),
                    all: async (...params: unknown[]) => st.all(...(params as never[])),
                };
            },
            close: async () => {},
        };
        const chat = await readCostAnalysis({
            pricing,
            db: asyncDb as never,
            home,
            scope: 'chat',
            chatId: 'c1',
            env: {} as NodeJS.ProcessEnv,
        });
        // 没有任何 resets 记录；known-reset 只能来自 prefix_verdict 列
        expect(chat.requests[0]?.attr).toBe('known-reset');
        expect(chat.requests[0]?.cmpState).toBe('known-reset');
        expect(chat.requests[0]?.knownReset).toContain('前缀预检未过');
    });

    it('版本维度 byVersion：按 app_version 聚合（当前版本置顶、没请求也占 0 次一行、未记录归 null）', async () => {
        home = mkdtempSync(join(tmpdir(), 'diy-cost-version-'));
        const db = new DatabaseSync(':memory:');
        db.exec(`CREATE TABLE agent_turn_requests (
            id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL, bot_id TEXT, turn INTEGER, turn_id TEXT,
            step INTEGER, kind TEXT, model_key TEXT, input_tokens INTEGER, output_tokens INTEGER,
            cache_read_tokens INTEGER, cache_write_tokens INTEGER, cost REAL, duration_ms INTEGER,
            status TEXT, finish_reason TEXT, at INTEGER, app_version TEXT
        )`);
        const t0 = 1797580000000;
        const ins = db.prepare(
            'INSERT INTO agent_turn_requests (chat_id, bot_id, turn, turn_id, step, kind, model_key, input_tokens, output_tokens, ' +
                'cache_read_tokens, cache_write_tokens, cost, duration_ms, status, finish_reason, at, app_version) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        );
        // 1) 未记录版本（旧数据）→ 未命中 unknown
        ins.run('c1', 'b1', 1, 't1', 0, 'main', null, 1000, 100, 0, 0, 0.01, 100, 'ok', 'stop', t0, null);
        // 2) v1 两条（都命中）：不同时间 / 不同花费
        ins.run('c1', 'b1', 1, 't1', 1, 'main', null, 2000, 100, 1900, 0, 0.002, 100, 'ok', 'stop', t0 + 5000, 'v1');
        ins.run('c1', 'b1', 1, 't1', 2, 'main', null, 2000, 100, 1900, 0, 0.003, 100, 'ok', 'stop', t0 + 10_000, 'v1');
        // 3) v2 一条（命中）
        ins.run('c1', 'b1', 2, 't2', 0, 'main', null, 2000, 100, 1900, 0, 0.004, 100, 'ok', 'stop', t0 + 15_000, 'v2');

        const all = await readCostAnalysis({
            pricing,
            db,
            home,
            scope: 'all',
            env: {} as NodeJS.ProcessEnv,
            appVersion: 'v2',
        });
        expect(all.byVersion.map((v) => [v.version, v.requests])).toEqual([
            ['v2', 1],
            ['v1', 2],
            [null, 1],
        ]);
        const v1 = all.byVersion[1]!;
        expect(v1.cost).toBeCloseTo(0.005);
        expect(v1.wasted).toBe(0);
        expect(v1.attrs).toEqual({ hit: 2, 'known-reset': 0, self: 0, provider: 0, unknown: 0 });
        expect(v1.firstAt).toBe(t0 + 5000);
        expect(v1.lastAt).toBe(t0 + 10_000);
        const unrecorded = all.byVersion[2]!;
        expect(unrecorded.attrs.unknown).toBe(1);
        expect(unrecorded.cost).toBeCloseTo(0.01);

        // 当前版本还没请求的旧库：当前版本也占一行（0 次）
        const older = await readCostAnalysis({
            pricing,
            db,
            home,
            scope: 'all',
            env: {} as NodeJS.ProcessEnv,
            appVersion: 'v3',
        });
        expect(older.byVersion[0]).toEqual({
            version: 'v3',
            requests: 0,
            cost: 0,
            wasted: 0,
            attrs: { hit: 0, 'known-reset': 0, self: 0, provider: 0, unknown: 0 },
            firstAt: null,
            lastAt: null,
        });
        expect(older.byVersion.map((v) => v.version)).toEqual(['v3', 'v2', 'v1', null]);
    });
});

describe('整请求摘要 verdict 归因（u11）', () => {
    it('parsePrefixVerdict：合法 JSON 认；NULL / 坏 JSON / 未知 kind → null', () => {
        expect(parsePrefixVerdict('{"kind":"known-reset","reason":"compact · 自动压缩","text":"params: a"}')).toEqual({
            kind: 'known-reset',
            reason: 'compact · 自动压缩',
            text: 'params: a',
        });
        expect(parsePrefixVerdict(null)).toBeNull();
        expect(parsePrefixVerdict('')).toBeNull();
        expect(parsePrefixVerdict('not json')).toBeNull();
        expect(parsePrefixVerdict('{"kind":"whatever"}')).toBeNull();
    });

    it('attributeOfVerdict：命中仍是 hit；append → provider；known-reset → known-reset；unexpected → self', () => {
        expect(attributeOfVerdict('hit', { kind: 'unexpected' })).toBe('hit');
        expect(attributeOfVerdict('miss', { kind: 'append' })).toBe('provider');
        expect(attributeOfVerdict('miss', { kind: 'known-reset', reason: 'compact' })).toBe('known-reset');
        expect(attributeOfVerdict('miss', { kind: 'unexpected', text: 'params: x' })).toBe('self');
    });

    it('请求账有 prefix_verdict 时直接按它归因（不再看 manifest）', async () => {
        const home = mkdtempSync(join(tmpdir(), 'diy-cost-verdict-'));
        try {
            const db = new DatabaseSync(':memory:');
            db.exec(`CREATE TABLE agent_turn_requests (
                id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL, bot_id TEXT, turn INTEGER, turn_id TEXT,
                step INTEGER, kind TEXT, model_key TEXT, input_tokens INTEGER, output_tokens INTEGER,
                cache_read_tokens INTEGER, cache_write_tokens INTEGER, cost REAL, duration_ms INTEGER,
                status TEXT, finish_reason TEXT, at INTEGER, app_version TEXT, prefix_verdict TEXT
            )`);
            const ins = db.prepare(
                'INSERT INTO agent_turn_requests (chat_id, bot_id, turn, turn_id, step, kind, model_key, input_tokens, output_tokens, ' +
                    'cache_read_tokens, cache_write_tokens, cost, duration_ms, status, finish_reason, at, prefix_verdict) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
            );
            const t0 = 1797590000000;
            const row = (i: number, verdict: string | null) =>
                ins.run('c1', 'b1', 1, `t${i}`, 0, 'main', null, 1000, 100, 0, 0, 0.01, 100, 'ok', 'stop', t0 + i * 1000, verdict);
            // 第一条无判定 → unknown（没有上一条可比）
            row(0, null);
            // 纯追加 → provider
            row(1, JSON.stringify({ kind: 'append', text: '' }));
            // 已知换段 → known-reset（人话直接来自 verdict.reason）
            row(2, JSON.stringify({ kind: 'known-reset', reason: 'compact · 自动压缩', text: 'compact：messages 缩了' }));
            // 意外破坏 → self（diffText 就是 verdict.text）
            row(3, JSON.stringify({ kind: 'unexpected', text: 'params: reasoning_effort' }));

            clearCostAnalysisCache();
            const data = await readCostAnalysis({
                pricing,
                db,
                home,
                scope: 'chat',
                chatId: 'c1',
                env: {} as NodeJS.ProcessEnv,
            });
            expect(data.requests.map((r) => r.attr)).toEqual(['unknown', 'provider', 'known-reset', 'self']);
            expect(data.requests[2]?.knownReset).toContain('compact');
            expect(data.requests[2]?.cmpState).toBe('known-reset');
            expect(data.requests[3]?.diffText).toBe('params: reasoning_effort');
            expect(data.requests[3]?.cmpState).toBe('unexpected');
        } finally {
            clearCostAnalysisCache();
            rmSync(home, { recursive: true, force: true });
        }
    });

    it('byContext：按压缩结算行切段（前段 → 压缩 → 后段），无压缩表时每 (chat, bot) 一段', async () => {
        const home = mkdtempSync(join(tmpdir(), 'diy-cost-context-'));
        try {
        const db = new DatabaseSync(':memory:');
        db.exec(`CREATE TABLE agent_turn_requests (
            id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL, bot_id TEXT, turn INTEGER, turn_id TEXT,
            step INTEGER, kind TEXT, model_key TEXT, input_tokens INTEGER, output_tokens INTEGER,
            cache_read_tokens INTEGER, cache_write_tokens INTEGER, cost REAL, duration_ms INTEGER,
            status TEXT, finish_reason TEXT, at INTEGER, app_version TEXT
        )`);
        db.exec(`CREATE TABLE agent_context_compactions (
            id INTEGER PRIMARY KEY AUTOINCREMENT, context_id TEXT NOT NULL, chat_id TEXT NOT NULL, bot_id TEXT NOT NULL,
            turn INTEGER NOT NULL, turn_id TEXT NOT NULL, at INTEGER NOT NULL, strategy TEXT NOT NULL,
            origin TEXT, reason TEXT, source TEXT, dropped INTEGER NOT NULL DEFAULT 0,
            before_entries INTEGER NOT NULL DEFAULT 0, before_chars INTEGER NOT NULL DEFAULT 0,
            after_entries INTEGER NOT NULL DEFAULT 0, after_chars INTEGER NOT NULL DEFAULT 0,
            duration_ms INTEGER NOT NULL DEFAULT 0, summarized INTEGER NOT NULL DEFAULT 0,
            summary_chars INTEGER, summary_error TEXT, summary_input_tokens INTEGER, summary_output_tokens INTEGER,
            summary_cache_read_tokens INTEGER, summary_cache_write_tokens INTEGER,
            budget_keep_turns INTEGER, retained_from_seq INTEGER, turn_from INTEGER, turn_to INTEGER
        )`);
        const t0 = 1797580000000;
        const ins = db.prepare(
            'INSERT INTO agent_turn_requests (chat_id, bot_id, turn, turn_id, step, kind, model_key, input_tokens, output_tokens, ' +
                'cache_read_tokens, cache_write_tokens, cost, duration_ms, status, finish_reason, at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        );
        ins.run('c1', 'b1', 1, 't1', 0, 'main', null, 1000, 100, 0, 0, 0.01, 100, 'ok', 'stop', t0);
        ins.run('c1', 'b1', 1, 't1', 1, 'main', null, 1000, 100, 0, 0, 0.02, 100, 'ok', 'stop', t0 + 5000);
        ins.run('c1', 'b1', 2, 't2', 0, 'main', null, 2000, 100, 1900, 0, 0.03, 100, 'ok', 'stop', t0 + 20_000);
        db.prepare(
            'INSERT INTO agent_context_compactions (context_id, chat_id, bot_id, turn, turn_id, at, strategy, origin, reason, source, dropped, budget_keep_turns) ' +
                'VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        ).run('ctx-1', 'c1', 'b1', 2, 't2', t0 + 10_000, 'simple-compactor', 'auto', '轮首水位到触发线', 'turn-engine', 4, 2);

        clearCostAnalysisCache();
        const data = await readCostAnalysis({
            pricing,
            db,
            home,
            scope: 'chat',
            chatId: 'c1',
            env: {} as NodeJS.ProcessEnv,
        });
        expect(data.byContext.map((s) => [s.contextId, s.requests, s.cost, s.fromAt, s.toAt])).toEqual([
            ['ctx-1', 2, 0.03, null, t0 + 10_000],
            [null, 1, 0.03, t0 + 10_000, null],
        ]);
        expect(data.byContext[0]?.compaction).toMatchObject({
            contextId: 'ctx-1',
            origin: 'auto',
            reason: '轮首水位到触发线',
            source: 'turn-engine',
            dropped: 4,
        });
        expect(data.byContext[1]?.compaction).toBeNull();
        expect(data.byContext[1]?.hitRatio).toBe(0.95);

        // 老库没 agent_context_compactions：当无压缩，每 (chat, bot) 一段（不报错）
        const bare = new DatabaseSync(':memory:');
        bare.exec(`CREATE TABLE agent_turn_requests (
            id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL, bot_id TEXT, turn INTEGER, turn_id TEXT,
            step INTEGER, kind TEXT, model_key TEXT, input_tokens INTEGER, output_tokens INTEGER,
            cache_read_tokens INTEGER, cache_write_tokens INTEGER, cost REAL, duration_ms INTEGER,
            status TEXT, finish_reason TEXT, at INTEGER, app_version TEXT
        )`);
        bare.prepare(
            'INSERT INTO agent_turn_requests (chat_id, bot_id, turn, turn_id, step, kind, model_key, input_tokens, output_tokens, ' +
                'cache_read_tokens, cache_write_tokens, cost, duration_ms, status, finish_reason, at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        ).run('c1', 'b1', 1, 't1', 0, 'main', null, 1000, 100, 0, 0, 0.01, 100, 'ok', 'stop', t0);
        clearCostAnalysisCache();
        const bareData = await readCostAnalysis({
            pricing,
            db: bare,
            home,
            scope: 'chat',
            chatId: 'c1',
            env: {} as NodeJS.ProcessEnv,
        });
        expect(bareData.byContext.map((s) => [s.contextId, s.requests, s.cost])).toEqual([[null, 1, 0.01]]);
        } finally {
            clearCostAnalysisCache();
            rmSync(home, { recursive: true, force: true });
        }
    });

    it('读 account_id（B1）：有列就带 accountId，不换掉 model_key 的快照账号名；缺列老库照样读', async () => {
        const home = mkdtempSync(join(tmpdir(), 'diy-cost-account-'));
        const db = new DatabaseSync(':memory:');
        db.exec(`CREATE TABLE agent_turn_requests (
            id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL, bot_id TEXT, turn INTEGER, turn_id TEXT,
            step INTEGER, kind TEXT, model_key TEXT, account_id TEXT, input_tokens INTEGER, output_tokens INTEGER,
            cache_read_tokens INTEGER, cache_write_tokens INTEGER, cost REAL, duration_ms INTEGER,
            status TEXT, finish_reason TEXT, at INTEGER, app_version TEXT
        )`);
        const t0 = 1797580000000;
        db.prepare(
            'INSERT INTO agent_turn_requests (chat_id, bot_id, turn, turn_id, step, kind, model_key, account_id, input_tokens, output_tokens, ' +
                'cache_read_tokens, cache_write_tokens, cost, duration_ms, status, finish_reason, at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        ).run(
            'c1',
            'b1',
            1,
            't1',
            0,
            'main',
            'renamed@opencode-go/deepseek-v4.1-flash',
            'ma_0123456789abcdef01234567',
            1000,
            100,
            0,
            0,
            0.01,
            100,
            'ok',
            'stop',
            t0,
        );
        clearCostAnalysisCache();
        const data = await readCostAnalysis({
            pricing,
            db,
            home,
            scope: 'chat',
            chatId: 'c1',
            env: {} as NodeJS.ProcessEnv,
        });
        expect(data.requests[0]?.accountId).toBe('ma_0123456789abcdef01234567');
        // 展示字段仍是 model_key 快照里的账号名（不回写历史）
        expect(data.requests[0]?.account).toBe('renamed');
        expect(data.requests[0]?.provider).toBe('opencode-go');
        expect(data.requests[0]?.model).toBe('deepseek-v4.1-flash');
        clearCostAnalysisCache();
        rmSync(home, { recursive: true, force: true });
    });
});

describe('间隔口径（#272：请求起始时刻，不是结束 at）', () => {
    it('gapMin = 本次 started_at − 上次 started_at：不被本次 duration 拉长', async () => {
        const home = mkdtempSync(join(tmpdir(), 'diy-cost-gap-'));
        const db = new DatabaseSync(':memory:');
        db.exec(`CREATE TABLE agent_turn_requests (
            id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL, bot_id TEXT, turn INTEGER, turn_id TEXT,
            step INTEGER, kind TEXT, model_key TEXT, input_tokens INTEGER, output_tokens INTEGER,
            cache_read_tokens INTEGER, cache_write_tokens INTEGER, cost REAL, duration_ms INTEGER,
            status TEXT, finish_reason TEXT, at INTEGER, started_at INTEGER, app_version TEXT
        )`);
        const t0 = 1797580000000;
        const ins = db.prepare(
            'INSERT INTO agent_turn_requests (chat_id, bot_id, turn, turn_id, step, kind, model_key, input_tokens, output_tokens, ' +
                'cache_read_tokens, cache_write_tokens, cost, duration_ms, status, finish_reason, at, started_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        );
        // 第 1 条：起始 t0，耗时 10s（结束 t0+10s）
        ins.run('c1', 'b1', 1, 't1', 0, 'main', null, 1000, 100, 1000, 0, 0.001, 10_000, 'ok', 'stop', t0 + 10_000, t0);
        // 第 2 条：起始 t0+5min，耗时 60s（结束 t0+6min）
        //   · 起点差 = 5.0 min（正确）；结束差 = 5.83 min（旧算法：被本次 60s 拉长）
        ins.run('c1', 'b1', 2, 't2', 0, 'main', null, 1000, 100, 1000, 0, 0.001, 60_000, 'ok', 'stop', t0 + 360_000, t0 + 300_000);
        // 换一个 bot 的请求不参与 b1 的间隔（首条 → null）
        ins.run('c1', 'b2', 2, 't2', 0, 'main', null, 1000, 100, 1000, 0, 0.001, 5_000, 'ok', 'stop', t0 + 310_000, t0 + 305_000);

        clearCostAnalysisCache();
        const data = await readCostAnalysis({
            pricing,
            db,
            home,
            scope: 'chat',
            chatId: 'c1',
            env: {} as NodeJS.ProcessEnv,
        });
        const b1 = data.requests.filter((r) => r.botId === 'b1');
        expect(b1[0]?.gapMin).toBeNull();
        expect(b1[0]?.startedAt).toBe(t0);
        expect(b1[0]?.startedAtEstimated).toBeUndefined();
        expect(b1[1]?.gapMin).toBe(5);
        expect(b1[1]?.at).toBe(t0 + 360_000);
        expect(b1[1]?.startedAt).toBe(t0 + 300_000);
        const b2 = data.requests.filter((r) => r.botId === 'b2');
        expect(b2[0]?.gapMin).toBeNull();
        clearCostAnalysisCache();
        rmSync(home, { recursive: true, force: true });
    });

    it('老行（无 started_at 列 / NULL）用 at − duration_ms 近似回填，标 startedAtEstimated', async () => {
        const home = mkdtempSync(join(tmpdir(), 'diy-cost-gap-old-'));
        const db = new DatabaseSync(':memory:');
        db.exec(`CREATE TABLE agent_turn_requests (
            id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL, bot_id TEXT, turn INTEGER, turn_id TEXT,
            step INTEGER, kind TEXT, model_key TEXT, input_tokens INTEGER, output_tokens INTEGER,
            cache_read_tokens INTEGER, cache_write_tokens INTEGER, cost REAL, duration_ms INTEGER,
            status TEXT, finish_reason TEXT, at INTEGER, started_at INTEGER, app_version TEXT
        )`);
        const t0 = 1797580000000;
        const ins = db.prepare(
            'INSERT INTO agent_turn_requests (chat_id, bot_id, turn, turn_id, step, kind, model_key, input_tokens, output_tokens, ' +
                'cache_read_tokens, cache_write_tokens, cost, duration_ms, status, finish_reason, at, started_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        );
        // started_at 为 NULL：start = at − duration
        // 第 1 条：at=t0+10s, dur=10s → start=t0
        ins.run('c1', 'b1', 1, 't1', 0, 'main', null, 1000, 100, 0, 0, 0.01, 10_000, 'ok', 'stop', t0 + 10_000, null);
        // 第 2 条：at=t0+300s, dur=40s → start=t0+260s；gap = 260s = 4.333…（保留到 0.001 分钟，不再压到 0.1 分钟）
        ins.run('c1', 'b1', 2, 't2', 0, 'main', null, 1000, 100, 0, 0, 0.01, 40_000, 'ok', 'stop', t0 + 300_000, null);

        clearCostAnalysisCache();
        const data = await readCostAnalysis({
            pricing,
            db,
            home,
            scope: 'chat',
            chatId: 'c1',
            env: {} as NodeJS.ProcessEnv,
        });
        expect(data.requests[0]?.startedAt).toBe(t0);
        expect(data.requests[0]?.startedAtEstimated).toBe(true);
        expect(data.requests[1]?.startedAt).toBe(t0 + 260_000);
        expect(data.requests[1]?.gapMin).toBe(4.333);
        clearCostAnalysisCache();
        rmSync(home, { recursive: true, force: true });
    });
});
