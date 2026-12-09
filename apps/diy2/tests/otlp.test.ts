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

describe('Langfuse：从 LANGFUSE_* 自动推端点与 Basic 头（2026-12-09）', () => {
    /**
     * 为什么要这一组：Langfuse 官方推荐的就是这三个变量，多数人机器上早配好了。
     * 若还要求人额外手拼 `OTEL_EXPORTER_OTLP_HEADERS`（base64 手写极易错），
     * 错了的症状是 **401 静默刷日志** —— 而不是「没配上」。
     */
    const jp = {
        LANGFUSE_PUBLIC_KEY: 'pk-lf-jp-123',
        LANGFUSE_SECRET_KEY: 'sk-lf-jp-456',
        LANGFUSE_BASE_URL: 'https://jp.cloud.langfuse.com',
    };

    it('三个变量齐 ⇒ 端点按官方规则拼（<base>/api/public/otel/v1/traces）', () => {
        expect(signalEndpointOf(jp, 'traces')).toBe('https://jp.cloud.langfuse.com/api/public/otel/v1/traces');
        expect(signalEndpointOf(jp, 'logs')).toBe('https://jp.cloud.langfuse.com/api/public/otel/v1/logs');
    });

    it('LANGFUSE_HOST 与 LANGFUSE_BASE_URL 两个名字都认（官方两处写法不同）', () => {
        const withHost = { ...jp } as Record<string, string>;
        delete withHost['LANGFUSE_BASE_URL'];
        withHost['LANGFUSE_HOST'] = 'https://us.cloud.langfuse.com';
        expect(signalEndpointOf(withHost, 'traces')).toBe('https://us.cloud.langfuse.com/api/public/otel/v1/traces');
    });

    it('Basic 头就是 base64(pk:sk)，并带 ingestion 版本头', () => {
        const auth = resolveOtlpAuth({ home: '/nonexistent', env: jp, signal: 'traces' });
        expect(auth.source).toBe('langfuse');
        const encoded = auth.headers['Authorization']?.replace('Basic ', '') ?? '';
        // 解回来验：不是「看起来像 base64」就算过
        expect(Buffer.from(encoded, 'base64').toString('utf8')).toBe('pk-lf-jp-123:sk-lf-jp-456');
        expect(auth.headers['x-langfuse-ingestion-version']).toBe('4');
    });

    it('显式的 OTEL_* 永远优先（标准变量写了就是要它生效）', () => {
        const explicit = {
            ...jp,
            OTEL_EXPORTER_OTLP_ENDPOINT: 'https://explicit.example',
            OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=explicit-token',
        };
        expect(signalEndpointOf(explicit, 'traces')).toBe('https://explicit.example/v1/traces');
        expect(resolveOtlpAuth({ home: '/nonexistent', env: explicit })).toMatchObject({
            source: 'env',
            headers: { Authorization: 'explicit-token' },
        });
    });

    it('只有一半 key ⇒ 当没配（半对 credentials 只会换来 401）', () => {
        const half = { LANGFUSE_PUBLIC_KEY: 'pk-lf-only', LANGFUSE_BASE_URL: jp.LANGFUSE_BASE_URL };
        expect(signalEndpointOf(half, 'traces')).toBeUndefined();
        expect(resolveOtlpAuth({ home: '/nonexistent', env: half }).source).toBe('none');
    });

    it('有 key 没 base ⇒ 不猜区域（自建 / 私有区域猜错比不推更坏）', () => {
        const noBase = { LANGFUSE_PUBLIC_KEY: jp.LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY: jp.LANGFUSE_SECRET_KEY };
        expect(signalEndpointOf(noBase, 'traces')).toBeUndefined();
    });
});

describe('Langfuse 凭证也能放文件（不进 shell history / 聊天记录）', () => {
    /**
     * 为什么要有文件这条路：环境变量只对「自己 export 过的那棵进程树」可见 ——
     * 换个 shell、别人的终端、一个已经跑着的实例就都没了；而 secret 又不该进 argv / history。
     */
    it('<home>/langfuse.json 里的三个字段都能生效', () => {
        const home = mkdtempSync(join(tmpdir(), 'lf-file-'));
        writeFileSync(
            join(home, 'langfuse.json'),
            JSON.stringify({ publicKey: 'pk-lf-f', secretKey: 'sk-lf-f', host: 'https://jp.cloud.langfuse.com' }),
        );
        expect(signalEndpointOf({}, 'traces', { home })).toBe('https://jp.cloud.langfuse.com/api/public/otel/v1/traces');
        const auth = resolveOtlpAuth({ home, env: {}, signal: 'traces' });
        expect(auth.source).toBe('langfuse');
        const encoded = auth.headers['Authorization']?.replace('Basic ', '') ?? '';
        expect(Buffer.from(encoded, 'base64').toString('utf8')).toBe('pk-lf-f:sk-lf-f');
        rmSync(home, { recursive: true, force: true });
    });

    it('环境变量优先于文件（env 是更近的一层）', () => {
        const home = mkdtempSync(join(tmpdir(), 'lf-mix-'));
        writeFileSync(
            join(home, 'langfuse.json'),
            JSON.stringify({ publicKey: 'pk-file', secretKey: 'sk-file', host: 'https://jp.cloud.langfuse.com' }),
        );
        const env = { LANGFUSE_PUBLIC_KEY: 'pk-env', LANGFUSE_SECRET_KEY: 'sk-env' };
        const auth = resolveOtlpAuth({ home, env, signal: 'traces' });
        const encoded = auth.headers['Authorization']?.replace('Basic ', '') ?? '';
        expect(Buffer.from(encoded, 'base64').toString('utf8')).toBe('pk-env:sk-env');
        rmSync(home, { recursive: true, force: true });
    });

    it('文件形状不对 / 缺字段 ⇒ 当没配，不抛', () => {
        const home = mkdtempSync(join(tmpdir(), 'lf-bad-'));
        writeFileSync(join(home, 'langfuse.json'), '{"publicKey":"pk-only"}');
        expect(signalEndpointOf({}, 'traces', { home })).toBeUndefined();
        writeFileSync(join(home, 'langfuse.json'), 'not json');
        expect(resolveOtlpAuth({ home, env: {} }).source).toBe('none');
        rmSync(home, { recursive: true, force: true });
    });
});
