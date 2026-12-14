// trace-export.test.ts —— 装配层真装上之后，span 真的从 OTLP 出口发出去了（端到端，不吃外网）
//
// 起一个本地 HTTP 收端扮演 OTLP collector（`POST /v1/traces`，JSON 编码），
// 用 `installTracing` 真装 provider + exporter，跑一个 `withTurnSpan`，断言：
//   ① 本地文件出口（自包含）落了 `diy2.turn`；
//   ② 给了 endpoint 时 OTLP 收端也收到同一条。
// 这条验证的是「开关 → 两个 exporter → 两条出口」整条链路，而不是 OTel SDK 自身。

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { installTracing } from '../server/trace';
import { withTurnSpan } from '@diy-agent/entity-runtime';

describe('installTracing → OTLP', () => {
    it('diy2.turn span 能从 /v1/traces 发出去（带 turnId 属性）', async () => {
        const bodies: string[] = [];
        const server: Server = createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on('data', (chunk: Buffer) => chunks.push(chunk));
            req.on('end', () => {
                bodies.push(Buffer.concat(chunks).toString('utf8'));
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end('{}');
            });
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = (server.address() as AddressInfo).port;

        const home = mkdtempSync(join(tmpdir(), 'diy2-trace-export-'));
        const tracing = installTracing({
            home,
            launch: 'test',
            env: 'test',
            // 测试一律全采（真实配置里这个布尔由 `config.traceSampleAll` 给）
            sampleAll: true,
            envVars: { OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${String(port)}` },
        });
        expect(tracing.enabled).toBe(true);
        expect(tracing.dir).toBe(join(home, 'log', 'trace'));

        await withTurnSpan({ turnId: 'turn-export-test', botId: 'bot-1' }, async () => Promise.resolve());
        await tracing.shutdown();
        await new Promise<void>((resolve) => server.close(() => resolve()));

        // OTLP/JSON：resourceSpans[].scopeSpans[].spans[]
        const spans = bodies
            .flatMap((body) => JSON.parse(body) as { resourceSpans?: Array<{ scopeSpans?: Array<{ spans?: unknown[] }> }> })
            .flatMap((payload) => payload.resourceSpans ?? [])
            .flatMap((rs) => rs.scopeSpans ?? [])
            .flatMap((ss) => (ss.spans ?? []) as Array<{ name: string; attributes?: Array<{ key: string; value: unknown }> }>);
        const turn = spans.find((span) => span.name === 'diy2.turn');
        expect(turn).toBeDefined();
        const attr = turn!.attributes?.find((entry) => entry.key === 'diy2.turn.id');
        expect(attr?.value).toBeDefined();

        // ① 本地文件出口：同一批 span 也落了 jsonl（自包含的关键）
        const dir = join(home, 'log', 'trace');
        const file = readdirSync(dir).find((name) => name.endsWith('.jsonl'));
        expect(file).toBeDefined();
        const lines = readFileSync(join(dir, file!), 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as { name: string; trace_id: string; attrs?: Record<string, unknown> });
        const local = lines.find((entry) => entry.name === 'diy2.turn');
        expect(local).toBeDefined();
        expect(local!.trace_id).toMatch(/^[0-9a-f]{32}$/);
        expect(local!.attrs?.['diy2.turn.id']).toBe('turn-export-test');

        // ② 两条出口说的是同一件事（同一条 span 的 trace_id 应当一致）
        const remote = turn as { traceId?: string };
        if (remote.traceId !== undefined) expect(remote.traceId).toBe(local!.trace_id);
        rmSync(home, { recursive: true, force: true });
    }, 15_000);
});
