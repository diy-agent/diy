// trace-file-skeleton.test.ts —— **本地 trace 只留骨架**（u77）。
//
// 判据（2026-12-12 真机量出来的比例：非 rpc span 里 82% 的字节是正文串，311 KB/轮）：
//   S1 盘上的 `diy2.llm.request` 不带 `gen_ai.system_instructions` / `gen_ai.input.messages`
//   S2 元数据照旧在（`diy2.request.system_bytes` / `diy2.turn.id` / 模型）：骨架也要能回答
//      「这一轮多大、谁跑的」
//   S3 内存环里同样没有正文（环是索引，不是正文仓；正文按 turnId/seq 去 `content/` 取）
//   S4 `diy2.probe` 也在（启动自检那条 span 不该被这道过滤误伤）
//
// 为什么这条测试值得存在：正文是**按出口分别处理**的（本地剔、外送按开关），
// 装配顺序写错一处，症状是「盘上又有正文了」或「正文全没了」，两者都不会报错。

import { trace } from '@opentelemetry/api';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { installTracing } from '../server/trace';

const home = await mkdtemp(join(tmpdir(), 'diy2-trace-skeleton-'));
const tracing = installTracing({ home, launch: 'test', env: 'test', sampleAll: true });
const SYSTEM_TEXT = 'x'.repeat(5000);

const requestSpan = (): void => {
    const span = trace.getTracer('test').startSpan('diy2.llm.request', {
        attributes: {
            'diy2.turn.id': 'turn-skel-1',
            'diy2.request.system_bytes': 5000,
            'diy2.request.messages_bytes': 120,
            'diy2.llm.model': 'deepseek-v4.1-flash',
            'gen_ai.system_instructions': SYSTEM_TEXT,
            'gen_ai.input.messages': '[{"role":"user","parts":[{"type":"text","content":"hi"}]}]',
            'gen_ai.output.messages': '[{"role":"assistant","parts":[{"type":"text","content":"yo"}]}]',
        },
    });
    span.end();
};

/** 读今天那个 trace 文件（按天切，文件名是日期） */
async function traceLines(): Promise<Record<string, unknown>[]> {
    const dir = join(home, 'log', 'trace');
    const files = (await readdir(dir)).filter((name) => name.endsWith('.jsonl'));
    const out: Record<string, unknown>[] = [];
    for (const name of files) {
        const text = await readFile(join(dir, name), 'utf8');
        for (const line of text.split('\n')) {
            if (line.trim() === '') continue;
            out.push(JSON.parse(line) as Record<string, unknown>);
        }
    }
    return out;
}

afterAll(async () => {
    await tracing.shutdown();
    await rm(home, { recursive: true, force: true });
});

describe('本地 trace 只留骨架', () => {
    it('S1/S2 盘上：正文属性没有，元数据都在', async () => {
        requestSpan();
        await tracing.shutdown(); // flush（BatchSpanProcessor 有缓冲）
        const lines = await traceLines();
        const request = lines.find((line) => line['name'] === 'diy2.llm.request');
        expect(request).toBeDefined();
        const attrs = (request?.['attrs'] ?? {}) as Record<string, unknown>;
        expect(attrs['gen_ai.system_instructions']).toBeUndefined();
        expect(attrs['gen_ai.input.messages']).toBeUndefined();
        expect(attrs['gen_ai.output.messages']).toBeUndefined();
        // 骨架：这一轮是谁、多大、用什么模型
        expect(attrs['diy2.turn.id']).toBe('turn-skel-1');
        expect(attrs['diy2.request.system_bytes']).toBe(5000);
        expect(attrs['diy2.llm.model']).toBe('deepseek-v4.1-flash');
    });

    it('S3 内存环：同样没有正文（环是索引，正文去正文仓取）', () => {
        const recent = tracing.recentSpans.recent();
        const request = recent.find((item) => item.name === 'diy2.llm.request');
        expect(request).toBeDefined();
        expect(request?.attrs?.['gen_ai.system_instructions']).toBeUndefined();
        expect(request?.attrs?.['diy2.turn.id']).toBe('turn-skel-1');
    });

    it('S4 没有正文不等于没有 span：一圈跑完条目数没少（探针也还在）', async () => {
        const lines = await traceLines();
        const names = lines.map((line) => line['name']);
        expect(names).toContain('diy2.llm.request');
        expect(names).toContain('diy2.probe');
    });
});
