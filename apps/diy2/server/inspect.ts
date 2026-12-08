// inspect.ts —— 「这一轮到底发了什么」：把散在两处的**真实数据**合成一份可读报告（u20）。
//
// 为什么需要合成：同一次请求的证据现在分在两个地方，各有各的缺口 ——
//
//   · `<home>/sessions/<botId>.jsonl` 的 `request` 记录（u142）：三段结构（system 按小节 /
//     tools 逐个 / messages 逐条）+ 指纹 + 字节数。**优点是按轮次分好了，缺点是没有全文**
//     （逐条只留 80 字 preview）。
//   · `<home>/log/trace/<日>.jsonl` 的 `diy2.llm.request` span（u7）：`gen_ai.input.messages`
//     是**完整正文**（受 `DIY2_OTEL_CONTENT` 控），`diy2.request.*` 是同一份构成。
//     **优点是全文，缺点是没有 turnId** —— span 上只有 traceId，得靠 `diy2.turn` span 的
//     `diy2.turn.id` 把两者接起来。
//
// 所以本文件只做一件事：**按 turnId 把两边接起来**，缺哪边就说清缺哪边。
// 判据（对应 u20 的验收）：
//   I1 给一个 turnId，拿到那一轮每次请求的 system 全文 + 逐条消息 + tools
//   I2 拿不到全文时**明说原因**（开关关了 / trace 文件轮转掉了），不静默给空
//   I3 每条请求都带三段字节数，能直接看出「这轮为什么这么大」
//
// 为什么先做成命令而不是 UI：用户要先「看效果」。UI 是下一步（u21），
// 而这一层是 UI 也要用的数据源 —— 先把它接对。

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { parseJournal } from '@diy-agent/entity-runtime';

/** 一条消息（全文来自 trace，preview / 指纹来自会话日志） */
export interface InspectMessage {
    readonly role: string;
    /** UTF-8 真字节 */
    readonly bytes: number;
    /** 全文（只有 trace 里有；开关关着 / 文件轮转掉就没有） */
    readonly content?: string;
    /** 前 80 字（会话日志里的 preview，通常都有） */
    readonly preview?: string;
    /** 内容指纹：判「这条前后两次请求变没变」 */
    readonly hash?: string;
}

export interface InspectSegmentBytes {
    readonly system: number;
    readonly tools: number;
    readonly messages: number;
    /** 会话日志记的合计（trace 里没有这个数，由三段相加得到） */
    readonly total: number;
}

/** 一次请求的构成 */
export interface InspectRequest {
    readonly at: string;
    readonly bytes: InspectSegmentBytes;
    /** system 全文（trace 里有才有） */
    readonly system?: string;
    /** system 的分节指纹（会话日志里有：定位「是哪一节变了」） */
    readonly systemChunks?: readonly { readonly label: string; readonly bytes: number; readonly hash: string }[];
    readonly tools?: readonly { readonly name: string; readonly bytes: number }[];
    readonly messages: readonly InspectMessage[];
    readonly modelKey?: string;
}

export interface InspectReport {
    readonly turnId: string;
    readonly requests: readonly InspectRequest[];
    /** 全文从哪来 */
    readonly contentSource: 'trace' | 'journal-only' | 'none';
    /** 拿不到全文时说清为什么（I2） */
    readonly note?: string;
}

/** trace jsonl 的一行（只取本文件要的字段） */
interface SpanLine {
    readonly trace_id?: string;
    readonly name?: string;
    readonly at?: string;
    readonly attrs?: Record<string, unknown>;
}

/** 读 trace 目录里所有 span（跨天：一轮可能跨零点）；`spool/` 不读（那是 OTLP 请求体，形状不同） */
function readSpans(traceDir: string): SpanLine[] {
    let names: string[];
    try {
        // sync-io-ok: 一次性命令（`diy2 traces inspect`），列几十个文件名，不在请求热路径
        names = readdirSync(traceDir).filter((name) => name.endsWith('.jsonl'));
    } catch {
        return [];
    }
    const out: SpanLine[] = [];
    for (const name of names) {
        let text: string;
        try {
            // sync-io-ok: 人在命令行问「这一轮发了什么」，量是几 MB 的本地文件，不在请求热路径
            text = readFileSync(join(traceDir, name), 'utf8');
        } catch {
            continue;
        }
        for (const line of text.split('\n')) {
            if (line.trim() === '') continue;
            try {
                out.push(JSON.parse(line) as SpanLine);
            } catch {
                // 半行（正在写）：跳过
            }
        }
    }
    return out;
}

