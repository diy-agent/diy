// trace-log.test.ts —— 端到端硬性质：**一轮里产生的日志行带 trace_id，且与 span 的 traceId 一致**
//
// 这条是「日志 ↔ 调用链」的判据（docs/plans/2026-11-30-otel-traces.md §4.3）：
// 装了 provider + context manager 之后，`FileLogEntry.trace_id` 必须自己长出来 ——
// 不是我们手动往日志里塞的（那样又会漏点），而是 sdk-logs 从 active context 自动带上的。
//
// 用真 provider（InMemorySpanExporter）+ 真日志落地（临时 home 的 jsonl），不吃网络。

import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { installAppLog, type AppLog } from '../server/log';
import { withTurnSpan } from '@diy-agent/entity-runtime';

const home = mkdtempSync(join(tmpdir(), 'diy2-trace-log-'));
const spans = new InMemorySpanExporter();
let appLog: AppLog;
let provider: TracerProvider;

beforeAll(() => {
    // 进程级单例：这里装一次（本文件独立进程，不会污染别的用例）
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: spans })] });
    trace.setGlobalTracerProvider(provider);
    appLog = installAppLog({ home });
});

afterAll(async () => {
    await appLog.shutdown();
    await provider.shutdown();
    rmSync(home, { recursive: true, force: true });
});

describe('trace ↔ log', () => {
    it('turn 里的日志行带同一个 trace_id', async () => {
        const log = appLog.open('test');
        // 注意：日志要在 span 内部发（`withTurnSpan` 的 callback 里）—— 这才是真实路径
        await withTurnSpan({ turnId: 'turn-test', botId: 'bot-test', modelKey: 'm' }, async () => {
            log.info('轮次内的日志');
            return Promise.resolve();
        });
        await appLog.flush();

        // span 出来了
        const finished = spans.getFinishedSpans();
        const turnSpan = finished.find((s) => s.name === 'diy2.turn');
        expect(turnSpan).toBeDefined();
        const traceId = turnSpan!.spanContext().traceId;
        expect(traceId).toMatch(/^[0-9a-f]{32}$/);

        // jsonl 里那一行带的 trace_id 与它一致
        const dir = join(home, 'log', 'app');
        const file = readdirSync(dir).find((name) => name.endsWith('.log'));
        expect(file).toBeDefined();
        const lines = readFileSync(join(dir, file!), 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as { msg: string; trace_id?: string });
        const hit = lines.find((entry) => entry.msg === '轮次内的日志');
        expect(hit?.trace_id).toBe(traceId);
    });

    it('场外的日志（没有 active span）没有 trace_id —— 不能凭空造一个', async () => {
        const log = appLog.open('test');
        log.info('轮次外的日志');
        await appLog.flush();
        const dir = join(home, 'log', 'app');
        const file = readdirSync(dir).find((name) => name.endsWith('.log'))!;
        const lines = readFileSync(join(dir, file), 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as { msg: string; trace_id?: string });
        const hit = lines.find((entry) => entry.msg === '轮次外的日志');
        expect(hit).toBeDefined();
        expect(hit!.trace_id).toBeUndefined();
    });
});
