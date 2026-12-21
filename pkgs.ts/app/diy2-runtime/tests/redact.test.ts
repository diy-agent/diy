// redact.test.ts —— 出本机之前绝对路径真的被削掉了（u5 的「绝对路径不出本机」判据）。
//
// 为什么不只测 `redactText` 纯函数：**接线断了它一样绿**。这里走真链路 ——
// 起一个本地 HTTP 收端扮演 OTLP collector，用 `installTracing` / `installAppLog` 真装，
// 再断言「收端收到的字节里一个 `/Users/` 都没有」。
//
// 判据（每条对应一个实测到的泄漏点）：
//   R1 resource 里的 `diy2.home`（绝对路径）不再原样上行
//   R2 span `attributes` 里的路径被削（`gen_ai.input.messages` 这种 JSON 串一次覆盖）
//   R3 span **events** 里的 `exception.stacktrace` 被削（recordException 放在事件里，
//      只削 attributes 会漏 —— 这是最容易漏的一处）
//   R4 日志侧同理（`exception.*` 在构造时就是属性，走同一道）
//   R5 本地文件出口**不脱敏**（排障还要全路径）—— 不削才不是回归

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SpanStatusCode, trace } from '@opentelemetry/api';
import { resourceFromAttributes } from '@opentelemetry/resources';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace';
import { afterEach, describe, expect, it } from 'vitest';

import { installAppLog } from '../src/log';
import { ABS_PLACEHOLDER, redactText, redactingSpanExporter } from '../src/redact';
import { installTracing } from '@diy-agent/diy2-observability';

const ABS_HOME = '/Users/ccc/.diy2';
const ABS_FILE = '/Users/ccc/git/diy/diy/pkgs.ts/core/log/src/file-span-exporter.ts';

