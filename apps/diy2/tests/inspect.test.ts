// inspect.test.ts —— 「这一轮到底发了什么」把两处数据接对（u20）。
//
// 这一层最容易犯的错是「看起来能跑」：trace 有全文没 turnId、会话日志有 turnId 没全文，
// 任何一边缺了都可能静默返回空数组，而人以为「这一轮没发东西」。所以判据都写成
// **「缺的时候必须说出来」**。
//
// 判据（对应 u20 的验收 + server/inspect.ts 头注的 I1/I2/I3）：
//   I1 turnId → 那一轮每次请求的 system 全文 + 逐条消息 + tools（从 trace 接进来）
//   I2 缺全文时 note 说清为什么（不是空数组了事）
//   I3 三段字节数来自 trace 的 `diy2.request.*`（不是自己数出来的估算）
//   I4 会话日志的摘要能补上 trace 没有的那几块（分节 / 逐条 preview / 模型键）

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { inspectTurn } from '../server/inspect';

let home: string;

beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'diy2-inspect-'));
    mkdirSync(join(home, 'log', 'trace'), { recursive: true });
    mkdirSync(join(home, 'sessions'), { recursive: true });
});

afterEach(() => {
    rmSync(home, { recursive: true, force: true });
});

/** 写一条 span 进 trace（一行一个） */
function writeSpans(spans: Record<string, unknown>[]): void {
    writeFileSync(join(home, 'log', 'trace', '2026-12-08.jsonl'), spans.map((s) => JSON.stringify(s)).join('\n'));
}

/** 写一条会话日志（botId 决定文件名；`:` 会被归一成 `_`） */
function writeJournal(botId: string, records: Record<string, unknown>[]): void {
    const name = `${botId.replace(/[^\w.-]+/g, '_')}.jsonl`;
    writeFileSync(join(home, 'sessions', name), records.map((r) => JSON.stringify(r)).join('\n'));
}

const TURN = 'turn-test-1';
const TRACE = 'a'.repeat(32);

/** 一轮的 turn span + 它的两次请求（第二次带重试） */
function turnSpans(): Record<string, unknown>[] {
    return [
        { trace_id: TRACE, name: 'diy2.turn', at: '2026-12-08T10:00:00.000+0800', attrs: { 'diy2.turn.id': TURN } },
        {
            trace_id: TRACE,
            name: 'diy2.llm.request',
            at: '2026-12-08T10:00:01.000+0800',
            attrs: {
                'diy2.request.system_bytes': 1000,
                'diy2.request.tools_bytes': 500,
                'diy2.request.messages_bytes': 200,
                'diy2.request.tool_names': 'bash,read',
                'diy2.model.key': 'gh@commandcode/deepseek/deepseek-v4.1-flash',
                'gen_ai.input.messages': JSON.stringify([
                    { role: 'user', parts: [{ type: 'text', content: '你好世界' }] },
                    { role: 'assistant', parts: [{ type: 'text', content: '收到' }] },
                ]),
            },
        },
    ];
}

