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
        // 中文按 UTF-8 真字节算（4 个字 = 12 字节）
        expect(request.messages[0]!.bytes).toBe(12);
        // tools 名字来自 `diy2.request.tool_names`
        expect(request.tools?.map((t) => t.name)).toEqual(['bash', 'read']);
        expect(request.modelKey).toBe('gh@commandcode/deepseek/deepseek-v4.1-flash');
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
