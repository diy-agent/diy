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
                attrs: {
                    'gen_ai.input.messages': JSON.stringify([
                        { role: 'user', parts: [{ type: 'text', content: '不该出现' }] },
                    ]),
                },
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
                    {
                        kind: 'system',
                        bytes: 1000,
                        hash: 'h1',
                        systemChunks: [{ label: '开头', bytes: 1000, hash: 'h2' }],
                    },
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
                    {
                        kind: 'system',
                        bytes: 1000,
                        hash: 'h1',
                        systemChunks: [{ label: '第一段', bytes: 600, hash: 'c1' }],
                    },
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
    function checkpointOf(
        turn: number,
        entries: { role: string; content: string; turn: number }[],
    ): Record<string, unknown> {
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
                    'gen_ai.input.messages': JSON.stringify([
                        { role: 'user', parts: [{ type: 'text', content: '你好' }] },
                    ]),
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

    it('request 记录已移出会话日志 ⇒ 也说明原因', () => {
        writeSpans([{ trace_id: TRACE, name: 'diy2.turn', attrs: { 'diy2.turn.id': TURN } }]);
        const report = inspectTurn({ home, turnId: TURN });
        expect(report.treeNote).toContain('request 记录');
    });
});

// ── 逐步增量（u37）───────────────────────────────────────────────────────────
//
// 人问的不是「这一步多大」，而是「比上一步多了什么」。判据：
//   D1 追加一条 ⇒ `+1 条`，且能说出是哪个 role、正文片段是什么
//   D2 压缩后整体重写 ⇒ 说「整体重写」，不列几十条假「改写」
//   D3 system 变了 ⇒ 进差异列表（有分节指纹时定位到节名）
//   D4 判不出就写 unknown（`system 未知（无指纹）`），不冒充「未变」
describe('D 逐步增量：每步相对上一步变了什么', () => {
    interface Msg {
        role: string;
        content: string;
    }

    const spanOf = (at: string, messages: Msg[], extra: Record<string, unknown> = {}): Record<string, unknown> => ({
        trace_id: TRACE,
        name: 'diy2.llm.request',
        at,
        attrs: {
            'diy2.request.system_bytes': 100,
            'diy2.request.tools_bytes': 50,
            'diy2.request.tool_names': 'bash',
            'diy2.request.messages_count': messages.length,
            'diy2.request.messages_bytes': messages.reduce((sum, m) => sum + m.content.length, 0),
            'gen_ai.input.messages': JSON.stringify(
                messages.map((m) => ({ role: m.role, parts: [{ type: 'text', content: m.content }] })),
            ),
            ...extra,
        },
    });

    /** 会话日志的 request 记录：逐条指纹 + preview（真实链路里 `SessionJournal.request()` 写的） */
    const journalOf = (
        turn: number,
        messages: Msg[],
        systemChunks?: { label: string; bytes: number; hash: string }[],
    ) => ({
        type: 'request',
        at: 'x',
        turn,
        turnId: TURN,
        bytes: 200,
        segments: [
            ...(systemChunks === undefined ? [] : [{ kind: 'system', bytes: 100, hash: 'sys-any', systemChunks }]),
            { kind: 'tools', bytes: 50, hash: 'tools-any', tools: [{ name: 'bash', bytes: 50, hash: 't1' }] },
            {
                kind: 'messages',
                bytes: messages.reduce((sum, m) => sum + m.content.length, 0),
                hash: 'messages-any',
                messages: messages.map((m) => ({
                    role: m.role,
                    bytes: m.content.length,
                    hash: `h-${m.content}`,
                    preview: m.content,
                })),
            },
        ],
    });

    it('D1 追加一条 ⇒ +1 条，说得清是哪一条', () => {
        const first: Msg[] = [
            { role: 'user', content: '跑个命令' },
            { role: 'assistant', content: '好' },
        ];
        const second: Msg[] = [...first, { role: 'tool', content: 'obs-ok' }];
        writeSpans([
            { trace_id: TRACE, name: 'diy2.turn', at: 't0', attrs: { 'diy2.turn.id': TURN } },
            spanOf('t1', first, { 'diy2.request.system_hash': 'same' }),
            spanOf('t2', second, { 'diy2.request.system_hash': 'same' }),
        ]);
        writeJournal('bot-1', [journalOf(1, first), journalOf(1, second)]);
        const report = inspectTurn({ home, turnId: TURN });
        expect(report.deltas).toHaveLength(2);
        // 第一次没有上一步：它是「初始请求」，把这一轮带上来的东西全列成新增
        expect(report.deltas[0]!.comparedTo).toBeUndefined();
        expect(report.deltas[0]!.initial).toBe(true);
        expect(report.deltas[0]!.summary).toContain('初始请求');
        // 第二次：一条新增，role 是 tool
        const delta = report.deltas[1]!;
        expect(delta.comparedTo).toBe(1);
        expect(delta.countDelta).toBe(1);
        expect(delta.items).toHaveLength(1);
        expect(delta.items[0]).toMatchObject({ change: 'added', role: 'tool', preview: 'obs-ok' });
        expect(delta.rewritten).toBe(false);
        expect(delta.alignment).toBe('hash');
        // system 两个 span 的指纹相同 ⇒ 未变（这是 `system_hash` 修正之前做不到的）
        expect(delta.system).toBe('same');
        expect(delta.summary).toContain('+1 条');
        expect(delta.summary).toContain('system 未变');
    });

    it('D2 历史整体重写 ⇒ 说「整体重写」，不编逐条 diff', () => {
        const before: Msg[] = [
            { role: 'user', content: '旧的一' },
            { role: 'user', content: '旧的二' },
            { role: 'assistant', content: '旧的三' },
        ];
        const after: Msg[] = [
            { role: 'system', content: '压缩后的摘要' },
            { role: 'user', content: '新的话' },
        ];
        writeSpans([
            { trace_id: TRACE, name: 'diy2.turn', at: 't0', attrs: { 'diy2.turn.id': TURN } },
            spanOf('t1', before),
            spanOf('t2', after),
        ]);
        writeJournal('bot-1', [journalOf(1, before), journalOf(2, after)]);
        const delta = inspectTurn({ home, turnId: TURN }).deltas[1]!;
        expect(delta.rewritten).toBe(true);
        expect(delta.items).toHaveLength(0);
        expect(delta.summary).toContain('整体重写');
        // 条数差还是要给（-1 条）
        expect(delta.countDelta).toBe(-1);
    });

    it('D3 system 某节变了 ⇒ 进差异列表（定位到节名）', () => {
        const messages: Msg[] = [{ role: 'user', content: '你好' }];
        const chunksBefore = [
            { label: '规则', bytes: 60, hash: 'r1' },
            { label: '变量树', bytes: 200, hash: 'v1' },
        ];
        const chunksAfter = [
            { label: '规则', bytes: 60, hash: 'r1' },
            { label: '变量树', bytes: 260, hash: 'v2' },
        ];
        writeSpans([
            { trace_id: TRACE, name: 'diy2.turn', at: 't0', attrs: { 'diy2.turn.id': TURN } },
            spanOf('t1', messages),
            spanOf('t2', messages),
        ]);
        writeJournal('bot-1', [journalOf(1, messages, chunksBefore), journalOf(1, messages, chunksAfter)]);
        const delta = inspectTurn({ home, turnId: TURN }).deltas[1]!;
        expect(delta.system).toBe('changed');
        expect(delta.systemItems).toEqual([{ label: '变量树', change: 'modified', deltaBytes: 60 }]);
        expect(delta.summary).toContain('system 变了');
    });

    it('D4 没有任何指纹 ⇒ 写 unknown，不说成「未变」', () => {
        const messages: Msg[] = [{ role: 'user', content: '一' }];
        writeSpans([
            { trace_id: TRACE, name: 'diy2.turn', at: 't0', attrs: { 'diy2.turn.id': TURN } },
            spanOf('t1', messages),
            spanOf('t2', messages),
        ]);
        // 只给 messages 段，不给 system / tools ⇒ 判不出
        writeJournal('bot-1', [
            { type: 'request', at: 'x', turn: 1, turnId: TURN, bytes: 1, segments: [] },
            { type: 'request', at: 'x', turn: 1, turnId: TURN, bytes: 1, segments: [] },
        ]);
        const delta = inspectTurn({ home, turnId: TURN }).deltas[1]!;
        expect(delta.system).toBe('unknown');
        expect(delta.tools).toBe('unknown');
        expect(delta.summary).toContain('system 未知');
        expect(delta.summary).toContain('工具 未知');
    });
});

