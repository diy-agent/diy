// export-guard.test.ts —— 外送出口的熔断（##110，2026-12-15）。
//
// 判据（每条对着真机出过的事）：
//   G1 永久拒绝（403 / 401）→ **一次**就挂起（同一个请求重试一百次也是 403）
//   G2 暂态失败（网络 / 5xx / 429 / 408）→ 连续 maxFailures 次才挂起，中途成功清零
//   G3 挂起期间 allow() = false；冷却到点放一次试探；成功恢复，失败再等一个冷却
//   G4 只在状态**迁移**时喊日志（不每批刷屏）
//   G5 注册表按 home 分开；listExportStatuses 给出服务处要的那几列
//   G6 三种错误形状都能认：HttpExportError（status）/ OTel OTLPExporterError（code）/ 消息里的 HTTP 403

import { afterEach, describe, expect, it } from 'vitest';

import {
    ExportGuard,
    exportGuardOf,
    isPermanentExportError,
    listExportStatuses,
    registerExportGuard,
    resetExportGuards,
    statusOfExportError,
} from '../src/export-guard';
import { HttpExportError } from '@diy-agent/diy2-storage';

function makeGuard(home = '/tmp/home-a', clock?: { now: number }) {
    const logs: { level: string; message: string }[] = [];
    const state = clock ?? { now: 1_000_000 };
    const guard = new ExportGuard({
        home,
        signal: 'traces',
        name: 'langfuse',
        endpoint: 'https://jp.cloud.langfuse.com/api/public/otel/v1/traces',
        maxFailures: 3,
        cooldownMs: 10 * 60_000,
        log: (level, message) => logs.push({ level, message }),
        now: () => state.now,
    });
    return { guard, logs, state };
}

afterEach(() => {
    resetExportGuards();
});

describe('G1 永久拒绝一次就挂起', () => {
    it('403（Langfuse 配额超限）→ 第一次失败就 suspended', () => {
        const { guard, logs } = makeGuard();
        expect(guard.allow()).toBe(true);
        const verdict = guard.recordFailure(
            new HttpExportError(403, 'HTTP 403 Forbidden — Ingestion suspended: Usage threshold exceeded'),
        );
        expect(verdict.permanent).toBe(true);
        expect(verdict.newlySuspended).toBe(true);
        expect(verdict.suspended).toBe(true);
        expect(guard.allow()).toBe(false);
        expect(guard.status().health).toBe('suspended');
        expect(guard.status().message).toContain('Ingestion suspended');
        // 只喊一句挂起
        expect(logs).toEqual([expect.objectContaining({ level: 'warn' })]);
    });

    it('401 认证没过也是永久拒绝', () => {
        const { guard } = makeGuard();
        const verdict = guard.recordFailure(new HttpExportError(401, 'HTTP 401 Unauthorized'));
        expect(verdict.permanent).toBe(true);
        expect(guard.status().health).toBe('suspended');
    });
});

describe('G2 暂态失败连续 maxFailures 次才挂起', () => {
    it('500 两次不挂起（批次还留着下次重试），第三次才挂起', () => {
        const { guard } = makeGuard();
        expect(guard.recordFailure(new HttpExportError(500, 'HTTP 500')).suspended).toBe(false);
        expect(guard.recordFailure(new HttpExportError(503, 'HTTP 503')).suspended).toBe(false);
        expect(guard.allow()).toBe(true);
        const third = guard.recordFailure(new HttpExportError(500, 'HTTP 500'));
        expect(third.suspended).toBe(true);
        expect(third.newlySuspended).toBe(true);
        expect(guard.allow()).toBe(false);
    });

    it('中途成功会把计数清零（不是累计失败）', () => {
        const { guard } = makeGuard();
        guard.recordFailure(new Error('ECONNREFUSED'));
        guard.recordFailure(new Error('ECONNREFUSED'));
        guard.recordSuccess();
        expect(guard.status().consecutiveFailures).toBe(0);
        guard.recordFailure(new Error('ECONNREFUSED'));
        expect(guard.status().health).toBe('ok');
    });

    it('失败回执没带 error 时不把人话写成 undefined', () => {
        const { guard } = makeGuard();
        guard.recordFailure(undefined);
        expect(guard.status().message).toBe('外送失败（没有错误信息）');
    });

    it('429 / 408 算暂态（限流 / 超时，下次再试比丢掉强）', () => {
        expect(isPermanentExportError(new HttpExportError(429, 'HTTP 429'))).toBe(false);
        expect(isPermanentExportError(new HttpExportError(408, 'HTTP 408'))).toBe(false);
        expect(isPermanentExportError(new HttpExportError(400, 'HTTP 400'))).toBe(true);
    });
});

