// otlp.test.ts —— 标准 OTel 环境变量解析 + 日志从标准出口发出去（本地收端，不吃外网）
//
// 只认证标准 `OTEL_EXPORTER_OTLP_*`；外送具体后端（Langfuse 等）归 dev。

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { installAppLog } from '../src/log';
import { otlpEndpointOf, parseHeaderString, resolveOtlpAuth, signalEndpointOf } from '../src/otlp';

describe('parseHeaderString（标准 `k=v,k2=v2`）', () => {
    it('两对键值', () => {
        expect(parseHeaderString('Authorization=abc,X-Team=ops')).toEqual({ Authorization: 'abc', 'X-Team': 'ops' });
    });

    it('双引号里的逗号不算分隔', () => {
        expect(parseHeaderString('a="x,y",b=z')).toEqual({ a: 'x,y', b: 'z' });
    });

    it('坏掉的对跳过而不是抛错（观测是旁路，手抖不该带崩启动）', () => {
        expect(parseHeaderString('a=1,garbage,b=2')).toEqual({ a: '1', b: '2' });
    });
});

describe('endpoint 规整（trace 与 log 共用同一口径）', () => {
    it('缺省不开；给了就补 `/v1/<signal>` 并去掉尾斜杠', () => {
        expect(signalEndpointOf({}, 'logs')).toBeUndefined();
        expect(signalEndpointOf({ OTEL_EXPORTER_OTLP_ENDPOINT: 'https://collector.example' }, 'logs')).toBe(
            'https://collector.example/v1/logs',
        );
        expect(signalEndpointOf({ OTEL_EXPORTER_OTLP_ENDPOINT: 'https://x/' }, 'traces')).toBe('https://x/v1/traces');
    });

    it('单信号覆盖优先于总 endpoint（OTel 规范：`_LOGS_ENDPOINT` / `_TRACES_ENDPOINT`）', () => {
        const env = {
            OTEL_EXPORTER_OTLP_ENDPOINT: 'https://base',
            OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: 'https://logs-only',
        };
        expect(signalEndpointOf(env, 'logs')).toBe('https://logs-only');
        expect(signalEndpointOf(env, 'traces')).toBe('https://base/v1/traces');
    });

    it('otlpEndpointOf：空串当没给', () => {
        expect(otlpEndpointOf({ OTEL_EXPORTER_OTLP_ENDPOINT: '  ' })).toBeUndefined();
    });
});

describe('resolveOtlpAuth（只认标准 HEADERS）', () => {
    it('单信号头优先（OTel 规范：`_LOGS_HEADERS` / `_TRACES_HEADERS`）', () => {
        const auth = resolveOtlpAuth({
            signal: 'logs',
            env: {
                OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=generic',
                OTEL_EXPORTER_OTLP_LOGS_HEADERS: 'Authorization=logs-only',
            },
        });
        expect(auth).toMatchObject({ source: 'env', headers: { Authorization: 'logs-only' } });
    });

    it('没给 HEADERS ⇒ 不带认证头（自建 collector 本来也不需要）', () => {
        expect(resolveOtlpAuth({ env: {} })).toMatchObject({ source: 'none', headers: {} });
    });

    it('env 写了但一个键都解析不出来 ⇒ `invalid`（让启动行喊一声）', () => {
        const auth = resolveOtlpAuth({ env: { OTEL_EXPORTER_OTLP_HEADERS: 'garbage' } });
        expect(auth.source).toBe('invalid');
        expect(auth.headers).toEqual({});
        expect(auth.problem).toContain('OTEL_EXPORTER_OTLP_HEADERS');
    });
});

describe('installAppLog → 标准 OTLP /v1/logs', () => {
    const home = mkdtempSync(join(tmpdir(), 'diy2-log-otlp-'));
    afterAll(() => rmSync(home, { recursive: true, force: true }));

    it('给了标准 endpoint + headers 就把日志发出去', async () => {
        const seen: { url: string; auth: string | undefined; body: string }[] = [];
        const server: Server = createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on('data', (chunk: Buffer) => chunks.push(chunk));
            req.on('end', () => {
                seen.push({
                    url: req.url ?? '',
                    auth: req.headers['authorization'],
                    body: Buffer.concat(chunks).toString('utf8'),
                });
                res.writeHead(200, { 'content-type': 'application/x-protobuf' });
                res.end();
            });
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = (server.address() as AddressInfo).port;

        const appLog = installAppLog({
            home,
            envVars: {
                OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${String(port)}`,
                OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer test-token',
            },
        });
        expect(appLog.otlp).toBe(`http://127.0.0.1:${String(port)}/v1/logs`);

        appLog.open('otlp-test').info('外送一条日志 {probe}', { probe: 'ok' });
        await appLog.flush();
        await new Promise((resolve) => setTimeout(resolve, 300));
        await appLog.shutdown();
        await new Promise<void>((resolve) => server.close(() => resolve()));

        const logs = seen.filter((item) => item.url === '/v1/logs');
        expect(logs.length).toBeGreaterThan(0);
        expect(logs.some((item) => item.auth === 'Bearer test-token')).toBe(true);
        expect(logs.some((item) => item.body.includes('外送一条日志'))).toBe(true);
    }, 15_000);
});
