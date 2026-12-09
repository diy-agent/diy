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

import { contextTreeOf, parseJournal, type ContextTree, type TranscriptEntry } from '@diy-agent/entity-runtime';

/** 一条消息（全文来自 trace，preview / 指纹来自会话日志） */
export interface InspectMessage {
    readonly role: string;
    /**
     * UTF-8 真字节，**整条消息**（含 tool_call / reasoning），不是光文本那段。
     *
     * 为什么不能只算文本：助手只调工具时 `parts` 里全是 `tool_call`，一个 text part 都没有 ——
     * 真机上一条 272 字节的 assistant 消息，按文本算字节是 0、全文也是空串，界面上看就是
     * 「有 272 字节但点开一片空白」。字节要和 `diy2.request.messages_bytes` 同口径，人才对得上总数。
     */
    readonly bytes: number;
    /** 文本部分（只有 trace 里有；开关关着 / 文件轮转掉就没有） */
    readonly content?: string;
    /** 这条消息发起的工具调用（assistant 那条才有） */
    readonly toolCalls?: readonly { readonly name: string; readonly id?: string; readonly arguments?: string }[];
    /** 思维链（部分模型的 reasoning part） */
    readonly reasoning?: string;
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
    /**
     * 按位置分段的 **token 估算**（`contextTreeOf`）：回答 inspect 的字节答不了的那个问题 ——
     * 「历史 / system / 本轮增量各占多少」。数字是估算（与压缩判据同一口径），
     * 界面上必须与真实字节分开说，不许混成一个「大小」。
     */
    readonly tree?: ContextTree | undefined;
    /** 没算出树时说清为什么（历史被压缩重写掉了 / 会话日志不在这个数据根下） */
    readonly treeNote?: string | undefined;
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
        // parts 的 type：`text`（正文）/ `tool_call`（调工具）/ `reasoning`（思维链）/ `tool_call_response`。
        // **三样都要留**：只取 text 会把「调工具那一步」整条变成空白 —— 而那正是排查最想看的。
        const texts: string[] = [];
        const toolCalls: { name: string; id?: string; arguments?: string }[] = [];
        const reasons: string[] = [];
        for (const part of parts) {
            const p = part as { type?: unknown; content?: unknown; name?: unknown; id?: unknown; arguments?: unknown };
            if (p.type === 'text' && typeof p.content === 'string') texts.push(p.content);
            else if (p.type === 'tool_call' && typeof p.name === 'string') {
                toolCalls.push({
                    name: p.name,
                    ...(typeof p.id === 'string' ? { id: p.id } : {}),
                    ...(typeof p.arguments === 'string' ? { arguments: p.arguments } : {}),
                });
            } else if (p.type === 'reasoning' && typeof p.content === 'string') reasons.push(p.content);
        }
        const content = texts.join('\n');
        return {
            role: typeof message.role === 'string' ? message.role : 'unknown',
            bytes: Buffer.byteLength(JSON.stringify(item), 'utf8'),
            content,
            ...(toolCalls.length === 0 ? {} : { toolCalls }),
            ...(reasons.length === 0 ? {} : { reasoning: reasons.join('\n') }),
        };
    });
}

/**
 * 这一轮在 trace 里存在吗（有没有 `diy2.turn` span）。
 *
 * 与「有没有 llm 请求」分开判：一轮可能**跑过但没有发成请求**（模型不可用 / 被取消），
 * 那时它仍然「有记录」，只是拿不到上下文 —— 两件事不能混成「两处都没有」。
 */
function turnSpanFound(spans: readonly SpanLine[], turnId: string): boolean {
    return spans.some(
        (span) => span.name === 'diy2.turn' && span.attrs?.['diy2.turn.id'] === turnId && span.trace_id !== undefined,
    );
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
            ...(typeof attrs['gen_ai.system_instructions'] === 'string'
                ? { system: attrs['gen_ai.system_instructions'] }
                : {}),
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
    /** 轮次号（`parseJournal` 的白名单要求它在，否则整条被过滤） */
    readonly turn?: number;
    readonly bytes?: number;
    readonly modelKey?: string;
    readonly segments?: readonly Record<string, unknown>[];
}

