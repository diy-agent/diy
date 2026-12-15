// trace-export-guard.test.ts —— 端到端：后端 403 ⇒ 挂起 + spool 不留积压（##110，2026-12-15）。
//
// 与 spool.test.ts 的 S7 分工：那边测 exporter 这一层（guard 直接注入）；
// 这里用 `installTracing` 真装配，测「403 → 挂起 → 服务处能读到 → spool 是空的」整条链。
// 单独一个文件：OTel 的 `trace.setGlobalTracerProvider` 一个进程只生效一次（见 trace-export-multi）。

import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { withTurnSpan } from '@diy-agent/agent';
import { listExportStatuses, resetExportGuards } from '../server/export-guard';
import { installTracing } from '../server/trace';

describe('installTracing → 403 ⇒ 挂起', () => {
    it('第一次 403 就挂起：spool 不留批次、服务处读到 suspended + 原因、只喊一句 warn', async () => {
        let hits = 0;
        const server: Server = createServer((req, res) => {
            req.on('data', () => undefined);
            req.on('end', () => {
                hits += 1;
                res.writeHead(403, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ message: 'Ingestion suspended: Usage threshold exceeded' }));
            });
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = (server.address() as AddressInfo).port;

        const home = mkdtempSync(join(tmpdir(), 'diy2-trace-guard-'));
        const logs: string[] = [];
        const tracing = installTracing({
            home,
            launch: 'test',
            env: 'test',
            sampleAll: true,
            envVars: { OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${String(port)}` },
            log: (level, message) => logs.push(`${level}:${message}`),
        });

        await withTurnSpan({ turnId: 'turn-guard', botId: 'bot-1' }, async () => Promise.resolve());
        await tracing.shutdown();
        await new Promise<void>((resolve) => server.close(() => resolve()));

        // 后端只被敲了一次（403 是永久拒绝：不重试）
        expect(hits).toBe(1);

        // 服务处能读到的那一行：挂起 + 原因 + 监控类（不通知用户）
        const rows = listExportStatuses(home);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
            id: 'traces:explicit',
            signal: 'traces',
            name: 'explicit',
            health: 'suspended',
            importance: 'monitor',
        });
        expect(rows[0]?.message).toContain('Ingestion suspended');

        // spool 目录里没有留下任何批次（根目录与出口子目录都查）
        const spool = join(home, 'log', 'trace', 'spool');
        const explicit = join(spool, 'explicit');
        expect(existsSync(explicit) ? readdirSync(explicit) : []).toEqual([]);
        expect(existsSync(spool) ? readdirSync(spool).filter((name) => name.endsWith('.json')) : []).toEqual([]);

        // 只喊一句挂起（不刷屏）
        expect(logs.filter((line) => line.startsWith('warn:'))).toHaveLength(1);

        resetExportGuards(home);
        rmSync(home, { recursive: true, force: true });
    }, 20_000);
});