describe('D5 初始请求 = 相对空请求（用户：第一行不能是空的）', () => {
    it('system 各节 / 工具 / 首条输入都列成「新增」，字节与 span 对得上', () => {
        const messages = [{ role: 'user', content: '开工' }];
        const chunks = [
            { label: '产品约定', bytes: 3000, hash: 'c1' },
            { label: '变量树', bytes: 1200, hash: 'c2' },
        ];
        writeSpans([
            { trace_id: TRACE, name: 'diy2.turn', at: 't0', attrs: { 'diy2.turn.id': TURN } },
            {
                trace_id: TRACE,
                name: 'diy2.llm.request',
                at: 't1',
                attrs: {
                    // 4200 = 上面两节之和；工具 500 = 两个工具之和
                    'diy2.request.system_bytes': 4200,
                    'diy2.request.tools_bytes': 500,
                    'diy2.request.tool_names': 'bash,read',
                    'diy2.request.messages_count': messages.length,
                    'diy2.request.messages_bytes': 60,
                    'gen_ai.input.messages': JSON.stringify([
                        { role: 'user', parts: [{ type: 'text', content: '开工' }] },
                    ]),
                },
            },
        ]);
        writeJournal('bot-1', [
            {
                type: 'request',
                at: 'x',
                turn: 1,
                turnId: TURN,
                bytes: 4760,
                segments: [
                    { kind: 'system', bytes: 4200, hash: 'sys-1', systemChunks: chunks },
                    {
                        kind: 'tools',
                        bytes: 500,
                        hash: 'tools-1',
                        tools: [
                            { name: 'bash', bytes: 300, hash: 't1' },
                            { name: 'read', bytes: 200, hash: 't2' },
                        ],
                    },
                    {
                        kind: 'messages',
                        bytes: 60,
                        hash: 'm1',
                        messages: [{ role: 'user', bytes: 60, hash: 'h-开工', preview: '开工' }],
                    },
                ],
            },
        ]);
        const delta = inspectTurn({ home, turnId: TURN }).deltas[0]!;
        expect(delta.initial).toBe(true);
        // 一句话里带上 system / 工具 / 消息的体量（与 span 上的字节同一份数）
        expect(delta.summary).toContain('system 4.1KB（2 节）');
        expect(delta.summary).toContain('工具 500B（2 个）');
        expect(delta.summary).toContain('1 条输入消息');
        // 逐项：system 各节 / 工具 / 输入消息全部「新增」
        expect(delta.systemItems).toEqual([
            { label: '产品约定', change: 'added', deltaBytes: 3000 },
            { label: '变量树', change: 'added', deltaBytes: 1200 },
        ]);
        expect(delta.toolItems?.map((item) => item.label)).toEqual(['bash', 'read']);
        expect(delta.items).toHaveLength(1);
        expect(delta.items[0]).toMatchObject({ change: 'added', role: 'user', preview: '开工' });
    });
});

