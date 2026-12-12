// traces-content.test.ts —— 一轮的全文读端（u13）：分节、跨步 diff、拿不到明说。
//
// 不 mock 文件系统：真写到临时目录的正文仓（content/），再真读回来。
// 形状按**真机**的来 —— system 在 `messages[0]`（role=system），不是顶层 `system` 字段
// （2026-12-12 实测：真请求是 OpenAI 形状，只认顶层字段会让 system 永远找不到）。

import { mkdtempSync, rmSync } from 'node:fs';
import { appendFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { compressZstdFrame } from '@diy-agent/log';

import { listSteps, putBlob, recordRequest, requestsDirOf } from '../server/content-store';
import { readTurnContent, splitSystem } from '../server/traces-content';

let home: string;
beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'diy2-trace-content-'));
});
afterEach(() => {
    rmSync(home, { recursive: true, force: true });
});

const SYSTEM = [
    '你是「探针」，这个实体的专属 bot。',
    'help:',
    '  about: |',
    '    YAML 信封说明',
    '  vars:',
    '    desc: 变量树',
    'vars:',
    '  task:',
    '    title: 任务一',
    '  self:',
    '    window:',
    '      used: 1',
    '',
].join('\n');

/** 真机形状：system 是 messages[0] */
function bodyOf(messages: { role: string; content: string }[]): string {
    return JSON.stringify({
        model: 'test-model',
        messages: [{ role: 'system', content: SYSTEM }, ...messages],
        tools: [{ type: 'function', function: { name: 'read', description: '读文件' } }],
    });
}

async function settle(turnId: string, count: number): Promise<void> {
    await expect
        .poll(async () => (await listSteps(home, turnId)).length, { timeout: 5_000 })
        .toBe(count);
}

describe('splitSystem：preamble / help / vars 三段', () => {
    it('按顶层 help: / vars: 切，缩进的 help 内 vars 不算', () => {
        const parts = splitSystem(SYSTEM);
        expect(parts.map((part) => part.label)).toEqual(['preamble', 'help', 'vars']);
        expect(parts[0]?.text).toContain('专属 bot');
        expect(/^\n?help:/.test(parts[1]?.text ?? '')).toBe(true);
        expect(parts[1]?.text).toContain('YAML 信封说明');
        // 缩进的 `  vars:`（help 里那一行）不该被当成顶层的 vars 起点
        expect(/^\n?vars:/.test(parts[2]?.text ?? '')).toBe(true);
        expect(parts[2]?.text).toContain('task:');
        // 不重不漏：三段合起来就是原串
        expect(parts.map((part) => part.text).join('')).toBe(SYSTEM);
    });

    it('切不出来就整段一节，不硬造空壳', () => {
        const parts = splitSystem('只有一句话，没有信封');
        expect(parts).toEqual([{ label: 'system', text: '只有一句话，没有信封' }]);
    });
});

describe('readTurnContent：一轮的全文概览', () => {
    it('两步：每步段与字节、system 分节、与上一步的 diff', async () => {
        recordRequest(home, { at: Date.now(), turnId: 't1', seq: 1, url: 'u', method: 'POST', body: bodyOf([{ role: 'user', content: '你好' }]) });
        recordRequest(home, {
            at: Date.now(),
            turnId: 't1',
            seq: 2,
            url: 'u',
            method: 'POST',
            body: bodyOf([
                { role: 'user', content: '你好' },
                { role: 'assistant', content: '在' },
                { role: 'user', content: '继续说' },
            ]),
        });
        await settle('t1', 2);

        const report = await readTurnContent({ home, turnId: 't1' });
        expect(report.source).toBe('content');
        expect(report.steps).toHaveLength(2);

        const first = report.steps[0]!;
        // system 在 messages[0]，段标签是 message:system —— 也要被认成 system
        expect(first.systemHash).toBeTypeOf('string');
        const systemSeg = first.segments.find((segment) => segment.label === 'system');
        expect(systemSeg?.chunks?.map((chunk) => chunk.label)).toEqual(['preamble', 'help', 'vars']);
        // 分节字节之和 = system 正文的字节（段字节是整条 message 的 JSON，多一层包装）
        expect(systemSeg?.chunks?.reduce((sum, chunk) => sum + chunk.bytes, 0)).toBe(Buffer.byteLength(SYSTEM, 'utf8'));

        // 第一步没有「与上一步」可比的
        expect(first.diffFromPrev).toBeUndefined();

        // 第二步：多出来的是那两条消息，system 没变（sha 相同）
        const second = report.steps[1]!;
        expect(second.systemHash).toBe(first.systemHash);
        const changes = second.diffFromPrev ?? [];
        expect(changes.filter((change) => change.change === 'added').length).toBe(2);
        expect(changes.some((change) => change.label === 'system')).toBe(false);

        // 只有指定 seq 才带全文（点开才读）
        expect(second.system).toBeUndefined();
        const withText = await readTurnContent({ home, turnId: 't1', seq: 2 });
        expect(withText.steps[1]?.system?.text).toBe(SYSTEM);
    });

    it('旧 manifest（u16 之前落的，没有 chunks 栏）⇒ 回退现切，分节照样给全', async () => {
        const at = Date.now();
        const d = new Date(at);
        const pad = (n: number): string => String(n).padStart(2, '0');
        const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
        const systemBlob = await putBlob(home, JSON.stringify({ role: 'system', content: SYSTEM }));
        const userBlob = await putBlob(home, JSON.stringify({ role: 'user', content: '老请求' }));
        // 手写一份「没有分节」的 manifest：正是 u16 之前落盘的样子
        const manifest = {
            at,
            turnId: 't-legacy',
            seq: 1,
            url: 'u',
            method: 'POST',
            bytes: 1,
            sha256: 'legacy',
            segments: [
                { role: 'message', label: 'system', sha: systemBlob.sha, bytes: systemBlob.bytes },
                { role: 'message', label: 'user', sha: userBlob.sha, bytes: userBlob.bytes },
            ],
        };
        const frame = compressZstdFrame(JSON.stringify(manifest));
        await mkdir(requestsDirOf(home), { recursive: true });
        await appendFile(join(requestsDirOf(home), `${day}.jsonl.zst`), frame);
        await appendFile(
            join(requestsDirOf(home), `${day}.idx.jsonl`),
            `${JSON.stringify({ at, turnId: 't-legacy', seq: 1, bytes: 1, sha256: 'legacy', start: 0, end: frame.length })}\n`,
        );

        const report = await readTurnContent({ home, turnId: 't-legacy' });
        expect(report.source).toBe('content');
        const systemSeg = report.steps[0]?.segments.find((segment) => segment.label === 'system');
        expect(systemSeg?.chunks?.map((chunk) => chunk.label)).toEqual(['preamble', 'help', 'vars']);
        expect(systemSeg?.chunks?.reduce((sum, chunk) => sum + chunk.bytes, 0)).toBe(Buffer.byteLength(SYSTEM, 'utf8'));
    });

    it('正文仓里没有这一轮 ⇒ source: none + 原因，不静默给空', async () => {
        const report = await readTurnContent({ home, turnId: 'turn-none' });
        expect(report.source).toBe('none');
        expect(report.steps).toEqual([]);
        expect(report.note).toContain('正文仓里没有');
    });
});