describe('I1/I3 trace 有正文 ⇒ 逐条拿得到，字节数来自 span', () => {
    it('两次消息都在，字节数是 span 上记的那份', () => {
        writeSpans(turnSpans());
        const report = inspectTurn({ home, turnId: TURN });
        expect(report.contentSource).toBe('trace');
        expect(report.requests).toHaveLength(1);
        const request = report.requests[0]!;
        // I3：三段字节照抄 span，不自己数
        expect(request.bytes).toEqual({ system: 1000, tools: 500, messages: 200, total: 1700 });
        // I1：逐条 + 全文
        expect(request.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
        expect(request.messages[0]!.content).toBe('你好世界');
        // 字节是**整条消息**（含 parts 结构），与 `diy2.request.messages_bytes` 同口径。
        // 不能只算文本：助手只调工具时一个 text part 都没有，整条却有几百字节 ——
        // 按文本算会得到 0 字节，界面上就是「有字节数但点开一片空白」。
        expect(request.messages[0]!.bytes).toBe(
            Buffer.byteLength(JSON.stringify({ role: 'user', parts: [{ type: 'text', content: '你好世界' }] }), 'utf8'),
        );
        // tools 名字来自 `diy2.request.tool_names`
        expect(request.tools?.map((t) => t.name)).toEqual(['bash', 'read']);
        expect(request.modelKey).toBe('gh@commandcode/deepseek/deepseek-v4.1-flash');
    });

    it('助手只调工具那条：文本为空但 tool_call / 思维链都在，字节数不为 0', () => {
        // 真机上的形状（2026-12-09 实测）：assistant 那条 `content` 是空串，内容全在 parts 里。
        // 旧实现只取 text part，于是这条变成「272 字节 / 点开空白」—— 排查时最想看的反而看不到。
        writeSpans([
            {
                trace_id: TRACE,
                name: 'diy2.turn',
                attrs: { 'diy2.turn.id': TURN },
            },
            {
                trace_id: TRACE,
                name: 'diy2.llm.request',
                attrs: {
                    'diy2.request.system_bytes': 10,
                    'diy2.request.tools_bytes': 20,
                    'diy2.request.messages_bytes': 30,
                    'gen_ai.input.messages': JSON.stringify([
                        {
                            role: 'assistant',
                            parts: [
                                { type: 'tool_call', name: 'bash', id: 'call_1', arguments: '{"command":"ls"}' },
                                { type: 'reasoning', content: '先看看目录' },
                            ],
                        },
                    ]),
                },
            },
        ]);
        const message = inspectTurn({ home, turnId: TURN }).requests[0]!.messages[0]!;
        expect(message.role).toBe('assistant');
        expect(message.content).toBe('');
        expect(message.toolCalls).toEqual([{ name: 'bash', id: 'call_1', arguments: '{"command":"ls"}' }]);
        expect(message.reasoning).toBe('先看看目录');
        expect(message.bytes).toBeGreaterThan(0);
    });

    it('只挑这一轮：同 trace 的其他 span、别的 trace 的请求都不算进来', () => {
        writeSpans([
            ...turnSpans(),
            { trace_id: TRACE, name: 'diy2.step', attrs: { 'diy2.step.number': 0 } },
            // 别的轮次的请求（不同 trace）
            {
                trace_id: 'b'.repeat(32),
                name: 'diy2.llm.request',
                attrs: { 'gen_ai.input.messages': JSON.stringify([{ role: 'user', parts: [{ type: 'text', content: '不该出现' }] }]) },
            },
        ]);
        const report = inspectTurn({ home, turnId: TURN });
        expect(report.requests).toHaveLength(1);
        expect(JSON.stringify(report.requests)).not.toContain('不该出现');
    });
});

describe('I2 缺全文时说清原因（不静默给空）', () => {
    it('trace 里没有这一轮，但会话日志有 ⇒ journal-only + 说清为什么', () => {
        writeJournal('bot-1', [
            {
                type: 'request',
                at: '2026-12-08T10:00:01.000+0800',
                turn: 1,
                turnId: TURN,
                bytes: 1700,
                modelKey: 'gh@commandcode/x',
                segments: [
                    { kind: 'system', bytes: 1000, hash: 'h1', systemChunks: [{ label: '开头', bytes: 1000, hash: 'h2' }] },
                    { kind: 'tools', bytes: 500, hash: 'h3', tools: [{ name: 'bash', bytes: 500, hash: 'h4' }] },
                    {
                        kind: 'messages',
                        bytes: 200,
                        hash: 'h5',
                        messages: [{ role: 'user', bytes: 12, hash: 'h6', preview: '你好世界' }],
                    },
                ],
            },
        ]);
        const report = inspectTurn({ home, turnId: TURN });
        expect(report.contentSource).toBe('journal-only');
        // 关键：**说出来**，而不是给个空数组让人以为这一轮没发东西
        expect(report.note).toContain('span');
        expect(report.requests).toHaveLength(1);
        expect(report.requests[0]!.messages[0]!.preview).toBe('你好世界');
        // 没有全文就是没有（不许拿 preview 冒充）
        expect(report.requests[0]!.messages[0]!.content).toBeUndefined();
    });

    it('有 span 但开关关着（没有 gen_ai.input.messages）⇒ 说清是开关的事', () => {
        writeSpans([
            { trace_id: TRACE, name: 'diy2.turn', attrs: { 'diy2.turn.id': TURN } },
            { trace_id: TRACE, name: 'diy2.llm.request', attrs: { 'diy2.request.system_bytes': 10 } },
        ]);
        const report = inspectTurn({ home, turnId: TURN });
        expect(report.contentSource).toBe('trace');
        expect(report.note).toContain('DIY2_OTEL_CONTENT');
    });

    it('两处都没有 ⇒ none + 说清查了哪两个地方', () => {
        const report = inspectTurn({ home, turnId: 'turn-nope' });
        expect(report.contentSource).toBe('none');
        expect(report.requests).toEqual([]);
        expect(report.note).toContain('turn-nope');
        expect(report.note).toContain('sessions');
    });
});

describe('I4 会话日志补 trace 缺的那几块', () => {
    it('分节 / 逐条 preview / 指纹从日志补上，全文仍用 trace 的', () => {
        writeSpans(turnSpans());
        writeJournal('bot-1', [
            {
                type: 'request',
                at: '2026-12-08T10:00:01.000+0800',
                // `turn` 必填：`parseJournal` 对 request 是**白名单**，缺它整条被过滤
                turn: 1,
                turnId: TURN,
                bytes: 1700,
                segments: [
                    { kind: 'system', bytes: 1000, hash: 'h1', systemChunks: [{ label: '第一段', bytes: 600, hash: 'c1' }] },
                    {
                        kind: 'messages',
                        bytes: 200,
                        hash: 'h5',
                        messages: [
                            { role: 'user', bytes: 12, hash: 'm1', preview: '你好世界' },
                            { role: 'assistant', bytes: 6, hash: 'm2', preview: '收到' },
                        ],
                    },
                ],
            },
        ]);
        const report = inspectTurn({ home, turnId: TURN });
        const request = report.requests[0]!;
        // 分节来自日志（trace 上没有）
        expect(request.systemChunks?.[0]?.label).toBe('第一段');
        // 逐条同时有全文与指纹 / preview
        expect(request.messages[0]!.content).toBe('你好世界');
        expect(request.messages[0]!.hash).toBe('m1');
        expect(request.messages[0]!.preview).toBe('你好世界');
        // 字节数仍以 trace 为准（日志的是估算口径）
        expect(request.bytes.system).toBe(1000);
    });
});

describe('I5 上下文分段（u23）：估 token 的树，缺的时候说明原因', () => {
    /** 一份带 N 条的 checkpoint */
    function checkpointOf(turn: number, entries: { role: string; content: string; turn: number }[]): Record<string, unknown> {
        return {
            type: 'checkpoint',
            at: '2026-12-08T10:00:00.000+0800',
            turn,
            collapsed: 0,
            logSeq: 0,
            entries: entries.map((entry) => ({
                message: { role: entry.role, content: entry.content },
                origin: 'public',
                turn: entry.turn,
            })),
        };
    }

    it('有 checkpoint ⇒ 出树，且只算到这一轮为止的条目', () => {
        writeSpans([
            { trace_id: TRACE, name: 'diy2.turn', attrs: { 'diy2.turn.id': TURN } },
            {
                trace_id: TRACE,
                name: 'diy2.llm.request',
                attrs: {
                    'gen_ai.system_instructions': '你是测试 bot。',
                    'gen_ai.input.messages': JSON.stringify([{ role: 'user', parts: [{ type: 'text', content: '你好' }] }]),
                },
            },
        ]);
        writeJournal('bot-1', [
            {
                type: 'request',
                at: '2026-12-08T10:00:01.000+0800',
                turn: 2,
                turnId: TURN,
                bytes: 100,
                segments: [],
            },
            checkpointOf(5, [
                { role: 'user', content: '第 1 轮的话', turn: 1 },
                { role: 'assistant', content: '第 2 轮的答', turn: 2 },
                // 这一轮**之后**才加进来的：不该算进「当时发了什么」
                { role: 'user', content: '第 5 轮才有的', turn: 5 },
            ]),
        ]);
        const report = inspectTurn({ home, turnId: TURN });
        expect(report.tree).toBeDefined();
        const segments = report.tree!.segments;
        // 历史段：只有 turn<=2 的两条
        const transcript = segments.find((segment) => segment.kind === 'transcript');
        expect(transcript).toBeDefined();
        expect(transcript!.entries).toBe(2);
        // system 段也在（来自 span 的 `gen_ai.system_instructions`）
        const system = segments.find((segment) => segment.kind === 'system');
        expect(system).toBeDefined();
        expect(system!.tokens).toBeGreaterThan(0);
        expect(report.treeNote).toBeUndefined();
    });

    it('历史被压缩重写掉 ⇒ 不给树、说清为什么（不拿别的轮次凑）', () => {
        writeJournal('bot-1', [
            { type: 'request', at: 'x', turn: 3, turnId: TURN, bytes: 1, segments: [] },
            checkpointOf(9, [{ role: 'user', content: '更晚的轮次', turn: 9 }]),
        ]);
        const report = inspectTurn({ home, turnId: TURN });
        expect(report.tree).toBeUndefined();
        expect(report.treeNote).toContain('压缩');
        // 关键：**不给一个假的小数字**
        expect(JSON.stringify(report)).not.toContain('"tree":');
    });

    it('会话日志不在这个数据根下 ⇒ 也说明原因', () => {
        writeSpans([{ trace_id: TRACE, name: 'diy2.turn', attrs: { 'diy2.turn.id': TURN } }]);
        const report = inspectTurn({ home, turnId: TURN });
        expect(report.treeNote).toContain('sessions');
    });
});
