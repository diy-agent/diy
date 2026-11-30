// trace-export.test.ts —— 装配层真装上之后，span 真的从 OTLP 出口发出去了（端到端，不吃外网）
//
// 起一个本地 HTTP 收端扮演 OTLP collector（`POST /v1/traces`，JSON 编码），
// 用 `installTracing` 真装 provider + exporter，跑一个 `withTurnSpan`，断言收到的报文里
// 有 `diy2.turn` 且带 turnId 属性。这条验证的是「开关 → exporter → 报文」整条链路，
// 而不是 OTel SDK 自身（那个有它自己的测试）。

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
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

        const tracing = installTracing({
            home: '/tmp/diy2-trace-export-test',
            launch: 'test',
            env: 'test',
            envVars: { OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${String(port)}` },
        });
        expect(tracing.enabled).toBe(true);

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
    }, 15_000);
});