/** `gen_ai.input.messages`（semconv 形状的 JSON 串）→ 逐条 */
function messagesOf(raw: unknown): InspectMessage[] {
    if (typeof raw !== 'string' || raw === '') return [];
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return [];
    }
    if (!Array.isArray(parsed)) return [];
    return parsed.map((item) => {
        const message = item as { role?: unknown; parts?: unknown };
        const parts = Array.isArray(message.parts) ? message.parts : [];
        // semconv 的正文在 text part 的 `content`；工具调用 / 图片是别的 type（这里不展开）
        const content = parts
            .map((part) => {
                const p = part as { type?: unknown; content?: unknown };
                return p.type === 'text' && typeof p.content === 'string' ? p.content : '';
            })
            .filter((text) => text !== '')
            .join('\n');
        return {
            role: typeof message.role === 'string' ? message.role : 'unknown',
            bytes: Buffer.byteLength(content, 'utf8'),
            content,
        };
    });
}

/** 从 trace 按 turnId 找这一轮的所有请求（重试也各算一根，顺序 = 发生顺序） */
function requestsFromTrace(spans: readonly SpanLine[], turnId: string): InspectRequest[] {
    const traceIds = new Set<string>();
    for (const span of spans) {
        if (span.name === 'diy2.turn' && span.attrs?.['diy2.turn.id'] === turnId && span.trace_id !== undefined) {
            traceIds.add(span.trace_id);
        }
    }
    if (traceIds.size === 0) return [];
    const out: InspectRequest[] = [];
    for (const span of spans) {
        if (span.name !== 'diy2.llm.request') continue;
        if (span.trace_id === undefined || !traceIds.has(span.trace_id)) continue;
        const attrs = span.attrs ?? {};
        const system = Number(attrs['diy2.request.system_bytes'] ?? 0);
        const tools = Number(attrs['diy2.request.tools_bytes'] ?? 0);
        const messages = Number(attrs['diy2.request.messages_bytes'] ?? 0);
        const toolNames = attrs['diy2.request.tool_names'];
        out.push({
            at: span.at ?? '',
            bytes: { system, tools, messages, total: system + tools + messages },
            messages: messagesOf(attrs['gen_ai.input.messages']),
            ...(typeof toolNames === 'string'
                ? { tools: toolNames.split(',').map((name) => ({ name, bytes: 0 })) }
                : {}),
            ...(typeof attrs['diy2.model.key'] === 'string' ? { modelKey: attrs['diy2.model.key'] } : {}),
        });
    }
    return out;
}

/** 会话日志里的 `request` 记录（形状见 `session-journal.ts`） */
interface JournalRequest {
    readonly at?: string;
    readonly bytes?: number;
    readonly modelKey?: string;
    readonly segments?: readonly Record<string, unknown>[];
}

/** 一轮的 request 记录（按 (房间,bot) 分文件，所以缺省要扫全部 bot 的文件） */
function journalRequestsOf(dir: string, turnId: string, botId: string | undefined): JournalRequest[] {
    let names: string[];
    try {
        // sync-io-ok: 与 readSpans 同一处（一次性命令）
        names = readdirSync(dir);
    } catch {
        return [];
    }
    const wanted =
        botId === undefined ? names : [`${botId.replace(/[^\w.-]+/g, '_')}.jsonl`];
    const out: JournalRequest[] = [];
    for (const name of wanted) {
        if (!name.endsWith('.jsonl')) continue;
        let text: string;
        try {
            // sync-io-ok: 与 readSpans 同一处（命令行一次性读）
            text = readFileSync(join(dir, name), 'utf8');
        } catch {
            continue;
        }
        for (const record of parseJournal(text)) {
            if (record.type !== 'request') continue;
            if (record.turnId !== turnId) continue;
            out.push(record as unknown as JournalRequest);
        }
    }
    return out;
}

/** 会话日志的一条 → 报告形状（没有全文，只有 preview） */
function toInspectRequest(record: JournalRequest): InspectRequest {
    const segments = record.segments ?? [];
    const segmentOf = (kind: string): Record<string, unknown> | undefined =>
        segments.find((segment) => segment['kind'] === kind);
    const system = segmentOf('system');
    const tools = segmentOf('tools');
    const messages = segmentOf('messages');
    const rawMessages = (messages?.['messages'] as Record<string, unknown>[] | undefined) ?? [];
    return {
        at: record.at ?? '',
        bytes: {
            system: Number(system?.['bytes'] ?? 0),
            tools: Number(tools?.['bytes'] ?? 0),
            messages: Number(messages?.['bytes'] ?? 0),
            total: Number(record.bytes ?? 0),
        },
        ...(system?.['systemChunks'] === undefined
            ? {}
            : { systemChunks: system['systemChunks'] as InspectRequest['systemChunks'] }),
        ...(tools?.['tools'] === undefined ? {} : { tools: tools['tools'] as InspectRequest['tools'] }),
        messages: rawMessages.map((message) => ({
            role: String(message['role'] ?? 'unknown'),
            bytes: Number(message['bytes'] ?? 0),
            ...(typeof message['preview'] === 'string' ? { preview: message['preview'] } : {}),
            ...(typeof message['hash'] === 'string' ? { hash: message['hash'] } : {}),
        })),
        ...(record.modelKey === undefined ? {} : { modelKey: record.modelKey }),
    };
}

