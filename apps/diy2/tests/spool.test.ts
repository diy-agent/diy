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

import { listSpool, replaySpool, sendTraceBatch, spoolingSpanExporter } from '../server/spool';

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
        const exporter = spoolingSpanExporter({ dir, send: sendOf(false), log: () => undefined });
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
        const exporter = spoolingSpanExporter({ dir, send: sendOf(true), log: () => undefined });
        await new Promise<void>((resolve) => exporter.export([spanOf('diy2.turn')], () => resolve()));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(await listSpool(dir)).toHaveLength(0);
    });
});

describe('S3 恢复后补发', () => {
    it('按产生顺序补发，成功即删', async () => {
        const failing = spoolingSpanExporter({ dir, send: sendOf(false), log: () => undefined });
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
        const failing = spoolingSpanExporter({ dir, send: sendOf(false), log: () => undefined });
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
        const { redactingSpanExporter } = await import('../server/redact');
        // 装配顺序与 server/trace.ts 一致：redact 在外
        const exporter = redactingSpanExporter(
            spoolingSpanExporter({ dir, send: sendOf(false), log: () => undefined }),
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
        const exporter = spoolingSpanExporter({ dir, send: sendOf(false), maxBatches: 2, log: () => undefined });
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
