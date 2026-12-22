// spool.test.ts —— 离线不丢、恢复后补发（u4 的验收）。
//
// 为什么必须测：SDK 的 `BatchSpanProcessor` **重试有限次之后就把整批 span 丢掉**，
// 只在 diag 里留一句 `Failed to export`。「断网几分钟 / 后端重启」正是它丢东西的时刻。
//
// 判据（每条对应一个会静默丢数据的动作）：
//   S1 endpoint 不通 ⇒ 批次留在盘上（**且是真实的 OTLP 请求体**，不是本项目的 jsonl 形状）
//   S2 endpoint 通了 ⇒ 盘上那份被删（不无限增长）
//   S3 恢复后 `replaySpool` 能补发，成功即删
//   S4 补发途中再断 ⇒ **失败即停**，剩下的留着（下次再试）
//   S5 spool 里存的是**已脱敏**的请求体（装配顺序 redact 在内、spool 在外）

import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DEFAULT_MAX_FAILURES, ExportGuard } from '@diy-agent/diy2-runtime';
import {
    DEFAULT_MAX_BATCHES,
    DEFAULT_MAX_BYTES,
    HttpExportError,
    listSpool,
    probeOtlpEndpoint,
    replaySpool,
    sendTraceBatch,
    spoolingSpanExporter,
} from '../src/spool';

let dir: string;

beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'diy2-spool-'));
});

afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
});

/** 造一条最小可序列化的 span（`JsonTraceSerializer` 只读这些字段） */
function spanOf(name: string): ReadableSpan {
    return {
        name,
        kind: 0,
        spanContext: () => ({ traceId: 'a'.repeat(32), spanId: name.padEnd(16, '0').slice(0, 16), traceFlags: 1 }),
        startTime: [1_700_000_000, 0],
        endTime: [1_700_000_001, 0],
        attributes: { 'gen_ai.input.messages': 'sentinel-content' },
        events: [],
        links: [],
        status: { code: 0 },
        duration: [1, 0],
        ended: true,
        resource: resourceFromAttributes({ 'service.name': 'diy2' }),
        instrumentationScope: { name: 'test' },
        droppedAttributesCount: 0,
        droppedEventsCount: 0,
        droppedLinksCount: 0,
    } as unknown as ReadableSpan;
}

/** 下游替身：`ok` 决定这条请求算送到还是没送到 */
function sendOf(ok: boolean, seen?: string[]): (body: string) => Promise<void> {
    return async (body: string) => {
        const parsed = JSON.parse(body) as { resourceSpans: { scopeSpans: { spans: { name: string }[] }[] }[] };
        seen?.push(parsed.resourceSpans[0]!.scopeSpans[0]!.spans[0]!.name);
        if (!ok) throw new Error('offline');
    };
}

describe('S1 发不出去就留在盘上', () => {
    it('失败时批次保留，且内容是真的 OTLP 请求体', async () => {
        const exporter = spoolingSpanExporter({
            maxBatches: DEFAULT_MAX_BATCHES,
            maxBytes: DEFAULT_MAX_BYTES,
            dir,
            send: sendOf(false),
            log: () => undefined,
        });
        await new Promise<void>((resolve) => exporter.export([spanOf('diy2.turn')], () => resolve()));
        // spool 写盘是异步的：等一拍
        await new Promise((resolve) => setTimeout(resolve, 50));

        const batches = await listSpool(dir);
        expect(batches).toHaveLength(1);
        // 判据：是 OTLP/JSON（`resourceSpans[].scopeSpans[].spans[]`），不是本项目的 jsonl 形状
        const body = await readFile(batches[0]!.file, 'utf8');
        const parsed = JSON.parse(body) as { resourceSpans?: unknown[] };
        expect(Array.isArray(parsed.resourceSpans)).toBe(true);
        expect(body).toContain('gen_ai.input.messages');
    });
});

describe('S2 发出去就删', () => {
    it('成功时盘上不留东西（否则会无限增长）', async () => {
        const exporter = spoolingSpanExporter({
            maxBatches: DEFAULT_MAX_BATCHES,
            maxBytes: DEFAULT_MAX_BYTES,
            dir,
            send: sendOf(true),
            log: () => undefined,
        });
        await new Promise<void>((resolve) => exporter.export([spanOf('diy2.turn')], () => resolve()));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(await listSpool(dir)).toHaveLength(0);
    });
});