/** 一轮的 request 记录（按 (房间,bot) 分文件，所以缺省要扫全部 bot 的文件） */
function journalRequestsOf(
    dir: string,
    turnId: string,
    botId: string | undefined,
): { records: JournalRequest[]; file?: string } {
    let names: string[];
    try {
        // sync-io-ok: 与 readSpans 同一处（一次性命令）
        names = readdirSync(dir);
    } catch {
        return { records: [] };
    }
    const wanted =
        botId === undefined ? names : [`${botId.replace(/[^\w.-]+/g, '_')}.jsonl`];
    const out: JournalRequest[] = [];
    let file: string | undefined;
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
            // 记下「这一轮在谁的文件里」：算上下文树时只读那一份 checkpoint ——
            // 不指定 botId 时扫全部文件会取到**别的 bot** 的 checkpoint（实测：拿到 2 条）
            file ??= join(dir, name);
        }
    }
    return { records: out, ...(file === undefined ? {} : { file }) };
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

/**
 * 工具清单的字节：trace 只给名单（`diy2.request.tool_names`，搏号拼接，**没有逐个字节**），
 * 会话日志给逐条 `{ name, bytes }`。按名字把字节补上去。
 *
 * 不补的后果：界面上「工具」页签每行都是 `0B bash` —— 人以为工具是空的，
 * 而 `tools 18.6KB` 那个数就在同一行里，自相矛盾。
 */
function mergeTools(
    fromTrace: InspectRequest['tools'],
    fromJournal: InspectRequest['tools'],
): InspectRequest['tools'] | undefined {
    if (fromTrace === undefined || fromTrace.length === 0) return fromJournal;
    if (fromJournal === undefined) return fromTrace;
    const bytesByName = new Map(fromJournal.map((tool) => [tool.name, tool.bytes]));
    return fromTrace.map((tool) => ({ name: tool.name, bytes: bytesByName.get(tool.name) ?? tool.bytes }));
}

