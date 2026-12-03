// otlp.test.ts —— 外部 OTLP 出口的来源裁决 + 日志真发出去了（本地收端，不吃外网）
//
// 两件事分开测：
//   ① 纯函数：endpoint 规整 / 认证头三级优先 / 坏输入不抛错（`otlp.ts`）
//   ② 端到端：起一个本地 HTTP 收端扮演 OTLP collector，`installAppLog` 装上，
//      发一条日志，断言 `POST /v1/logs` 收到**且带 Authorization** ——
//      这条链路（凭证文件 → 头 → 上行）正是「接 Logfire 会不会 401」的判据。

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { installAppLog } from '../server/log';
import { CREDENTIALS_FILE, otlpEndpointOf, parseHeaderString, resolveOtlpAuth, signalEndpointOf } from '../server/otlp';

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
        expect(signalEndpointOf({ OTEL_EXPORTER_OTLP_ENDPOINT: 'https://logfire-us.pydantic.dev' }, 'logs')).toBe(
            'https://logfire-us.pydantic.dev/v1/logs',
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

describe('resolveOtlpAuth（三级优先）', () => {
    const home = mkdtempSync(join(tmpdir(), 'diy2-otlp-auth-'));
    afterAll(() => rmSync(home, { recursive: true, force: true }));

    it('env 优先：给了 `OTEL_EXPORTER_OTLP_HEADERS` 就用它，不看文件', () => {
        writeFileSync(join(home, CREDENTIALS_FILE), JSON.stringify({ token: 'file-token' }));
        const auth = resolveOtlpAuth({ home, env: { OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=env-token' } });
        expect(auth).toMatchObject({ source: 'env', headers: { Authorization: 'env-token' } });
    });

    it('单信号头优先（OTel 规范：`_LOGS_HEADERS` / `_TRACES_HEADERS`）', () => {
        const auth = resolveOtlpAuth({
            home,
            signal: 'logs',
            env: {
                OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=generic',
                OTEL_EXPORTER_OTLP_LOGS_HEADERS: 'Authorization=logs-only',
            },
        });
        expect(auth).toMatchObject({ source: 'env', headers: { Authorization: 'logs-only' } });
    });

    it('没有 env 时读 `<home>/logfire.json` 的 token', () => {
        const auth = resolveOtlpAuth({ home, env: {} });
        expect(auth).toMatchObject({ source: 'home', headers: { Authorization: 'file-token' } });
    });

    it('文件没有 / 形状不对 ⇒ 不带认证头（自建 collector 本来也不需要）', () => {
        const empty = mkdtempSync(join(tmpdir(), 'diy2-otlp-nofile-'));
        try {
            expect(resolveOtlpAuth({ home: empty, env: {} })).toMatchObject({ source: 'none', headers: {} });
            writeFileSync(join(empty, CREDENTIALS_FILE), 'not json');
            expect(resolveOtlpAuth({ home: empty, env: {} })).toMatchObject({ source: 'none', headers: {} });
            writeFileSync(join(empty, CREDENTIALS_FILE), JSON.stringify({ token: '' }));
            expect(resolveOtlpAuth({ home: empty, env: {} })).toMatchObject({ source: 'none', headers: {} });
        } finally {
            rmSync(empty, { recursive: true, force: true });
        }
    });

    it('env 写了但一个键都解析不出来 ⇒ `invalid`（让启动行喊一声，不静默退回文件）', () => {
        const auth = resolveOtlpAuth({ home, env: { OTEL_EXPORTER_OTLP_HEADERS: 'garbage' } });
        expect(auth.source).toBe('invalid');
        expect(auth.headers).toEqual({});
        expect(auth.problem).toContain('OTEL_EXPORTER_OTLP_HEADERS');
    });
});

describe('installAppLog → OTLP /v1/logs', () => {
    it('给了 endpoint 就把日志发出去，且带凭证文件里的 Authorization', async () => {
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

        const home = mkdtempSync(join(tmpdir(), 'diy2-log-otlp-'));
        writeFileSync(join(home, CREDENTIALS_FILE), JSON.stringify({ token: 'ln_test_token' }));
        const appLog = installAppLog({
            home,
            envVars: { OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${String(port)}` },
        });
        expect(appLog.otlp).toBe(`http://127.0.0.1:${String(port)}/v1/logs`);
        expect(appLog.authSource).toBe('home');

        appLog.open('otlp-test').info('外送一条日志 {probe}', { probe: 'ok' });
        await appLog.flush();
        await new Promise((resolve) => setTimeout(resolve, 300));
        await appLog.shutdown();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(home, { recursive: true, force: true });

        const logs = seen.filter((item) => item.url === '/v1/logs');
        expect(logs.length).toBeGreaterThan(0);
        expect(logs.some((item) => item.auth === 'ln_test_token')).toBe(true);
        expect(logs.some((item) => item.body.includes('外送一条日志'))).toBe(true);
    }, 15_000);
});
