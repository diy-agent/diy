// db-tracing.test.ts —— DB 慢查询进 trace（u34）的硬性质。
//
// 判据：
//   D1 **慢才开 span**：低于阈值的点查一条都不开（一次请求里几百条，淹掉就没用了）
//   D2 span 带语句**种类**与**耗时**，够回答「哪类查询慢」
//   D3 **不埋** SQL 正文与参数（它们含用户数据，出目录要过脱敏）
//   D4 只在有 active turn 时出现（装配期 / 迁移期没有会话身份，不该冒出来）
//   D5 包一层之后调用方行为不变（返回值、异常照旧；`instanceof` 仍成立）
//   D6 span 的 startTime 是**墙钟**（epoch）—— 不是 performance.now() 的单调数
//      （单调数过 FileSpanExporter 会落成 1970-01-01 的 trace 文件并被按天清理删掉）
//
// 为什么测 `instrumentDb` 而不是走 `openStore`：这条测试要的是「埋点这一层」的性质，
// 起一个真库只会把变量变多。`openStore` 真的接上了由 D5 的最后一例钉住。

import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createSlowQueryObserver } from '../src/db-tracing';
import { openDb, type DbWriter } from '@diy-agent/sqlite';
import { contextWithSpan, startTurnSpan } from '@diy-agent/agent';

const spans = new InMemorySpanExporter();
let provider: TracerProvider;

beforeAll(() => {
    // 与生产装配同款（见 trace-spans.test.ts 的同一条说明）
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: spans })] });
    trace.setGlobalTracerProvider(provider);
});

afterAll(async () => {
    await provider.shutdown();
});

/** 在「某一轮」里跑 `fn`（= 真实现场：查询发生在 turn 之内） */
async function insideTurn<T>(fn: () => T): Promise<T> {
    const turn = startTurnSpan({ turnId: 'turn-db-1', botId: 'bot-1', entityId: 'chat-1' });
    try {
        return await contextWithSpan(turn, async () => fn());
    } finally {
        turn.end();
    }
}

/** 造一个只服务于本测试的库（内存），返回包好埋点的句柄 */
function dbWith(slowMs: number): DbWriter {
    const db = openDb(':memory:', { onQuery: createSlowQueryObserver({ slowMs }) });
    // 建表 / 插种子**不在轮里** ⇒ 本来就不该出 span；但阈值 0 时 `exec` 也会走计时分支
    // （D4 已证明无 context 时不开），这里照旧清一次，免得用例之间的残留互相干扰
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
    db.prepare('INSERT INTO t (v) VALUES (?)').run('x');
    spans.reset();
    return db;
}

function dbSpans(): ReturnType<InMemorySpanExporter['getFinishedSpans']> {
    return spans.getFinishedSpans().filter((span) => span.name === 'diy2.db');
}

describe('D1/D2 慢才开 span，带种类与耗时', () => {
    it('阈值内的点查一条 span 都不开', async () => {
        spans.reset();
        const db = dbWith(10_000); // 阈值抬高 ⇒ 什么都不算慢
        await insideTurn(() => db.prepare('SELECT * FROM t').all());
        expect(dbSpans()).toHaveLength(0);
    });

    it('超过阈值就开一根，带 kind 与 ms', async () => {
        spans.reset();
        // 阈值 0 ⇒ 一切都算慢（模拟「这条查询很慢」而不真等）
        const db = dbWith(0);
        await insideTurn(() => db.prepare('SELECT * FROM t').all());
        const found = dbSpans();
        expect(found).toHaveLength(1);
        expect(found[0]!.attributes['diy2.db.kind']).toBe('select');
        expect(typeof found[0]!.attributes['diy2.db.ms']).toBe('number');
        expect(found[0]!.attributes['diy2.db.slow']).toBe(true);
    });

    it('种类认得对：insert / update / delete / pragma 各归各位', async () => {
        spans.reset();
        const db = dbWith(0);
        await insideTurn(() => {
            db.prepare('INSERT INTO t (v) VALUES (?)').run('y');
            db.prepare('UPDATE t SET v = ? WHERE id = 1').run('z');
            db.prepare('DELETE FROM t WHERE id = 1').run();
            db.prepare('PRAGMA user_version').get();
        });
        expect(dbSpans().map((span) => span.attributes['diy2.db.kind'])).toEqual([
            'insert',
            'update',
            'delete',
            'pragma',
        ]);
    });
});

