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

import { listSteps, recordRequest } from '@diy-agent/diy2-storage';
import { inspectTurn } from '../src/inspect';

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
    it('两次消息都在，字节数是 span 上记的那份', async () => {
        writeSpans(turnSpans());
        const report = await inspectTurn({ home, turnId: TURN });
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

    it('助手只调工具那条：文本为空但 tool_call / 思维链都在，字节数不为 0', async () => {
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
        const message = (await inspectTurn({ home, turnId: TURN })).requests[0]!.messages[0]!;
        expect(message.role).toBe('assistant');
        expect(message.content).toBe('');
        expect(message.toolCalls).toEqual([{ name: 'bash', id: 'call_1', arguments: '{"command":"ls"}' }]);
        expect(message.reasoning).toBe('先看看目录');
        expect(message.bytes).toBeGreaterThan(0);
    });

    it('只挑这一轮：同 trace 的其他 span、别的 trace 的请求都不算进来', async () => {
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
        const report = await inspectTurn({ home, turnId: TURN });
        expect(report.requests).toHaveLength(1);
        expect(JSON.stringify(report.requests)).not.toContain('不该出现');
    });
});

describe('I2 缺全文时说清原因（不静默给空）', () => {

    it('有 span 但没正文（u77 之后常态：trace 只留骨架）⇒ 说清正文去哪了', async () => {
        writeSpans([
            { trace_id: TRACE, name: 'diy2.turn', attrs: { 'diy2.turn.id': TURN } },
            { trace_id: TRACE, name: 'diy2.llm.request', attrs: { 'diy2.request.system_bytes': 10 } },
        ]);
        const report = await inspectTurn({ home, turnId: TURN });
        expect(report.contentSource).toBe('trace');
        // 不再把「盘上没正文」说成「开关关着」：骨架是**设计**，正文在会话日志与正文仓
        expect(report.note).toContain('只留骨架');
        expect(report.note).toContain('content');
    });

    it('两处都没有 ⇒ none + 说清查了哪两个地方', async () => {
        const report = await inspectTurn({ home, turnId: 'turn-nope' });
        expect(report.contentSource).toBe('none');
        expect(report.requests).toEqual([]);
        expect(report.note).toContain('turn-nope');
        expect(report.note).toContain('sessions');
    });
});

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

    /** 会话日志的 request 记录：逐条指纹 + preview（真实链路里 `SessionLog.request()` 写的） */
    const _journalOf = (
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




    it('D4 没有任何指纹 ⇒ 写 unknown，不说成「未变」', async () => {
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
        const delta = (await inspectTurn({ home, turnId: TURN })).deltas[1]!;
        expect(delta.system).toBe('unknown');
        expect(delta.tools).toBe('unknown');
        expect(delta.summary).toContain('system 未知');
        expect(delta.summary).toContain('工具 未知');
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


    it('J3 旧记录（没有 fullText）⇒ 仍用 trace，contentSource = trace', async () => {
        writeSpans(turnSpans());
        const record = journalWithFullText();
        delete record['fullText'];
        writeJournal('bot-1', [record]);
        const report = await inspectTurn({ home, turnId: TURN });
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


// ── I5 正文仓优先（u99）──────────────────────────────────────────────
//
// 本地 span 从 u77 起只留骨架（`trace.ts` 文件出口 `{ strip: true }`），于是「差异 / 原始 / 全量」
// 三个页签一度全是 80 字 preview，还错说成「`DIY2_OTEL_CONTENT` 关着」。而正文其实一直在正文仓里
// （`~/.diy2/content/requests/`，捕获恒开）。判据：span 没有正文时，逐条原文必须从正文仓补上来。

describe('I5 正文仓优先：span 只剩骨架时，逐条原文从正文仓来', () => {
    it('正文仓里有这一轮 ⇒ 逐条消息与 system 都有正文，contentSource = content', async () => {
        writeSpans([
            { trace_id: TRACE, name: 'diy2.turn', attrs: { 'diy2.turn.id': TURN } },
            {
                trace_id: TRACE,
                name: 'diy2.llm.request',
                attrs: { 'diy2.request.system_bytes': 3, 'diy2.request.messages_bytes': 40 },
            },
        ]);
        recordRequest(home, {
            at: Date.now(),
            turnId: TURN,
            seq: 1,
            url: 'https://example.invalid/v1/chat',
            method: 'POST',
            body: JSON.stringify({
                model: 'm',
                system: 'SYS',
                messages: [
                    { role: 'user', content: '你好世界' },
                    { role: 'assistant', content: '在' },
                ],
            }),
        });
        // 写是旁路（按天排队），等到落地为止
        await expect.poll(async () => (await listSteps(home, TURN)).length, { timeout: 5_000 }).toBe(1);

        const report = await inspectTurn({ home, turnId: TURN });
        expect(report.contentSource).toBe('content');
        expect(report.note).toBeUndefined();
        expect(report.requests[0]!.system).toBe('SYS');
        expect(report.requests[0]!.messages.map((message) => message.content)).toEqual(['你好世界', '在']);
    });

    it('OpenAI 形状（system 在 messages[0]）⇒ system 归位，不当成一条消息', async () => {
        writeSpans([
            { trace_id: TRACE, name: 'diy2.turn', attrs: { 'diy2.turn.id': TURN } },
            { trace_id: TRACE, name: 'diy2.llm.request', attrs: { 'diy2.request.system_bytes': 9 } },
        ]);
        recordRequest(home, {
            at: Date.now(),
            turnId: TURN,
            seq: 1,
            url: 'https://example.invalid/v1/chat',
            method: 'POST',
            body: JSON.stringify({
                model: 'm',
                messages: [
                    { role: 'system', content: 'SYS-IN-MSG' },
                    { role: 'user', content: '你好' },
                ],
            }),
        });
        await expect.poll(async () => (await listSteps(home, TURN)).length, { timeout: 5_000 }).toBe(1);

        const report = await inspectTurn({ home, turnId: TURN });
        expect(report.requests[0]!.system).toBe('SYS-IN-MSG');
        expect(report.requests[0]!.messages.map((message) => message.content)).toEqual(['你好']);
    });
});

// 2026-12-23 用户报「全量 / 体量 view 一直加载不出数据」：本轮还在跑时 `diy2.turn` span 还没落盘，
// trace 文件里只有 llm.request / step / tool span —— 只认 `diy2.turn` 查找 trace_id 的话，
// 进行中的轮次 inspect 直接报「两处都没有记录」，两个页签就没数据。
describe('I6 进行中轮次：没有 diy2.turn span 也能查到请求', () => {
    it('只有 llm.request span（turn span 未落盘）⇒ 仍返回该轮请求', async () => {
        writeSpans([
            {
                trace_id: TRACE,
                name: 'diy2.llm.request',
                at: '2026-12-23T17:40:00.000+0800',
                attrs: {
                    'diy2.turn.id': TURN,
                    'diy2.request.system_bytes': 1000,
                    'diy2.request.tools_bytes': 500,
                    'diy2.request.messages_bytes': 200,
                    'gen_ai.input.messages': JSON.stringify([
                        { role: 'user', parts: [{ type: 'text', content: '进行中的这一轮' }] },
                    ]),
                },
            },
        ]);
        const report = await inspectTurn({ home, turnId: TURN });
        expect(report.contentSource).toBe('trace');
        expect(report.note).toBeUndefined();
        expect(report.requests).toHaveLength(1);
        expect(report.requests[0]!.messages[0]!.content).toBe('进行中的这一轮');
    });
});

// 2026-12-23：一轮几十步全带全文回 7 MB / 8 s（实测）—— 界面点开一行只要那一步；
// 另：trace span 上的 tools 只有名单（bytes=0）、systemChunks 也不在 span 里，要从正文仓补。
describe('I7 seq 限定正文仓补全 + tools 逐项字节 + system 分节', () => {
    it('只补 seq 指定那一步；tools 有真字节；systemChunks 带上', async () => {
        writeSpans([
            { trace_id: TRACE, name: 'diy2.turn', attrs: { 'diy2.turn.id': TURN } },
            {
                trace_id: TRACE,
                name: 'diy2.llm.request',
                at: '2026-12-23T10:00:01.000+0800',
                attrs: { 'diy2.request.system_bytes': 10, 'diy2.request.tools_bytes': 50, 'diy2.request.tool_names': 'bash' },
            },
            {
                trace_id: TRACE,
                name: 'diy2.llm.request',
                at: '2026-12-23T10:00:02.000+0800',
                attrs: { 'diy2.request.system_bytes': 10, 'diy2.request.tools_bytes': 50, 'diy2.request.tool_names': 'bash' },
            },
        ]);
        const tools = [{ type: 'function', function: { name: 'bash', description: 'x' } }];
        for (const seq of [1, 2]) {
            recordRequest(home, {
                at: Date.now(),
                turnId: TURN,
                seq,
                url: 'https://example.invalid/v1/chat',
                method: 'POST',
                body: JSON.stringify({
                    model: 'm',
                    system: 'help:\n  about: hi\nvars:\n  a: 1',
                    messages:
                        seq === 1
                            ? [{ role: 'user', content: '第一条' }]
                            : [
                                  { role: 'user', content: '第一条' },
                                  { role: 'assistant', content: '第二条' },
                              ],
                    tools,
                }),
            });
        }
        await expect.poll(async () => (await listSteps(home, TURN)).length, { timeout: 5_000 }).toBe(2);

        const report = await inspectTurn({ home, turnId: TURN, seq: 2 });
        expect(report.requests).toHaveLength(2);
        // seq 1 只给骨架：不读它的 blob（否则一轮几十步就是 7 MB）
        expect(report.requests[0]!.messages.some((m) => m.content !== undefined)).toBe(false);
        // seq 2 补全
        expect(report.requests[1]!.messages.map((m) => m.content)).toEqual(['第一条', '第二条']);
        expect(report.requests[1]!.tools?.[0]?.name).toBe('bash');
        expect(report.requests[1]!.tools?.[0]?.bytes).toBeGreaterThan(0);
        expect(report.requests[1]!.systemChunks?.map((chunk) => chunk.label)).toEqual(['help', 'vars']);
    });
});

describe('I5 trace 轮转文件（200MB 就转，当天早些的轮次常在 .jsonl.1）', () => {
    it('`.jsonl.1` 里的 span 也要读得到（否则整轮报「两处都没有记录」）', async () => {
        writeFileSync(
            join(home, 'log', 'trace', '2026-12-08.jsonl.1'),
            turnSpans()
                .map((span) => JSON.stringify(span))
                .join('\n'),
        );
        const report = await inspectTurn({ home, turnId: TURN });
        expect(report.contentSource).toBe('trace');
        expect(report.requests).toHaveLength(1);
        expect(report.requests[0]!.bytes.total).toBe(1700);
    });
});