describe('G3 冷却后放一次试探；成功恢复，失败再等一个冷却', () => {
    it('挂起后 10 分钟内不发；到点 allow() 放行；成功即恢复并喊一句', () => {
        const { guard, logs, state } = makeGuard();
        guard.recordFailure(new HttpExportError(403, 'HTTP 403 — quota'));
        expect(guard.allow()).toBe(false);

        state.now += 9 * 60_000;
        expect(guard.allow()).toBe(false);

        state.now += 2 * 60_000; // 超过 10 分钟
        expect(guard.allow()).toBe(true); // 放一次试探

        guard.recordSuccess();
        expect(guard.allow()).toBe(true);
        expect(guard.status().health).toBe('ok');
        expect(guard.status().message).toBeNull();
        expect(logs.map((entry) => entry.level)).toEqual(['warn', 'info']);
    });

    it('试探再失败：继续挂起，冷却从这次失败重新算起', () => {
        const { guard, logs, state } = makeGuard();
        guard.recordFailure(new HttpExportError(403, 'HTTP 403 — quota'));
        state.now += 11 * 60_000;
        expect(guard.allow()).toBe(true);
        const verdict = guard.recordFailure(new HttpExportError(403, 'HTTP 403 — quota'));
        expect(verdict.suspended).toBe(true);
        expect(verdict.newlySuspended).toBe(false); // 一直在挂起态：不重复喊
        expect(guard.allow()).toBe(false);
        state.now += 9 * 60_000;
        expect(guard.allow()).toBe(false);
        state.now += 2 * 60_000;
        expect(guard.allow()).toBe(true);
        // 只喊过那一次挂起（没有恢复过）
        expect(logs).toHaveLength(1);
    });
});

describe('G4 只在状态迁移时喊日志', () => {
    it('挂起后再失败 N 次不刷日志（真机就是这里刷了 200 行）', () => {
        const { guard, logs } = makeGuard();
        guard.recordFailure(new HttpExportError(403, 'HTTP 403'));
        for (let i = 0; i < 50; i += 1) guard.recordFailure(new HttpExportError(403, 'HTTP 403'));
        expect(logs).toHaveLength(1);
    });
});

describe('G5 注册表按 home 分开 + 服务处要的列', () => {
    it('同一进程两个 home 互不串；listExportStatuses 给出 id/signal/health/importance', () => {
        const a = makeGuard('/tmp/home-a');
        const b = makeGuard('/tmp/home-b');
        registerExportGuard('/tmp/home-a', a.guard);
        registerExportGuard('/tmp/home-b', b.guard);
        a.guard.recordFailure(new HttpExportError(403, 'HTTP 403'));

        expect(exportGuardOf('/tmp/home-a', 'traces', 'langfuse')).toBe(a.guard);
        const rowsA = listExportStatuses('/tmp/home-a');
        expect(rowsA).toHaveLength(1);
        expect(rowsA[0]).toMatchObject({
            id: 'traces:langfuse',
            signal: 'traces',
            name: 'langfuse',
            health: 'suspended',
            importance: 'monitor', // 监控类：挂起不通知用户
        });
        expect(rowsA[0]?.since).not.toBeNull();
        expect(listExportStatuses('/tmp/home-b')[0]?.health).toBe('ok');
        expect(listExportStatuses('/tmp/nobody')).toEqual([]);
    });
});

describe('G6 三种错误形状都能认', () => {
    it('OTel 的 OTLPExporterError 把状态码放在 code 上（实测 403）', () => {
        const otelLike = Object.assign(new Error('Forbidden'), { name: 'OTLPExporterError', code: 403, data: '{}' });
        expect(statusOfExportError(otelLike)).toBe(403);
        expect(isPermanentExportError(otelLike)).toBe(true);
    });

    it('只有消息里带 HTTP 403 也认', () => {
        expect(statusOfExportError(new Error('Failed to export logs: HTTP 403 Forbidden'))).toBe(403);
        expect(isPermanentExportError(new Error('bad status: 401'))).toBe(true);
    });

    it('网络错误（没有状态码）算暂态', () => {
        expect(isPermanentExportError(new Error('fetch failed: ECONNREFUSED'))).toBe(false);
    });
});
