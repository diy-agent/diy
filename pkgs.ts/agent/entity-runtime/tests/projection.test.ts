// projection.test.ts —— AgentEvent → Item 的分段语义。
//
// 锁的是一个真实 bug：工具调用前后两段文本如果并成一条 Item，
// 时间线里永远是「全部文本 + 一堆工具」，用户看到的就是"消息不完整"。

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { buildTimeline } from '@diy-agent/chat-core';

import { TOOL_RESULT_OFFLOAD_CHARS, createOutputStore } from '@diy-agent/agent/output-store';
import { Projector, TOOL_STREAM_MAX_CHARS } from '@diy-agent/agent';
import type { AgentEvent, Author, Item } from '@diy-agent/agent';

const AUTHOR: Author = { id: 'chat:1', name: 'diy', color: '#111', role: 'bot' };

function run(events: AgentEvent[]): Item[] {
    const projector = new Projector(AUTHOR, 1, { streamOutputMaxChars: TOOL_STREAM_MAX_CHARS });
    const out: Item[] = [];
    for (const event of events) out.push(...projector.apply(event, 1000));
    // 最后状态（apply 返回的是增量，测试要全量）
    return [...out.reduce((map, item) => map.set(item.id, item), new Map<string, Item>()).values()];
}

describe('Projector', () => {
    it('思考单独成条（reasoning），与正文分开，message.completed 时一起收口', async () => {
        const items = run([
            { seq: 1, type: 'run.started', turnId: 't1', messageId: 'm1' },
            { seq: 2, type: 'reasoning.delta', messageId: 'm1', delta: '先看依赖。' },
            { seq: 3, type: 'reasoning.delta', messageId: 'm1', delta: '再看实现。' },
            { seq: 4, type: 'text.delta', messageId: 'm1', delta: '结论如下。' },
            { seq: 5, type: 'message.completed', messageId: 'm1' },
        ]);

        const reasoning = items.find((item) => item.type === 'reasoning');
        expect(reasoning).toBeDefined();
        // 内容累积、字数是全文长度（不是截断后的长度）
        expect(reasoning?.data).toMatchObject({ text: '先看依赖。再看实现。', chars: 10 });
        // 与正文是**两条** item：拼进 chat 就再也分不开了
        expect(items.filter((item) => item.type === 'chat')).toHaveLength(1);
        expect(reasoning?.status).toBe('done');
    });

    it('工具前后两段文本各自成一条 item（text → tool → text）', async () => {
        const items = run([
            { seq: 1, type: 'run.started', turnId: 't1', messageId: 'm1' },
            { seq: 2, type: 'text.delta', messageId: 'm1', delta: '我先看看文件。' },
            { seq: 3, type: 'tool.started', turnId: 't1', toolCallId: 'c1', name: 'read', args: { path: 'a' } },
            { seq: 4, type: 'tool.completed', turnId: 't1', toolCallId: 'c1', name: 'read', result: 'x' },
            { seq: 5, type: 'text.delta', messageId: 'm1', delta: '结论是它只有两行。' },
            { seq: 6, type: 'message.completed', messageId: 'm1' },
            { seq: 7, type: 'run.completed', turnId: 't1' },
        ]);

        // 按 seq 排序后：文本段1 → 工具 → 文本段2
        const ordered = items.sort((a, b) => a.seq - b.seq);
        expect(ordered.map((item) => item.type)).toEqual(['chat', 'tool', 'chat']);
        expect(ordered[0]?.data).toEqual({ text: '我先看看文件。' });
        expect(ordered[2]?.data).toEqual({ text: '结论是它只有两行。' });
        // 两段是不同 id，前一段在工具开始时就已经收尾
        expect(ordered[0]?.id).not.toBe(ordered[2]?.id);
        expect(ordered[0]?.status).toBe('done');
        expect(ordered[2]?.status).toBe('done');
    });

    it('工具产出的附件 ref 写进 item.data.attachments（read_image 的图给人看）', async () => {
        const ref = {
            type: 'stored' as const,
            id: 'ref-img-1',
            kind: 'image' as const,
            mime: 'image/png',
            bytes: 100,
            displayName: 'shot.png',
            source: 'tool' as const,
            createdAt: 1,
            relPath: '2026-11-28/120000-a1b2c3d4/01-shot.png',
        };
        const items = run([
            { seq: 1, type: 'run.started', turnId: 't1', messageId: 'm1' },
            {
                seq: 2,
                type: 'tool.started',
                turnId: 't1',
                toolCallId: 'c1',
                name: 'read_image',
                args: { path: '/tmp/shot.png' },
            },
            {
                seq: 3,
                type: 'tool.completed',
                turnId: 't1',
                toolCallId: 'c1',
                name: 'read_image',
                result: '看一眼',
                attachments: [ref],
            },
        ]);
        const tool = items.find((item) => item.type === 'tool');
        expect(tool?.type).toBe('tool');
        if (tool?.type !== 'tool') return;
        expect(tool.data.attachments).toEqual([ref]);

        // 一路透传到 timeline 的 tool part，UI 才画得出来
        const timeline = buildTimeline(items);
        const part = timeline[0]?.parts.find((p) => p.kind === 'tool');
        expect(part?.kind).toBe('tool');
        if (part?.kind === 'tool') expect(part.attachments).toEqual([ref]);
    });

    it('时间线把三段还原成 text → tool → text（而不是文本全排在工具前）', async () => {
        const items = run([
            { seq: 1, type: 'run.started', turnId: 't1', messageId: 'm1' },
            { seq: 2, type: 'text.delta', messageId: 'm1', delta: '先说一句' },
            { seq: 3, type: 'tool.started', turnId: 't1', toolCallId: 'c1', name: 'bash' },
            { seq: 4, type: 'tool.completed', turnId: 't1', toolCallId: 'c1', name: 'bash', result: 'ok' },
            { seq: 5, type: 'text.delta', messageId: 'm1', delta: '再说结论' },
            { seq: 6, type: 'message.completed', messageId: 'm1' },
        ]);

        const timeline = buildTimeline(items);
        expect(timeline).toHaveLength(1);
        expect(timeline[0]?.parts.map((part) => part.kind)).toEqual(['text', 'tool', 'text']);
    });

    it('工具失败：原因落进 data.error（截断成一行），且不留空 result', async () => {
        // 2026-11-27：模型吐坏 JSON 时工具是 AI_JSONParseError、根本没有 result，
        // 只存 `state: 'error'` 的话界面上只剩一行「失败 requirement_upsert」，原因得去翻 session_state。
        const long = 'AI_JSONParseError: JSON parsing failed:\n' + 'x'.repeat(2000);
        const items = run([
            { seq: 1, type: 'run.started', turnId: 't1', messageId: 'm1' },
            {
                seq: 2,
                type: 'tool.started',
                turnId: 't1',
                toolCallId: 'c1',
                name: 'requirement_upsert',
                args: { id: 'u1' },
            },
            { seq: 3, type: 'tool.completed', turnId: 't1', toolCallId: 'c1', name: 'requirement_upsert', error: long },
        ]);
        const tool = items.find((item) => item.type === 'tool');
        expect(tool?.status).toBe('failed');
        expect(tool?.data).toMatchObject({ state: 'error' });
        expect(tool?.data).not.toHaveProperty('result');
        const data = tool?.data as { error?: { message: string } } | undefined;
        const message = data?.error?.message ?? '';
        expect(message.startsWith('AI_JSONParseError: JSON parsing failed: x')).toBe(true);
        // 压成一行 + 截断（上限 600 码点，末尾 `…`）
        expect(message).not.toContain('\n');
        expect([...message].length).toBe(601);
        expect(message.endsWith('…')).toBe(true);
    });

    it('shell 失败：与成功同形（留 result、头不压平、不截 600），并解析出耗时 / 退出码', () => {
        const failedText =
            '---\nok: false\nexit_code: 2\nduration_ms: 123\ntruncated: false\n---\nTraceback (most recent call last):\n  line 1\n  line 2\n';
        const items = run([
            { seq: 1, type: 'run.started', turnId: 't1', messageId: 'm1' },
            {
                seq: 2,
                type: 'tool.started',
                turnId: 't1',
                toolCallId: 'c1',
                name: 'bash',
                args: { command: 'false', cwd: '/tmp' },
            },
            { seq: 3, type: 'tool.completed', turnId: 't1', toolCallId: 'c1', name: 'bash', error: failedText },
        ]);
        const tool = items.find((item) => item.type === 'tool');
        expect(tool?.status).toBe('failed');
        expect(tool?.data).toMatchObject({ state: 'error' });
        const data = tool?.data as
            | { result?: string; error?: unknown; durationMs?: number; exitCode?: number }
            | undefined;
        // 不压平、不截断：原文逐字存进 result；失败不再走 error.message
        expect(data?.result).toBe(failedText);
        expect(data?.error).toBeUndefined();
        expect(data?.durationMs).toBe(123);
        expect(data?.exitCode).toBe(2);
    });

    it('run.failed：所有还在 streaming 的条目（含工具）都收尾', () => {
        const items = run([
            { seq: 1, type: 'run.started', turnId: 't1', messageId: 'm1' },
            { seq: 2, type: 'text.delta', messageId: 'm1', delta: '先看下文件' },
            { seq: 3, type: 'tool.started', turnId: 't1', toolCallId: 'c1', name: 'ask' },
            { seq: 4, type: 'run.failed', turnId: 't1', message: 'aborted' },
        ]);

        const tool = items.find((item) => item.type === 'tool');
        expect(tool?.status).toBe('failed');
        expect(JSON.stringify(tool)).toContain('"state":"error"');
        expect(items.every((item) => item.status !== 'streaming')).toBe(true);
    });

    it('只有工具、没有文本时，不产生空消息气泡', async () => {
        const items = run([
            { seq: 1, type: 'run.started', turnId: 't1', messageId: 'm1' },
            { seq: 2, type: 'tool.started', turnId: 't1', toolCallId: 'c1', name: 'bash' },
            { seq: 3, type: 'tool.completed', turnId: 't1', toolCallId: 'c1', name: 'bash', result: 'ok' },
            { seq: 4, type: 'message.completed', messageId: 'm1' },
        ]);

        expect(items.filter((item) => item.type === 'chat')).toHaveLength(0);
    });

    it('工具结果超过外置阈值 ⇒ 条目只留 output.ref，正文进文件（与 history 裁剪同源）', async () => {
        // 账本 tool-fulltext 的回归钉：以前只有 >64KB 才外置，120 字 ~ 64KB 那一段
        // 既没落盘、又被 history 裁掉 → 全文没有任何入口能取回。
        const root = mkdtempSync(join(tmpdir(), 'diy-proj-'));
        try {
            const output = createOutputStore({ dataRoot: root, minChars: TOOL_RESULT_OFFLOAD_CHARS });
            const projector = new Projector(AUTHOR, 1, {
                chatId: 'chat-a',
                output,
                streamOutputMaxChars: TOOL_STREAM_MAX_CHARS,
            });
            const text = '中'.repeat(300);
            const events: AgentEvent[] = [
                { seq: 1, type: 'run.started', turnId: 't1', messageId: 'm1' },
                { seq: 2, type: 'tool.started', turnId: 't1', toolCallId: 'c1', name: 'read' },
                { seq: 3, type: 'tool.completed', turnId: 't1', toolCallId: 'c1', name: 'read', result: text },
            ];
            for (const event of events) projector.apply(event, 1000);

            const tool = projector.all().find((item) => item.type === 'tool');
            if (tool?.type !== 'tool') throw new Error('没有工具条目');
            expect(tool.data.result).toBeUndefined();
            expect(tool.data.output?.ref.startsWith('runs/tool/')).toBe(true);
            // 全文真在文件里（没被截断）
            expect(readFileSync(join(root, tool.data.output!.ref), 'utf8')).toBe(text);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    // all() 零生产调用方，但它是「产出序 ≠ seq 序」这条不变量的唯一可执行处：
    // 让这段注释有人守，而不是只有一段话。（见 projection.ts 的 all()）
    it('all() 按产出序返回：同号不能靠 seq 排', async () => {
        const projector = new Projector(AUTHOR, 1, { streamOutputMaxChars: TOOL_STREAM_MAX_CHARS });
        const events: AgentEvent[] = [
            { seq: 1, type: 'run.started', turnId: 't1', messageId: 'm1' },
            { seq: 2, type: 'text.delta', messageId: 'm1', delta: '先看下文件' },
            { seq: 3, type: 'tool.started', turnId: 't1', toolCallId: 'c1', name: 'bash' },
        ];
        for (const event of events) projector.apply(event, 1000);

        const items = projector.all();
        expect(items.map((item) => item.type)).toEqual(['chat', 'tool']);
        // 前提：这两条真的同号 —— 否则这条测试守的是一个不存在的风险
        expect(items[0]?.seq).toBe(items[1]?.seq);
    });
    // 卡上那一行要「cwd: 意图 305ms」（2026-12-13 用户）。耗时只有落库这一刻拿得到：
    // 外置输出的 preview 到客户端会截短，前端 parse 不出来（实测 19/19 条失败）。
    it('bash 结果头里的耗时 / 退出码落成 durationMs 与 exitCode（非 bash 不落）', () => {
        const head = '---\nok: false\nexit_code: 1\nduration_ms: 305\ntruncated: false\n---\nhello\n';
        const items = run([
            { seq: 1, type: 'run.started', turnId: 't1', messageId: 'm1' },
            {
                seq: 2,
                type: 'tool.started',
                turnId: 't1',
                toolCallId: 'c1',
                name: 'bash',
                args: { cwd: '/tmp', description: '看看' },
            },
            { seq: 3, type: 'tool.completed', turnId: 't1', toolCallId: 'c1', name: 'bash', result: head },
            { seq: 4, type: 'tool.started', turnId: 't1', toolCallId: 'c2', name: 'read', args: { path: 'a' } },
            { seq: 5, type: 'tool.completed', turnId: 't1', toolCallId: 'c2', name: 'read', result: 'x' },
        ]);
        const tools = items.filter((item) => item.type === 'tool');
        expect(tools[0]?.type === 'tool' && tools[0].data.durationMs).toBe(305);
        // 非 0 退出要能露在单行卡上（工具 state 仍是 ok：命令跑了，只是 exit 1）
        expect(tools[0]?.type === 'tool' && tools[0].data.exitCode).toBe(1);
        expect(tools[1]?.type === 'tool' && tools[1].data.durationMs).toBeUndefined();
        expect(tools[1]?.type === 'tool' && tools[1].data.exitCode).toBeUndefined();
    });

    // u10：bash 输出实时流式展示——运行中的 tool 条目要把输出块拼进 data.result（status: streaming），
    // 界面才能一边跑一边看到内容；工具完成时被完整结果覆盖。
    it('appendToolOutput：流式追加到运行中 tool 条目；tool.completed 用完整结果覆盖', async () => {
        const projector = new Projector(AUTHOR, 1, { streamOutputMaxChars: TOOL_STREAM_MAX_CHARS });
        projector.apply({ seq: 1, type: 'run.started', turnId: 't1', messageId: 'm1' }, 1000);
        projector.apply(
            {
                seq: 2,
                type: 'tool.started',
                turnId: 't1',
                toolCallId: 'c1',
                name: 'bash',
                args: { command: 'echo hi' },
            },
            1000,
        );
        const first = projector.appendToolOutput('c1', 'he');
        expect(first?.type).toBe('tool');
        if (first?.type !== 'tool') return;
        expect(first.status).toBe('streaming');
        expect(first.data.result).toBe('he');

        const second = projector.appendToolOutput('c1', 'llo\n');
        if (second?.type !== 'tool') return;
        expect(second.data.result).toBe('hello\n');

        const [done] = projector.apply(
            {
                seq: 3,
                type: 'tool.completed',
                turnId: 't1',
                toolCallId: 'c1',
                name: 'bash',
                result: '---\nok: true\nduration_ms: 3\n---\nhello\n',
            },
            1000,
        );
        expect(done?.type === 'tool' && done.status).toBe('done');
        expect(
            done?.type === 'tool' && typeof done.data.result === 'string' && done.data.result.includes('hello'),
        ).toBe(true);
        // 完成后再追加不会改到已收尾的条目
        expect(projector.appendToolOutput('c1', 'x')).toBeUndefined();
    });

    it('appendToolOutput：输出先于 tool.started 到达时先缓存，tool.started 时补上', async () => {
        const projector = new Projector(AUTHOR, 1, { streamOutputMaxChars: TOOL_STREAM_MAX_CHARS });
        projector.apply({ seq: 1, type: 'run.started', turnId: 't1', messageId: 'm1' }, 1000);
        expect(projector.appendToolOutput('c1', 'early ')).toBeUndefined();
        const ops = projector.apply(
            { seq: 2, type: 'tool.started', turnId: 't1', toolCallId: 'c1', name: 'bash' },
            1000,
        );
        const tool = ops.filter((item) => item.type === 'tool').at(-1);
        expect(tool?.type === 'tool' && tool.data.result).toBe('early ');
        // 补上后继续追加是追加在它后面（不是覆盖）
        const next = projector.appendToolOutput('c1', 'more');
        expect(next?.type === 'tool' && next.data.result).toBe('early more');
    });

    it('appendToolOutput：超上限保留尾部 + 前置折叠标记', async () => {
        const projector = new Projector(AUTHOR, 1, { streamOutputMaxChars: 40 });
        projector.apply({ seq: 1, type: 'run.started', turnId: 't1', messageId: 'm1' }, 1000);
        projector.apply({ seq: 2, type: 'tool.started', turnId: 't1', toolCallId: 'c1', name: 'bash' }, 1000);
        for (let i = 0; i < 10; i += 1) projector.appendToolOutput('c1', `${String(i).repeat(5)}`);
        const item = projector.all().find((each) => each.type === 'tool');
        if (item?.type !== 'tool') throw new Error('没有工具条目');
        const text = typeof item.data.result === 'string' ? item.data.result : '';
        expect(text.length).toBeLessThanOrEqual(40);
        expect(text.startsWith('…（更早输出已折叠）\n')).toBe(true);
        // 最近一块（'9'.repeat(5)）一定还在尾部
        expect(text.endsWith('9'.repeat(5))).toBe(true);
    });

    it('appendToolOutput：先到的待补输出也受上限约束；上限小于折叠标记时退化成纯截断', async () => {
        const tiny = new Projector(AUTHOR, 1, { streamOutputMaxChars: 30 });
        tiny.apply({ seq: 1, type: 'run.started', turnId: 't1', messageId: 'm1' }, 1000);
        for (let i = 0; i < 10; i += 1) tiny.appendToolOutput('c1', `${String(i).repeat(5)}`);
        tiny.apply({ seq: 2, type: 'tool.started', turnId: 't1', toolCallId: 'c1', name: 'bash' }, 1000);
        const item = tiny.all().find((each) => each.type === 'tool');
        if (item?.type !== 'tool') throw new Error('没有工具条目');
        const text = typeof item.data.result === 'string' ? item.data.result : '';
        expect(text.length).toBeLessThanOrEqual(30);
        expect(text.endsWith('9'.repeat(5))).toBe(true);

        const belowMarker = new Projector(AUTHOR, 1, { streamOutputMaxChars: 5 });
        belowMarker.apply({ seq: 1, type: 'run.started', turnId: 't1', messageId: 'm1' }, 1000);
        belowMarker.apply({ seq: 2, type: 'tool.started', turnId: 't1', toolCallId: 'c1', name: 'bash' }, 1000);
        belowMarker.appendToolOutput('c1', 'abcdefgh');
        const small = belowMarker.all().find((each) => each.type === 'tool');
        if (small?.type !== 'tool') throw new Error('没有工具条目');
        expect(small.data.result).toBe('defgh');
    });

    it('appendToolOutput：截尾不切代理对、也不切在 ANSI 转义中间（复审建议）', async () => {
        const hasLoneSurrogate = (s: string): boolean => {
            for (let i = 0; i < s.length; i += 1) {
                const c = s.charCodeAt(i);
                if (c >= 0xd800 && c <= 0xdbff) {
                    const n = s.charCodeAt(i + 1);
                    if (!(n >= 0xdc00 && n <= 0xdfff)) return true;
                    i += 1;
                } else if (c >= 0xdc00 && c <= 0xdfff) return true;
            }
            return false;
        };

        // 代理对：'a' + 10 个 emoji（共 21 code units），上限 20 → 保留 9 units 的尾巴
        const emoji = new Projector(AUTHOR, 1, { streamOutputMaxChars: 20 });
        emoji.apply({ seq: 1, type: 'run.started', turnId: 't1', messageId: 'm1' }, 1000);
        emoji.apply({ seq: 2, type: 'tool.started', turnId: 't1', toolCallId: 'c1', name: 'bash' }, 1000);
        emoji.appendToolOutput('c1', 'a');
        for (let i = 0; i < 10; i += 1) emoji.appendToolOutput('c1', '\u{1F600}');
        const emojiItem = emoji.all().find((each) => each.type === 'tool');
        if (emojiItem?.type !== 'tool') throw new Error('没有工具条目');
        const emojiText = typeof emojiItem.data.result === 'string' ? emojiItem.data.result : '';
        expect(emojiText.length).toBeLessThanOrEqual(20);
        expect(hasLoneSurrogate(emojiText)).toBe(false);
        expect(emojiText.endsWith('\u{1F600}')).toBe(true);

        // ANSI：`10 个 X + ESC[31m + 10 个 R`（25 字符），上限 24 → keep 13 → cut=12 落在 ESC[31m 里
        const ansi = new Projector(AUTHOR, 1, { streamOutputMaxChars: 24 });
        ansi.apply({ seq: 1, type: 'run.started', turnId: 't1', messageId: 'm1' }, 1000);
        ansi.apply({ seq: 2, type: 'tool.started', turnId: 't1', toolCallId: 'c1', name: 'bash' }, 1000);
        ansi.appendToolOutput('c1', `${'X'.repeat(10)}\u001b[31m${'R'.repeat(10)}`);
        const ansiItem = ansi.all().find((each) => each.type === 'tool');
        if (ansiItem?.type !== 'tool') throw new Error('没有工具条目');
        const ansiText = typeof ansiItem.data.result === 'string' ? ansiItem.data.result : '';
        // 起点挪到序列尾之后：折叠标记后面只有 R，不残留 `31m` 之类的转义尾巴
        expect(ansiText.slice(ansiText.indexOf('\n') + 1)).toBe('R'.repeat(10));
    });
});