/** 用会话日志补 trace 缺的那几块（分节 / 逐条 preview 与指纹 / 工具字节 / 模型键） */
function mergeWithJournal(request: InspectRequest, journal: JournalRequest | undefined): InspectRequest {
    if (journal === undefined) return request;
    const fromJournal = toInspectRequest(journal);
    const tools = mergeTools(request.tools, fromJournal.tools);
    return {
        ...request,
        // 字节数以 trace 为准（那是「上游实际收到」）；trace 一段都没有时才退回日志
        bytes: request.bytes.total > 0 ? request.bytes : fromJournal.bytes,
        ...(fromJournal.systemChunks === undefined ? {} : { systemChunks: fromJournal.systemChunks }),
        ...(request.modelKey !== undefined || fromJournal.modelKey === undefined
            ? {}
            : { modelKey: fromJournal.modelKey }),
        ...(tools === undefined ? {} : { tools }),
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
 * 这一轮**真正会发给模型**的条目（= 最近一份 checkpoint 的 `entries`）。
 *
 * 为什么读 checkpoint 而不是自己拼历史：会话日志的 append 只有增量，全量只在 checkpoint 里
 * （`session-journal.ts` 的 `checkpoint` 记录）。压缩之后「哪些还在」正是 checkpoint 说的，
 * 自己拼会把压缩掉的东西也算回来 —— 那正是「历史占 98%」这类假结论的来源。
 *
 * @param maxTurn 只要 `<= maxTurn` 的条目（这一轮之后加进来的不该算进「当时发了什么」）
 */
/**
 * 这一轮**当时能发给模型**的条目。
 *
 * ⚠️ 这个函数能给的只有「当时那一份」。会话日志里：
 *   · `checkpoint` 是全量，但**只在压缩 / 开新会话时写**，且只保留**最新**那一份；
 *   · `append` 只有增量，而且会被压缩后的重写冲掉（`session-journal.ts` 的 `collapsed`）。
 *
 * 所以「很久之前某一轮的完整 transcript」可能**根本不存在**了 —— 那就返回空，
 * 由调用方说清「这一轮的历史已经被压缩重写掉了」，**不拿别的轮次凑**（凑出来的数字
 * 比没有更坏：它会让人得出「这轮历史只有 23 tok」这种完全错误的结论）。
 *
 * @param maxTurn 这一轮的轮次号
 */
function transcriptAt(journalFile: string, maxTurn: number): TranscriptEntry[] {
    let text: string;
    try {
        // sync-io-ok: 一次性命令（与 readSpans / journalRequestsOf 同一处）
        text = readFileSync(journalFile, 'utf8');
    } catch {
        return [];
    }
    let checkpoint: { turn: number; entries: TranscriptEntry[] } | undefined;
    const appended: TranscriptEntry[] = [];
    for (const record of parseJournal(text)) {
        if (record.type === 'checkpoint') {
            // ⚠️ 不能按「checkpoint.turn <= maxTurn」筛：checkpoint 记的是**到那一刻为止的全量**，
            // 一份 turn=69 的 checkpoint 里同样有 turn=35 的条目（实测踩到：按前者筛就把
            // 唯一那份 checkpoint 整个排除了，结果说「历史已被压缩重写」—— 而它其实在）。
            // 正确做法：取**最新**那份，再按**条目自己的** turn 过滤。
            if (checkpoint === undefined || record.turn > checkpoint.turn) {
                checkpoint = { turn: record.turn, entries: record.entries };
            }
            continue;
        }
        if (record.type === 'append') {
            appended.push(...record.entries.filter((entry) => (entry.turn ?? 0) <= maxTurn));
        }
    }
    // checkpoint（那一刻的全量）+ 之后到这一轮为止的增量
    const base = checkpoint?.entries.filter((entry) => (entry.turn ?? 0) <= maxTurn) ?? [];
    const merged = [...base, ...appended];
    if (merged.length === 0) return [];
    return merged;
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

    const { records: journalRequests, file: journalFile } = journalRequestsOf(sessionsDir, turnId, opts.botId);
    const spans = readSpans(traceDir);
    const turnFound = turnSpanFound(spans, turnId);
    const traceRequests = requestsFromTrace(spans, turnId);

    if (journalRequests.length === 0 && traceRequests.length === 0 && !turnFound) {
        return {
            turnId,
            requests: [],
            contentSource: 'none',
            note:
                `这一轮在两处都没有记录：${sessionsDir} 里没有 turnId=${turnId} 的 request 行，` +
                `${traceDir} 里也没有对应的 diy2.turn span（trace 文件按天轮转，太旧的会被清）`,
        };
    }

    // 这一轮的轮次号：优先取 journal 里记的（trace 上没有 turn 号）。取**首次**请求那条 ——
    // 那一轮开始时哪些条目还在，是「当时发了什么」的起点。
    const turnNo = journalRequests[0]?.turn;
    const treeResult = treeOf({
        ...(journalFile === undefined ? {} : { journalFile }),
        maxTurn: turnNo ?? Number.MAX_SAFE_INTEGER,
        system: traceRequests[0]?.system,
    });
    const tree = treeResult.tree;
    const treeNote = treeResult.note;

    if (traceRequests.length > 0) {
        const hasContent = traceRequests.some((request) => request.messages.some((m) => m.content !== undefined));
        return {
            turnId,
            requests: traceRequests.map((request, index) => mergeWithJournal(request, journalRequests[index])),
            ...(tree === undefined ? {} : { tree }),
            ...(treeNote === undefined ? {} : { treeNote }),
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
        ...(tree === undefined ? {} : { tree }),
        ...(treeNote === undefined ? {} : { treeNote }),
        contentSource: 'journal-only',
        note:
            '只有会话日志里的摘要（逐条 80 字 preview）：全文在 span 上，而 span 文件已被轮转清掉' +
            '（`FileSpanExporter` 缺省留 5 个文件 / 14 天）',
    };
}

/**
 * 按位置分段的 token 估算（`contextTreeOf`，u23）。
 *
 * 三个输入各有来源：transcript 来自 checkpoint、system 来自 trace（拿不到就没有），
 * delta（本轮变量增量）目前不给 —— 它是拼进 system 末尾那一节，单独算需要 session 的内部状态，
 * 而 `contextTreeOf` 是纯函数。**宁缺不瞎填**：没有就不显示这一段。
 */
function treeOf(input: {
    journalFile?: string | undefined;
    maxTurn: number;
    system: string | undefined;
}): { tree?: ContextTree; note?: string } {
    if (input.journalFile === undefined) {
        return { note: '算不出上下文分段：会话日志不在这个数据根下（`<home>/sessions/` 里没有这一轮的记录）' };
    }
    if (input.maxTurn === Number.MAX_SAFE_INTEGER) {
        return { note: '算不出上下文分段：`<home>/sessions/` 里没有这一轮的 request 记录（轮次号拿不到）' };
    }
    const transcript = transcriptAt(input.journalFile, input.maxTurn);
    if (transcript.length === 0) {
        return {
            note:
                `算不出上下文分段：第 ${String(input.maxTurn)} 轮的历史已经被压缩重写掉了` +
                '（会话日志里只留最新的 checkpoint，append 增量也被冲掉）—— ' +
                '这一段**当初发了什么**已经无法还原，不拿别的轮次凑',
        };
    }
    return {
        tree: contextTreeOf({
            transcript,
            ...(input.system === undefined ? {} : { system: input.system }),
        }),
    };
}