describe('S3 恢复后补发', () => {
    it('按产生顺序补发，成功即删', async () => {
        const failing = spoolingSpanExporter({
            maxBatches: DEFAULT_MAX_BATCHES,
            maxBytes: DEFAULT_MAX_BYTES,
            dir,
            send: sendOf(false),
            log: () => undefined,
        });
        for (const name of ['diy2.turn', 'diy2.step', 'diy2.llm.request']) {
            await new Promise<void>((resolve) => failing.export([spanOf(name)], () => resolve()));
            // 文件名带毫秒时间戳：隔开才排得出顺序
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(await listSpool(dir)).toHaveLength(3);

        const sentNames: string[] = [];
        const result = await replaySpool(dir, async (body) => {
            const parsed = JSON.parse(body) as {
                resourceSpans: { scopeSpans: { spans: { name: string }[] }[] }[];
            };
            sentNames.push(parsed.resourceSpans[0]!.scopeSpans[0]!.spans[0]!.name);
        });

        expect(result.sent).toBe(3);
        expect(result.kept).toBe(0);
        // 顺序 = 产生顺序（重发乱序会让瀑布图错乱）
        expect(sentNames).toEqual(['diy2.turn', 'diy2.step', 'diy2.llm.request']);
        expect(await listSpool(dir)).toHaveLength(0);
    });
});

describe('S4 补发途中再断：失败即停，剩下的留着', () => {
    it('第一批发成功后后端挂了 ⇒ 后面不再硬发', async () => {
        const failing = spoolingSpanExporter({
            maxBatches: DEFAULT_MAX_BATCHES,
            maxBytes: DEFAULT_MAX_BYTES,
            dir,
            send: sendOf(false),
            log: () => undefined,
        });
        for (const name of ['a0', 'a1', 'a2']) {
            await new Promise<void>((resolve) => failing.export([spanOf(name)], () => resolve()));
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        await new Promise((resolve) => setTimeout(resolve, 50));

        let calls = 0;
        const result = await replaySpool(dir, async () => {
            calls += 1;
            if (calls > 1) throw new Error('still offline');
        });

        expect(result.sent).toBe(1);
        expect(result.kept).toBe(2);
        expect(result.error).toContain('still offline');
        // 没硬发第 3 次（后端不通时继续发只是白等）
        expect(calls).toBe(2);
        expect(await listSpool(dir)).toHaveLength(2);
    });
});

describe('S5 spool 里存的是脱敏后的请求体', () => {
    it('装配顺序 redact 在内 ⇒ 盘上没有真机路径', async () => {
        // 动态 import：装配层两个包的顺序就是上线顺序
        const { redactingSpanExporter } = await import('@diy-agent/diy2-runtime');
        // 装配顺序与 server/trace.ts 一致：redact 在外
        const exporter = redactingSpanExporter(
            spoolingSpanExporter({
                maxBatches: DEFAULT_MAX_BATCHES,
                maxBytes: DEFAULT_MAX_BYTES,
                dir,
                send: sendOf(false),
                log: () => undefined,
            }),
        );
        const span = spanOf('diy2.turn');
        (span as unknown as { attributes: Record<string, unknown> }).attributes = {
            'diy2.home': '/Users/ccc/.diy2',
            'gen_ai.input.messages': '失败于 /Users/ccc/git/x.ts',
        };
        await new Promise<void>((resolve) => exporter.export([span], () => resolve()));
        await new Promise((resolve) => setTimeout(resolve, 50));

        const batches = await listSpool(dir);
        const body = await readFile(batches[0]!.file, 'utf8');
        // 补发不能绕过脱敏 —— 反过来（spool 在内）会在磁盘上留一份原始正文
        expect(body).not.toContain('/Users/ccc');
        expect(body).toContain('<abs>/x.ts');
    });
});

describe('S6 上限：超了删最老的', () => {
    it('maxBatches=2 ⇒ 只留最后两批', async () => {
        const exporter = spoolingSpanExporter({
            maxBytes: DEFAULT_MAX_BYTES,
            dir,
            send: sendOf(false),
            maxBatches: 2,
            log: () => undefined,
        });
        for (const name of ['b0', 'b1', 'b2']) {
            await new Promise<void>((resolve) => exporter.export([spanOf(name)], () => resolve()));
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        // prune 是异步 fire-and-forget：给足时间
        await new Promise((resolve) => setTimeout(resolve, 200));
        const names = await readdir(dir);
        expect(names.length).toBeLessThanOrEqual(2);
    });
});

describe('sendTraceBatch：只认 2xx', () => {
    it('500 算没送到（留着下次再试）', async () => {
        const fake = (async () => new Response('', { status: 500 })) as unknown as typeof globalThis.fetch;
        await expect(sendTraceBatch('http://x/v1/traces', {}, '{}', fake)).rejects.toThrow('HTTP 500');
    });

    it('200 算送到了', async () => {
        const fake = (async () => new Response('{}', { status: 200 })) as unknown as typeof globalThis.fetch;
        await expect(sendTraceBatch('http://x/v1/traces', {}, '{}', fake)).resolves.toBeUndefined();
    });

    it('带着认证头发（自建 collector 不要，Logfire 之类要）', async () => {
        let seen: Record<string, string> = {};
        const fake = (async (_url: RequestInfo | URL, init?: RequestInit) => {
            seen = init?.headers as Record<string, string>;
            return new Response('{}', { status: 200 });
        }) as unknown as typeof globalThis.fetch;
        await sendTraceBatch('http://x/v1/traces', { authorization: 'tok' }, '{}', fake);
        expect(seen['authorization']).toBe('tok');
        expect(seen['content-type']).toBe('application/json');
    });
});

describe('probeOtlpEndpoint：把「通没通」的四种原因分开', () => {
    const fake = (status: number, body = '{}'): typeof globalThis.fetch =>
        (async () => new Response(body, { status })) as unknown as typeof globalThis.fetch;

    it('200 ⇒ 通了', async () => {
        const r = await probeOtlpEndpoint({
            endpoint: 'http://x/v1/traces',
            headers: {},
            authSource: 'env',
            fetchImpl: fake(200),
        });
        expect(r.status).toBe(200);
        expect(r.verdict).toContain('通了');
    });

    it('401 ⇒ 认证没过，并带回后端原话（区域错 / key 错都靠它分）', async () => {
        const body = '{"message":"Invalid credentials. Confirm that you\'ve configured the correct host."}';
        const r = await probeOtlpEndpoint({
            endpoint: 'http://x/v1/traces',
            headers: {},
            authSource: 'langfuse',
            fetchImpl: fake(401, body),
        });
        expect(r.verdict).toContain('认证没过');
        expect(r.detail).toContain('Invalid credentials');
    });

    it('404 ⇒ 端点路径拼错（不是 key 的问题）', async () => {
        const r = await probeOtlpEndpoint({
            endpoint: 'http://x/wrong',
            headers: {},
            authSource: 'env',
            fetchImpl: fake(404),
        });
        expect(r.verdict).toContain('端点路径不存在');
    });

    it('连不上 ⇒ 说清是网络，不是 key', async () => {
        const boom = (async () => {
            throw new TypeError('fetch failed');
        }) as unknown as typeof globalThis.fetch;
        const r = await probeOtlpEndpoint({
            endpoint: 'http://x/v1/traces',
            headers: {},
            authSource: 'env',
            fetchImpl: boom,
        });
        expect(r.status).toBeUndefined();
        expect(r.verdict).toContain('连不上');
    });

    it('发的是空批次（探针不该产生任何 span）', async () => {
        let body = '';
        const spy = (async (_u: RequestInfo | URL, init?: RequestInit) => {
            body = String(init?.body ?? '');
            return new Response('{}', { status: 200 });
        }) as unknown as typeof globalThis.fetch;
        await probeOtlpEndpoint({ endpoint: 'http://x/v1/traces', headers: {}, authSource: 'none', fetchImpl: spy });
        expect(JSON.parse(body)).toEqual({ resourceSpans: [] });
    });
});

// ── 熔断（##110，2026-12-15）：真机那次 403 把 spool 顶满 200 批、日志刷了 200 行 ──

describe('S7 永久拒绝（403）不落盘、不刷屏', () => {
    it('一次 403 就挂起：批次不留在盘上，后续 export 既不写盘也不调 send', async () => {
        let sends = 0;
        const guard = new ExportGuard({
            home: dir,
            signal: 'traces',
            name: 'langfuse',
            endpoint: 'http://x/v1/traces',
            maxFailures: 3,
            cooldownMs: 10 * 60_000,
        });
        const exporter = spoolingSpanExporter({
            maxBatches: DEFAULT_MAX_BATCHES,
            maxBytes: DEFAULT_MAX_BYTES,
            dir,
            send: async () => {
                sends += 1;
                throw new HttpExportError(403, 'HTTP 403 Forbidden — Ingestion suspended: Usage threshold exceeded');
            },
            guard,
            log: () => undefined,
        });
        await new Promise<void>((resolve) => exporter.export([spanOf('diy2.turn')], () => resolve()));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(sends).toBe(1);
        expect(guard.status().health).toBe('suspended');
        // 永久拒绝的批次**不留**：重试一百次还是 403，留着只是占盘（正是那次泄漏的形状）
        expect(await listSpool(dir)).toHaveLength(0);

        for (let i = 0; i < 5; i += 1) {
            await new Promise<void>((resolve) => exporter.export([spanOf(`later${String(i)}`)], () => resolve()));
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(sends).toBe(1); // 挂起期间不再敲后端
        expect(await listSpool(dir)).toHaveLength(0); // 也不再写 spool
    });

    it('挂起中 replaySpool 也跳过（不每启动一次就把积压再打一遍）', async () => {
        const guard = new ExportGuard({
            maxFailures: DEFAULT_MAX_FAILURES,
            home: dir,
            signal: 'traces',
            name: 'langfuse',
            endpoint: 'http://x/v1/traces',
            cooldownMs: 10 * 60_000,
        });
        const failing = spoolingSpanExporter({
            maxBatches: DEFAULT_MAX_BATCHES,
            maxBytes: DEFAULT_MAX_BYTES,
            dir,
            send: sendOf(false),
            log: () => undefined,
            guard,
        });
        // 先落一批（不用 guard 那一条路的沉默：这里用 guard 但只失败 1 次 → 暂态不挂起）
        await new Promise<void>((resolve) => failing.export([spanOf('a')], () => resolve()));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(await listSpool(dir)).toHaveLength(1);

        guard.recordFailure(new HttpExportError(403, 'HTTP 403')); // 模拟后端配额超限
        let called = false;
        const result = await replaySpool(
            dir,
            async () => {
                called = true;
            },
            () => undefined,
            guard,
        );
        expect(called).toBe(false);
        expect(result.kept).toBe(1);
        expect(await listSpool(dir)).toHaveLength(1); // 积压留着（升级后还能补）
    });
});

describe('S8 暂态失败连续 3 次才挂起（挂起前照旧留批次）', () => {
    it('500 两次 → 留 2 批；第三次挂起后不再写不发', async () => {
        let sends = 0;
        const guard = new ExportGuard({
            home: dir,
            signal: 'traces',
            name: 'langfuse',
            endpoint: 'http://x/v1/traces',
            maxFailures: 3,
            cooldownMs: 10 * 60_000,
        });
        const exporter = spoolingSpanExporter({
            maxBatches: DEFAULT_MAX_BATCHES,
            maxBytes: DEFAULT_MAX_BYTES,
            dir,
            send: async () => {
                sends += 1;
                throw new HttpExportError(500, 'HTTP 500 Internal Server Error');
            },
            guard,
            log: () => undefined,
        });
        for (const name of ['a', 'b']) {
            await new Promise<void>((resolve) => exporter.export([spanOf(name)], () => resolve()));
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(guard.status().health).toBe('ok');
        expect(await listSpool(dir)).toHaveLength(2);

        await new Promise<void>((resolve) => exporter.export([spanOf('c')], () => resolve()));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(guard.status().health).toBe('suspended');
        expect(sends).toBe(3);
        expect(await listSpool(dir)).toHaveLength(3); // 暂态：这一批留着，补发还要

        await new Promise<void>((resolve) => exporter.export([spanOf('d')], () => resolve()));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(sends).toBe(3);
        expect(await listSpool(dir)).toHaveLength(3);
    });
});

describe('sendTraceBatch 的 403 带状态码与后端原话', () => {
    it('抛 HttpExportError（status=403）并带上 Ingestion suspended 那句', async () => {
        const fake = (async () =>
            new Response(JSON.stringify({ message: 'Ingestion suspended: Usage threshold exceeded' }), {
                status: 403,
                statusText: 'Forbidden',
            })) as unknown as typeof globalThis.fetch;
        await expect(sendTraceBatch('http://x/v1/traces', {}, '{}', fake)).rejects.toMatchObject({
            status: 403,
        });
        try {
            await sendTraceBatch('http://x/v1/traces', {}, '{}', fake);
        } catch (error) {
            expect(error).toBeInstanceOf(HttpExportError);
            expect((error as Error).message).toContain('HTTP 403');
            expect((error as Error).message).toContain('Ingestion suspended');
        }
    });
});
