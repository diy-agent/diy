// trace-export-multi.test.ts —— **多出口**的端到端证据（2026-12-09 用户裁「改 diy2 支持多出口」）
//
// 为什么单独一个文件：OTel 的 `trace.setGlobalTracerProvider` **只生效一次**
// （第二次会 warn 并被忽略）——同一个文件里装第二个 provider 的用例拿到的是**已 shutdown
// 的第一个**，于是「一个字节都收不到」。vitest 每个测试文件一个隔离环境，所以拆文件。
//
// 这条同时验证两件事：
//   ① 两个出口都收到同一批 span（多出口真的在工作）
//   ② 其中一个不可达时，另一个照常收到、进程不崩、失败那条的批次留在自己的 spool 里（隔离）

import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { installTracing } from '../server/trace';
import { withTurnSpan } from '@diy-agent/entity-runtime';

/** 等一个条件成立（并发跑时「立刻断言」会输给真实的网络/IO 时序） */
async function waitFor(cond: () => boolean, timeoutMs = 8_000): Promise<void> {
    const started = Date.now();
    while (!cond() && Date.now() - started < timeoutMs) {
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
}

/** 一个扮演 OTLP collector 的收端（收到就记一笔） */
function collector(label: string, received: string[]): Server {
    return createServer((req, res) => {
        req.on('data', () => undefined);
        req.on('end', () => {
            received.push(label);
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end('{}');
        });
    });
}

describe('多出口 + 隔离', () => {
    it('可达的那个照常收到；不可达的那个只积压在自己的 spool 里', async () => {
        const received: string[] = [];
        const good = collector('good', received);
        await new Promise<void>((resolve) => good.listen(0, '127.0.0.1', resolve));
        const goodPort = (good.address() as AddressInfo).port;

        const home = mkdtempSync(join(tmpdir(), 'diy2-multi-'));
        // 出口 1（explicit）= 可达；出口 2（logfire）= 端口 9，本机没有监听 ⇒ 连接被拒
        writeFileSync(join(home, 'logfire.json'), JSON.stringify({ token: 'junk', endpoint: 'http://127.0.0.1:9' }));
        const tracing = installTracing({
            home,
            launch: 'test',
            env: 'test',
            sampleAll: true,
            envVars: { OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${String(goodPort)}` },
        });
        // 真的装了两条（不是「配了两个只用一个」）
        expect(tracing.exports.map((item) => item.name)).toEqual(['explicit', 'logfire']);

        await withTurnSpan({ turnId: 'turn-multi', botId: 'bot-1' }, async () => Promise.resolve());
        // 等「好的那条真收到」+「坏的那条真落了盘」，再关服务 —— 固定 sleep 在并发下会飘
        await waitFor(() => received.includes('good'));
        // 关键：shutdown 不许因为「有一个后端不在」就抛 / 卡住 —— 它在退出路径上
        await tracing.shutdown();
        await new Promise<void>((resolve) => good.close(() => resolve()));

        // ① 可达的那条收到了
        expect(received).toContain('good');

        // ② 各出口一个 spool 子目录：好的清空、坏的积压
        const dir = join(home, 'log', 'trace', 'spool');
        await waitFor(() => {
            try {
                return readdirSync(join(dir, 'logfire')).length > 0;
            } catch {
                return false;
            }
        });
        expect(readdirSync(join(dir, 'explicit'))).toHaveLength(0);
        expect(readdirSync(join(dir, 'logfire')).length).toBeGreaterThan(0);

        rmSync(home, { recursive: true, force: true });
    }, 20_000);
});