// ── J 本地全文副本（u50）：界面显示的 system 要与实际发出的同源 ──────────────
//
// 判据：
//   J1 日志里有 `fullText` ⇒ 用它（而不是 span 上那份 4KB 截断版），contentSource = 'journal'
//   J2 逐条消息也用副本正文（span 那份被截断时，点开能看全）
//   J3 日志没有 `fullText`（旧记录）⇒ 退回 trace，并保持 contentSource = 'trace'

describe('J 本地全文副本优先于 span 截断版（u50）', () => {
    const FULL_SYSTEM = `你是「diy」。\n${'system 很长的一段\n'.repeat(200)}尾巴`;

    function journalWithFullText(): Record<string, unknown> {
        return {
            type: 'request',
            at: '2026-12-08T10:00:01.000+0800',
            turn: 1,
            turnId: TURN,
            bytes: 1700,
            segments: [
                { kind: 'system', bytes: Buffer.byteLength(FULL_SYSTEM, 'utf8'), hash: 'h1' },
                { kind: 'messages', bytes: 200, hash: 'h5', messages: [{ role: 'user', bytes: 12, hash: 'm1' }] },
            ],
            fullText: { system: FULL_SYSTEM, messages: [{ role: 'user', content: '你好世界，这条很长'.repeat(20) }] },
        };
    }

    it('J1/J2 用副本全文，contentSource = journal', () => {
        writeSpans(turnSpans());
        writeJournal('bot-1', [journalWithFullText()]);
        const report = inspectTurn({ home, turnId: TURN });
        expect(report.contentSource).toBe('journal');
        expect(report.requests[0]!.system).toBe(FULL_SYSTEM);
        expect(report.requests[0]!.messages[0]!.content).toContain('你好世界，这条很长');
    });

    it('J3 旧记录（没有 fullText）⇒ 仍用 trace，contentSource = trace', () => {
        writeSpans(turnSpans());
        const record = journalWithFullText();
        delete record['fullText'];
        writeJournal('bot-1', [record]);
        const report = inspectTurn({ home, turnId: TURN });
        expect(report.contentSource).toBe('trace');
        expect(report.requests[0]!.messages[0]!.content).toBe('你好世界');
    });
});