/** 用会话日志补 trace 缺的那几块（分节 / 逐条 preview 与指纹 / 模型键） */
function mergeWithJournal(request: InspectRequest, journal: JournalRequest | undefined): InspectRequest {
    if (journal === undefined) return request;
    const fromJournal = toInspectRequest(journal);
    return {
        ...request,
        // 字节数以 trace 为准（那是「上游实际收到」）；trace 一段都没有时才退回日志
        bytes: request.bytes.total > 0 ? request.bytes : fromJournal.bytes,
        ...(fromJournal.systemChunks === undefined ? {} : { systemChunks: fromJournal.systemChunks }),
        ...(request.modelKey !== undefined || fromJournal.modelKey === undefined
            ? {}
            : { modelKey: fromJournal.modelKey }),
        ...(request.tools !== undefined && request.tools.length > 0
            ? {}
            : fromJournal.tools === undefined
              ? {}
              : { tools: fromJournal.tools }),
        messages:
            request.messages.length > 0
                ? request.messages.map((message, index) => {
                      const fallback = fromJournal.messages[index];
                      if (fallback === undefined) return message;
                      return {
                          ...message,
                          ...(fallback.preview === undefined ? {} : { preview: fallback.preview }),
                          ...(fallback.hash === undefined ? {} : { hash: fallback.hash }),
                          ...(message.bytes === 0 && fallback.bytes > 0 ? { bytes: fallback.bytes } : {}),
                      };
                  })
                : fromJournal.messages,
    };
}

/** 给人看的一行摘要（命令与将来的 UI 共用同一种说法） */
export function describeRequest(request: InspectRequest): string {
    const kb = (bytes: number): string => `${(bytes / 1024).toFixed(1)}KB`;
    const { system, tools, messages, total } = request.bytes;
    return (
        `${request.at} 合计 ${kb(total)} = system ${kb(system)} + tools ${kb(tools)} + messages ${kb(messages)}` +
        (request.modelKey === undefined ? '' : `  [${request.modelKey}]`)
    );
}

/**
 * 按 turnId 出报告。
 *
 * @param opts.home 数据根（`<home>/sessions` 与 `<home>/log/trace` 都在它下面）
 * @param opts.turnId 目标轮次
 * @param opts.botId 只看某个 bot（缺省 = 扫 `sessions/` 下全部文件）
 */
export function inspectTurn(opts: { home: string; turnId: string; botId?: string }): InspectReport {
    const { home, turnId } = opts;
    const sessionsDir = join(home, 'sessions');
    const traceDir = join(home, 'log', 'trace');

    const journalRequests = journalRequestsOf(sessionsDir, turnId, opts.botId);
    const traceRequests = requestsFromTrace(readSpans(traceDir), turnId);

    if (journalRequests.length === 0 && traceRequests.length === 0) {
        return {
            turnId,
            requests: [],
            contentSource: 'none',
            note:
                `这一轮在两处都没有记录：${sessionsDir} 里没有 turnId=${turnId} 的 request 行，` +
                `${traceDir} 里也没有对应的 diy2.turn span（trace 文件按天轮转，太旧的会被清）`,
        };
    }

    if (traceRequests.length > 0) {
        const hasContent = traceRequests.some((request) => request.messages.some((m) => m.content !== undefined));
        return {
            turnId,
            requests: traceRequests.map((request, index) => mergeWithJournal(request, journalRequests[index])),
            contentSource: 'trace',
            ...(hasContent
                ? {}
                : {
                      note:
                          'span 找到了但没有正文：`gen_ai.input.messages` 受 `DIY2_OTEL_CONTENT` 控，' +
                          '当前实例可能是 production（缺省关）。查开关：`diy2 traces status`',
                  }),
        };
    }

    return {
        turnId,
        requests: journalRequests.map((record) => toInspectRequest(record)),
        contentSource: 'journal-only',
        note:
            '只有会话日志里的摘要（逐条 80 字 preview）：全文在 span 上，而 span 文件已被轮转清掉' +
            '（`FileSpanExporter` 缺省留 5 个文件 / 14 天）',
    };
}