/** 起一个 OTLP 收端，把所有 body 收进来（JSON 编码） */
async function collector(): Promise<{ url: string; bodies: string[]; close: () => Promise<void> }> {
    const bodies: string[] = [];
    const server: Server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
            bodies.push(Buffer.concat(chunks).toString('utf8'));
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end('{}');
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    return {
        url: `http://127.0.0.1:${String(port)}`,
        bodies,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
}

describe('redactText：纯函数判据', () => {
    it('绝对路径的目录部分换成 <abs>，最后一段留着', () => {
        expect(redactText(ABS_FILE)).toBe(`${ABS_PLACEHOLDER}/file-span-exporter.ts`);
    });

    it('栈里的每一行都削，行号与函数名照旧可读', () => {
        const stack = `Error: boom\n    at fn (${ABS_FILE}:42:7)`;
        const out = redactText(stack);
        expect(out).not.toContain('/Users/');
        expect(out).toContain('file-span-exporter.ts:42:7');
    });

    it('URL 的路径段不被误削（它不是本机路径）', () => {
        const url = 'OTLP http 4318 https://logfire-us.pydantic.dev/v1/traces';
        expect(redactText(url)).toBe(url);
    });

    it('整值就是路径时同样削（`/Users` 这种单段也不放行）', () => {
        expect(redactText('/Users')).toBe(`${ABS_PLACEHOLDER}/Users`);
        expect(redactText('/tmp')).toBe(`${ABS_PLACEHOLDER}/tmp`);
    });
});

describe('trace 出口：绝对路径不出本机', () => {
    const dirty: string[] = [];
    afterEach(() => {
        for (const dir of dirty.splice(0)) rmSync(dir, { recursive: true, force: true });
    });

    it('R1/R2/R3 resource + span 属性 + 事件栈 全削，本地文件仍留全路径', async () => {
        const sink = await collector();
        const home = mkdtempSync(join(tmpdir(), 'diy2-redact-'));
        dirty.push(home);
        const tracing = installTracing({
            home,
            launch: 'lab',
            env: 'test',
            envVars: { OTEL_EXPORTER_OTLP_ENDPOINT: sink.url, OTEL_TRACES_SAMPLER_ARG: '1' },
        });
        expect(tracing.enabled).toBe(true);

        const span = trace.getTracer('redact-probe').startSpan('diy2.llm.request', {
            attributes: {
                // R2：一条 JSON 串里带路径（模拟 `gen_ai.input.messages`）
                'gen_ai.input.messages': JSON.stringify([{ role: 'user', parts: [{ type: 'text', content: ABS_FILE }] }]),
                // 非正文键也带路径（u77 之后本地盘上只剩骨架，正文键会被剔掉 —— 见 trace.ts）：
                // 这条用来验「本地文件不脱敏、全路径好排障」这个性质还在
                'diy2.tool.bash.command': `cat ${ABS_FILE}`,
            },
        });
        // R3：异常栈进的是 span 的 **events**，不是 attributes
        span.recordException(new Error(`boom at ${ABS_FILE}`));
        span.setStatus({ code: SpanStatusCode.ERROR });
        span.end();
        await tracing.shutdown();
        await sink.close();

        const wire = sink.bodies.join('\n');
        // R1：resource 里的绝对路径
        expect(wire).not.toContain('/Users/ccc');
        // 削的是目录前缀，末段留着才分辨得出是哪个数据根 / 哪个文件
        expect(wire).toContain(`<abs>/${home.split('/').at(-1) ?? ''}`);
        // R3：栈还在、行号还在，只是没有机器布局
        expect(wire).toContain('exception.stacktrace');
        expect(wire).toContain('file-span-exporter.ts');

        // R5：本地文件出口不脱敏（它就在本机，全路径更好排障）
        const dir = join(home, 'log', 'trace');
        // 只读文件：同目录下现在还有 `spool/`（离线补发目录，见 server/spool.ts）
        const lines = readdirSync(dir, { withFileTypes: true })
            .filter((entry) => entry.isFile())
            .map((entry) => readFileSync(join(dir, entry.name), 'utf8'))
            .join('\n');
        expect(lines).toContain(ABS_FILE);
        // 而正文进不了本地盘（u77）：外送要不要正文是开关的事，本地是**没有**
        expect(lines).not.toContain('gen_ai.input.messages');
    });

    it('资源按对象身份分组不被拆散（削 resource 不能一 span 一份）', () => {
        // 不用全局 provider（`setGlobalTracerProvider` 一个进程只认第一次，第二个 install 静默失效
        // —— 这条要验的是包装器本身，直接给它两个同 resource 的替身更准）
        const seen: ReadableSpan[][] = [];
        const inner: SpanExporter = {
            export: (spans) => seen.push(spans),
            shutdown: () => Promise.resolve(),
        };
        const resource = resourceFromAttributes({ 'diy2.home': ABS_HOME });
        const span = (name: string): ReadableSpan =>
            ({ name, resource, attributes: {}, events: [], links: [] }) as unknown as ReadableSpan;

        redactingSpanExporter(inner).export([span('a'), span('b'), span('c')], () => undefined);

        const sent = seen[0]!;
        expect(sent).toHaveLength(3);
        // 三个替身共享**同一个** resource 对象 ⇒ 后端只看到一份 resource
        expect(sent[0]!.resource).toBe(sent[1]!.resource);
        expect(sent[1]!.resource).toBe(sent[2]!.resource);
        // 而且那份 resource 里的绝对路径已经削过
        expect(sent[0]!.resource.attributes['diy2.home']).toBe(`${ABS_PLACEHOLDER}/.diy2`);
    });
});

describe('log 出口：绝对路径不出本机', () => {
    it('R4 日志属性与 exception 栈里的路径被削', async () => {
        const sink = await collector();
        const home = mkdtempSync(join(tmpdir(), 'diy2-redact-log-'));
        try {
            const appLog = installAppLog({
                home,
                level: 'info',
                env: 'test',
                launch: 'lab',
                envVars: { OTEL_EXPORTER_OTLP_ENDPOINT: sink.url },
            });
            appLog.open('test:redact').error(`写盘失败 ${ABS_FILE}`, { dir: ABS_FILE }, new Error(`boom ${ABS_FILE}`));
            await appLog.shutdown();
            await sink.close();

            const wire = sink.bodies.join('\n');
            expect(wire).not.toContain('/Users/ccc');
            expect(wire).toContain('file-span-exporter.ts');
        } finally {
            rmSync(home, { recursive: true, force: true });
        }
    });
});
