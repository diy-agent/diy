// go-usage.test.ts —— opencode-go 套餐限额 meter（只读 GET /inference/go/v1/usage）。
//
// 判据（#240 调研 §3.B / u241）：
//   · 三窗（rolling / weekly / monthly）各 { status, percent, resetsAt } 原样透出；
//   · 每个账号用自己的 key（`Authorization: Bearer …`）各查一次；
//   · 缓存内不重复打上游（缺省 60s）；`refresh: true` 强制重查；
//   · 403 / 网络错 / 坏响应 → 优雅降级（`error` 字段，不抛），别的账号照旧；
//   · 没有模型配置 / 没有 opencode-go 账号 → 空清单（不抛）。

import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { GoUsageMonitor, parseGoUsage } from '../src/go-usage';

const MODEL_YAML = `stdProviders:
  opencode-go:
    accounts:
      - type: apiKey
        name: chen56
        data:
          value: sk-chen56
      - type: apiKey
        name: aug
        data:
          value: sk-aug
`;

const OK_BODY = JSON.stringify({
    usage: {
        rolling: { status: 'ok', percent: 30, resetsAt: '2026-11-21T15:00:00.000Z' },
        weekly: { status: 'ok', percent: 45, resetsAt: '2026-11-23T00:00:00.000Z' },
        monthly: { status: 'rate-limited', percent: 100, resetsAt: '2026-12-01T00:00:00.000Z' },
    },
});

function jsonResponse(body: string, status = 200): Response {
    return new Response(body, { status, headers: { 'content-type': 'application/json' } });
}

interface Call {
    url: string;
    auth: string | null;
}

function makeFetch(handler: (call: Call) => Response | Promise<Response>): { fetch: typeof globalThis.fetch; calls: Call[] } {
    const calls: Call[] = [];
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const headers = new Headers(init?.headers ?? {});
        const call = { url, auth: headers.get('authorization') };
        calls.push(call);
        return handler(call);
    }) as typeof globalThis.fetch;
    return { fetch, calls };
}

let home: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'diy-go-usage-'));
    writeFileSync(join(home, 'config.yaml'), MODEL_YAML);
    env = { DIY_MODEL_CONFIG: join(home, 'config.yaml') };
});

afterEach(() => {
    /* 临时目录随系统清，不必手动删 */
});

describe('parseGoUsage', () => {
    it('三窗各取 status / percent / resetsAt', () => {
        expect(parseGoUsage(OK_BODY)).toEqual({
            rolling: { status: 'ok', percent: 30, resetsAt: '2026-11-21T15:00:00.000Z' },
            weekly: { status: 'ok', percent: 45, resetsAt: '2026-11-23T00:00:00.000Z' },
            monthly: { status: 'rate-limited', percent: 100, resetsAt: '2026-12-01T00:00:00.000Z' },
        });
    });

    it('坏 JSON / 缺窗 / 字段类型不对 ⇒ undefined（不猜）', () => {
        expect(parseGoUsage('not json')).toBeUndefined();
        expect(parseGoUsage('{}')).toBeUndefined();
        expect(parseGoUsage(JSON.stringify({ usage: { rolling: { status: 'ok', percent: 1 } } }))).toBeUndefined();
        expect(
            parseGoUsage(
                JSON.stringify({
                    usage: {
                        rolling: { status: 'weird', percent: 1, resetsAt: 'x' },
                        weekly: { status: 'ok', percent: 1, resetsAt: 'x' },
                        monthly: { status: 'ok', percent: 1, resetsAt: 'x' },
                    },
                }),
            ),
        ).toBeUndefined();
    });
});

describe('GoUsageMonitor.snapshot', () => {
    it('每个账号用自己那把 key 查一次，三窗原样透出', async () => {
        const { fetch, calls } = makeFetch(() => jsonResponse(OK_BODY));
        const monitor = new GoUsageMonitor({ env, fetch, now: () => 1_000 });
        const snap = await monitor.snapshot();
        expect(snap.accounts.map((item) => item.account)).toEqual(['chen56', 'aug']);
        expect(calls.map((call) => call.auth).sort()).toEqual(['Bearer sk-aug', 'Bearer sk-chen56']);
        expect(calls.every((call) => call.url === 'https://opencode.ai/inference/go/v1/usage')).toBe(true);
        expect(snap.accounts[0]!.meters?.monthly.status).toBe('rate-limited');
        expect(snap.accounts[0]!.meters?.monthly.percent).toBe(100);
        expect(snap.accounts[0]!.error).toBeUndefined();
    });

    it('403 / 网络错 → 该账号带 error，别的账号照旧（不抛）', async () => {
        const { fetch } = makeFetch((call) => {
            if (call.auth === 'Bearer sk-chen56') {
                return jsonResponse(
                    JSON.stringify({ type: 'error', error: { type: 'EntitlementError', message: 'go required' } }),
                    403,
                );
            }
            throw new Error('fetch failed: ECONNRESET');
        });
        const monitor = new GoUsageMonitor({ env, fetch, now: () => 1_000 });
        const snap = await monitor.snapshot();
        const chen = snap.accounts.find((item) => item.account === 'chen56')!;
        const aug = snap.accounts.find((item) => item.account === 'aug')!;
        expect(chen.meters).toBeUndefined();
        expect(chen.error).toContain('403');
        expect(aug.meters).toBeUndefined();
        expect(aug.error).toContain('ECONNRESET');
    });

    it('缓存期内不重复打上游；过缓存 / refresh 才重查', async () => {
        let clock = 1_000;
        const { fetch, calls } = makeFetch(() => jsonResponse(OK_BODY));
        const monitor = new GoUsageMonitor({ env, fetch, now: () => clock, ttlMs: 60_000 });
        await monitor.snapshot();
        expect(calls).toHaveLength(2);
        await monitor.snapshot();
        expect(calls).toHaveLength(2);
        clock += 60_000;
        await monitor.snapshot();
        expect(calls).toHaveLength(4);
        await monitor.snapshot({ refresh: true });
        expect(calls).toHaveLength(6);
    });

    it('没有模型配置 / 没有 opencode-go 账号 ⇒ 空清单，不打上游', async () => {
        const { fetch, calls } = makeFetch(() => jsonResponse(OK_BODY));
        const empty = await new GoUsageMonitor({ env: {}, fetch, now: () => 1_000 }).snapshot();
        expect(empty.accounts).toEqual([]);
        expect(calls).toHaveLength(0);

        const otherHome = mkdtempSync(join(tmpdir(), 'diy-go-usage-empty-'));
        writeFileSync(join(otherHome, 'config.yaml'), 'stdProviders: {}\n');
        const other = await new GoUsageMonitor({
            env: { DIY_MODEL_CONFIG: join(otherHome, 'config.yaml') },
            fetch,
            now: () => 1_000,
        }).snapshot();
        expect(other.accounts).toEqual([]);
        expect(calls).toHaveLength(0);
    });

    it('check 失败保留上一次成功的 meters（stale-while-error），error 说明原因', async () => {
        let fail = false;
        const { fetch } = makeFetch(() =>
            fail ? jsonResponse('{"type":"error"}', 500) : jsonResponse(OK_BODY),
        );
        let clock = 1_000;
        const monitor = new GoUsageMonitor({ env, fetch, now: () => clock, ttlMs: 60_000 });
        await monitor.snapshot();
        fail = true;
        clock += 60_000;
        const snap = await monitor.snapshot();
        expect(snap.accounts[0]!.meters?.rolling.percent).toBe(30);
        expect(snap.accounts[0]!.error).toContain('500');
    });
});