describe('D2b span 的 duration 是真实耗时（不是 0）', () => {
    it('查询跑完才开 span，但起点回拨 ⇒ duration 不为 0', async () => {
        // 不自相矛盾：既然被标成「慢」，就不能显示 0ms。
        // 实现是 startChildSpan 的第四个参数（起点回拨）—— 三个出口的 duration_ms
        // 都从 span.startTime 算，所以这一步修的是**所有出口**。
        spans.reset();
        const db = dbWith(0);
        await insideTurn(() => {
            // 真的跑一条**慢查询**（不是外面等）：递归 CTE 生成 20 万行再聚合，
            // 实测几十毫秒。外面忙等没用 —— 计时的区间是 `statement.run()` 本身。
            db.prepare(
                `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 200000)
                 SELECT count(*) AS c FROM seq`,
            ).get();
        });
        const [span] = dbSpans();
        expect(span).toBeDefined();
        const durationMs = span!.duration[0] * 1000 + Math.round(span!.duration[1] / 1_000_000);
        // 不是 0（这才是这条用例的存在意义：曾被算成 0 或 1.7e9 秒）
        expect(durationMs).toBeGreaterThanOrEqual(20);
        // 与手动记的毫秒数是同一个区间，两种算法应当接近
        expect(Math.abs(Number(span!.attributes['diy2.db.ms']) - durationMs)).toBeLessThan(30);
    });
});

describe('D3 不埋 SQL 正文与参数', () => {
    it('span 上只有种类与耗时，没有 SQL、没有参数值', async () => {
        spans.reset();
        const db = dbWith(0);
        const secret = 'SELECT * FROM t WHERE v = ?'; // 正文里带表结构
        await insideTurn(() => db.prepare(secret).all());
        const [span] = dbSpans();
        expect(span).toBeDefined();
        const values = Object.values(span!.attributes).map((value) => String(value));
        // 不含 SQL 正文、不含参数值
        expect(values.some((value) => value.includes('SELECT') || value.includes('WHERE'))).toBe(false);
        // 我们自己只加了这三样（其余是 OTel 的 identity / resource 属性，那本来就该带上）
        const own = Object.keys(span!.attributes).filter((key) => key.startsWith('diy2.db.'));
        expect(own.sort()).toEqual(['diy2.db.kind', 'diy2.db.ms', 'diy2.db.slow']);
    });
});

describe('D4 没有 active turn 时不冒 span', () => {
    it('不在轮里跑（装配 / 迁移期）：慢也不开', async () => {
        spans.reset();
        const db = dbWith(0);
        db.prepare('SELECT * FROM t').all();
        expect(dbSpans()).toHaveLength(0);
    });
});

describe('D5 包一层之后行为不变', () => {
    it('读到的值一样、异常照旧抛、instanceof 仍成立', async () => {
        const wrapped = openDb(':memory:', { onQuery: createSlowQueryObserver({ slowMs: 0 }) });
        expect(wrapped instanceof DatabaseSync).toBe(true);
        wrapped.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
        wrapped.prepare('INSERT INTO t (v) VALUES (?)').run('hello');
        expect(wrapped.prepare('SELECT v FROM t').get()).toEqual({ v: 'hello' });
        expect(() => wrapped.prepare('SELECT * FROM nope').all()).toThrow();
        wrapped.close();
    });

    it('D6 span 的 startTime 是墙钟（epoch），不是单调数（否则落盘成 1970）', async () => {
        spans.reset();
        const db = dbWith(0);
        const before = Date.now();
        await insideTurn(() => db.prepare('SELECT v FROM t').all());
        const [span] = dbSpans();
        expect(span).toBeDefined();
        const startMs = span!.startTime[0] * 1000 + span!.startTime[1] / 1_000_000;
        expect(startMs).toBeGreaterThanOrEqual(before - 50);
        expect(startMs).toBeLessThanOrEqual(Date.now() + 5);
        // 而且时长不能因此废掉（same 尺子两端）：至少是 0，并且没撑成荒唐值
        const durationMs = span!.duration[0] * 1000 + span!.duration[1] / 1_000_000;
        expect(durationMs).toBeGreaterThanOrEqual(0);
        expect(durationMs).toBeLessThan(5000);
    });

    it('`openStore` 真的接上了（不是只造了个没人用的模块）', async () => {
        spans.reset();
        // 动态 import：`openStore` 会跑一整套迁移，放在用例里而不是顶层
        const { openStore } = await import('../src/db');
        const store = openStore(':memory:', { dbTracing: { slowMs: 0 } });
        try {
            await insideTurn(() => store.db.prepare('SELECT count(*) AS n FROM agent_bots').get());
            expect(dbSpans().length).toBeGreaterThan(0);
        } finally {
            store.db.close();
        }
    });
});
