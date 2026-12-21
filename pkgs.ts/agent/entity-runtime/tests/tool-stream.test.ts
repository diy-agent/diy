// tool-stream.test.ts —— u10：shell 输出实时正文流（节流合并 + 流式 UTF-8 解码）。

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { buildChatTools, createToolChunkStreamer } from '../../chat-tools/src/index';

describe('createToolChunkStreamer', () => {
    it('首块立刻发；窗口内合并；到点由 schedule 回调 flush', async () => {
        let at = 1000;
        const emitted: Array<{ tool: string; toolCallId?: string; chunk: string }> = [];
        const tasks: Array<{ fn: () => void; ms: number }> = [];
        const stream = createToolChunkStreamer(
            (info) => emitted.push(info),
            {
                now: () => at,
                windowMs: 150,
                schedule: (fn, ms) => {
                    tasks.push({ fn, ms });
                    return () => {};
                },
            },
        );
        stream.push({ tool: 'bash', toolCallId: 'c1', bytes: Buffer.from('hello\n') });
        expect(emitted).toEqual([{ tool: 'bash', toolCallId: 'c1', chunk: 'hello\n' }]);

        at += 100;
        stream.push({ tool: 'bash', toolCallId: 'c1', bytes: Buffer.from('wor') });
        stream.push({ tool: 'bash', toolCallId: 'c1', bytes: Buffer.from('ld') });
        expect(emitted).toHaveLength(1);
        expect(tasks).toHaveLength(1);
        expect(tasks[0]?.ms).toBe(50);

        tasks.shift()!.fn();
        expect(emitted.at(-1)).toEqual({ tool: 'bash', toolCallId: 'c1', chunk: 'world' });
    });

    it('不在窗口内的块立刻发（延迟小于 windowMs 的累积已 flush 过）', async () => {
        let at = 1000;
        const emitted: string[] = [];
        const stream = createToolChunkStreamer(
            (info) => emitted.push(info.chunk),
            { now: () => at, windowMs: 150, schedule: () => () => {} },
        );
        stream.push({ tool: 'bash', toolCallId: 'c1', bytes: Buffer.from('a') });
        at += 200;
        stream.push({ tool: 'bash', toolCallId: 'c1', bytes: Buffer.from('b') });
        expect(emitted).toEqual(['a', 'b']);
    });

    it('多字节字符被块边界切开时流式解码不出现乱码；end() 补尾并清状态', async () => {
        let at = 1000;
        const emitted: Array<{ tool: string; toolCallId?: string; chunk: string }> = [];
        const stream = createToolChunkStreamer(
            (info) => emitted.push(info),
            { now: () => at, windowMs: 0, schedule: () => () => {} },
        );
        const bytes = Buffer.from('中文');
        stream.push({ tool: 'bash', toolCallId: 'c1', bytes: bytes.subarray(0, 2) });
        stream.push({ tool: 'bash', toolCallId: 'c1', bytes: bytes.subarray(2) });
        stream.end({ tool: 'bash', toolCallId: 'c1' });
        expect(emitted.map((each) => each.chunk).join('')).toBe('中文');

        // end 之后状态已清：同 id 再推是新调用，首块立刻发
        stream.push({ tool: 'bash', toolCallId: 'c1', bytes: Buffer.from('again') });
        expect(emitted.at(-1)?.chunk).toBe('again');
    });

    it('buildChatTools 接了 onToolOutputChunk：bash 输出块带内容送到回调（含 ANSI 原样）', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'diy2-tool-stream-'));
        try {
            const chunks: Array<{ tool: string; toolCallId?: string; chunk: string }> = [];
            const tools = buildChatTools({
                cwd: dir,
                shell: true,
                bashTimeoutMs: 10_000,
                onToolOutputChunk: (info) => chunks.push(info),
            });
            const bash = tools['bash'] as unknown as {
                execute: (
                    input: { command: string; cwd: string },
                    options: { toolCallId: string },
                ) => Promise<unknown>;
            };
            await bash.execute(
                { command: "printf '\\033[31mred\\033[0m\\n'", cwd: dir },
                { toolCallId: 'call-1' },
            );
            const text = chunks.map((each) => each.chunk).join('');
            expect(chunks.every((each) => each.toolCallId === 'call-1' && each.tool === 'bash')).toBe(true);
            expect(text).toContain('\u001b[31mred');
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    it('没有 toolCallId 时按 tool 名归并；不同调用的输出互不串', async () => {
        let at = 1000;
        const emitted: Array<{ tool: string; toolCallId?: string; chunk: string }> = [];
        const stream = createToolChunkStreamer(
            (info) => emitted.push(info),
            { now: () => at, windowMs: 150, schedule: () => () => {} },
        );
        stream.push({ tool: 'bash', toolCallId: 'a', bytes: Buffer.from('A') });
        stream.push({ tool: 'bash', toolCallId: 'b', bytes: Buffer.from('B') });
        stream.push({ tool: 'bash', bytes: Buffer.from('N') });
        expect(emitted.map((each) => `${each.toolCallId ?? '-'}:${each.chunk}`)).toEqual(['a:A', 'b:B', '-:N']);
    });
});