// ── K 两份列表条数不同时不许按下标硬拼（2026-12-10 用户报「全量 / 差异里 system 是错的」）──
//
// 真机形态：会话日志 `fullText.messages` 是**我们交给模型的那份**（35 条，不带 system）；
// span 上的 `gen_ai.input.messages` 是**为显示拼的**那份（28 条，开头一条 system 摘要）。
// 按下标拼 ⇒ 「system 里是用户那句话」。判据：
//   K1 日志有全文 ⇒ 逐条以日志为准（条数 = 日志的条数，首条 role = user，正文是用户那句话）
//   K2 trace 开头那条 system 摘要不许被日志第 0 条的正文污染

describe('K 日志与 trace 消息序列不同 ⇒ 以日志为准（u50 修正）', () => {
    it('K1/K2 #1 不再是「system 里塞用户话」', () => {
        writeSpans([
            { trace_id: TRACE, name: 'diy2.turn', at: '2026-12-08T10:00:00.000+0800', attrs: { 'diy2.turn.id': TURN } },
            {
                trace_id: TRACE,
                name: 'diy2.llm.request',
                at: '2026-12-08T10:00:01.000+0800',
                attrs: {
                    'diy2.request.system_bytes': 100,
                    'diy2.request.messages_bytes': 200,
                    'gen_ai.input.messages': JSON.stringify([
                        { role: 'system', parts: [{ type: 'text', content: '…(+8 条较早消息因字节预算未带上)' }] },
                        { role: 'assistant', parts: [{ type: 'text', content: '好的' }] },
                    ]),
                },
            },
        ]);
        writeJournal('bot-1', [
            {
                type: 'request',
                at: '2026-12-08T10:00:01.000+0800',
                turn: 1,
                turnId: TURN,
                bytes: 300,
                segments: [
                    { kind: 'system', bytes: 100, hash: 'h1' },
                    {
                        kind: 'messages',
                        bytes: 200,
                        hash: 'h5',
                        messages: [
                            { role: 'user', bytes: 20, hash: 'm1', preview: '用 bash 跑 echo' },
                            { role: 'assistant', bytes: 10, hash: 'm2', preview: '好的' },
                        ],
                    },
                ],
                fullText: {
                    system: '你是「diy」。',
                    messages: [
                        { role: 'user', content: '用 bash 跑 `echo exec-ok`' },
                        { role: 'assistant', content: '好的' },
                    ],
                },
            },
        ]);
        const report = inspectTurn({ home, turnId: TURN });
        const messages = report.requests[0]!.messages;
        expect(report.contentSource).toBe('journal');
        expect(messages).toHaveLength(2);
        expect(messages[0]!.role).toBe('user');
        expect(messages[0]!.content).toBe('用 bash 跑 `echo exec-ok`');
        expect(report.requests[0]!.system).toBe('你是「diy」。');
    });
});
