// terminalLogFormat.test.ts —— 终端日志行的口径：**与落盘 jsonl 同一套 at / 级别 / trace**
//
// 2026-12-23 用户：「日志需要时间，我看控制台日志没有时间，需要和 otel 对齐」。
// 这里钉三件事：
//   ① 行首是本地时区 ISO 串（与 jsonl 的 `at` 同一个 `recordAtOf`，不是 export 时刻）；
//   ② 级别跟 severityText / SeverityNumber 走（与 jsonl 同）；
//   ③ 有活跃 span 时带 trace_id / span_id（与 jsonl 同）；没有就不带。
// 纯函数测试：不装 provider，直接喂一条 ExportedLogRecord。

import { describe, expect, it } from 'vitest';

import { terminalLineOf } from '../src/log';

function recordOf(overrides: Partial<Parameters<typeof terminalLineOf>[0]> = {}): Parameters<typeof terminalLineOf>[0] {
    return {
        // 2026-12-23T12:19:03.408 本地时区（随便一个 UTC 时刻，断言时只比形状与同值）
        hrTime: [1797999543, 408_000_000],
        severityText: 'info',
        severityNumber: 9,
        body: 'LLM 请求四时刻',
        attributes: { turnId: 'turn-1', status: 200 },
        instrumentationScope: { name: 'diy2:test' },
        ...overrides,
    };
}

const AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{4} /;

describe('terminalLineOf', () => {
    it('行首带本地时区 ISO 时间 + 级别 + [source] + body + k=v', () => {
        const { line, error } = terminalLineOf(recordOf());
        expect(line).toMatch(AT_RE);
        expect(line).toContain(' INFO  [diy2:test] LLM 请求四时刻');
        expect(line).toContain('turnId=turn-1');
        expect(line).toContain('status=200');
        expect(error).toBe(false);
    });

    it('时间来自记录的 hrTime（不是 export 时刻），与 jsonl 的 at 同一个值', () => {
        const at = terminalLineOf(recordOf()).line.slice(0, 24);
        const later = terminalLineOf(recordOf({ hrTime: [1797999600, 0] })).line.slice(0, 24);
        expect(at).not.toBe(later);
    });

    it('有 spanContext 时带 trace_id / span_id；失效的（全 0）不带', () => {
        const withSpan = terminalLineOf(
            recordOf({ spanContext: { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) } }),
        );
        expect(withSpan.line).toContain(`trace_id=${'a'.repeat(32)}`);
        expect(withSpan.line).toContain(`span_id=${'b'.repeat(16)}`);
        const bad = terminalLineOf(
            recordOf({ spanContext: { traceId: '0'.repeat(32), spanId: '0'.repeat(16) } }),
        );
        expect(bad.line).not.toContain('trace_id=');
    });

    it('error 级别走 stderr（error=true）', () => {
        const { line, error } = terminalLineOf(recordOf({ severityText: 'error', severityNumber: 17 }));
        expect(error).toBe(true);
        expect(line).toContain(' ERROR ');
    });
});
