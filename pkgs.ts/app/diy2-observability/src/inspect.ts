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

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { ContextTree } from '@diy-agent/agent';

import { dayOfEntry, listSteps, readBlob, readManifest } from '@diy-agent/diy2-storage';
import { systemTextOf } from '@diy-agent/diy2-runtime';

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
    /**
     * system 全文的指纹（来自 span 的 `diy2.request.system_hash`）。
     *
     * 判「system 变了没」靠它 —— 会话日志有分节指纹，但 trace-only 的那条路径没有
     * （全文轮转掉了）。两边都拿不到就写 `unknown`，**不冒充「没变」**。
     */
    readonly systemHash?: string;
    readonly bytes: InspectSegmentBytes;
    /** system 全文（trace 里有才有） */
    readonly system?: string;
    /** system 的分节指纹（会话日志里有：定位「是哪一节变了」） */
    readonly systemChunks?: readonly { readonly label: string; readonly bytes: number; readonly hash: string }[];
    readonly tools?: readonly { readonly name: string; readonly bytes: number }[];
    /** 工具整段的指纹（会话日志里有）：判「工具定义变了没」——只有名单比不出来 */
    readonly toolsHash?: string;
    readonly messages: readonly InspectMessage[];
    readonly modelKey?: string;
}

export interface InspectReport {
    readonly turnId: string;
    readonly requests: readonly InspectRequest[];
    /**
     * 逐步增量（u37）：`deltas[i]` = 第 i+1 次请求相对**上一次**变了什么。
     *
     * 与 `requests` 等长、下标对齐：第一次请求的 `comparedTo` 是 undefined（没有「上一步」）。
     * 放在服务端算而不是各端各算：命令与界面必须说同一句话（否则「行上 +2 条，点开是 3 条」）。
     */
    readonly deltas: readonly RequestDelta[];
    /**
     * 按位置分段的 **token 估算**（`contextTreeOf`）：回答 inspect 的字节答不了的那个问题 ——
     * 「历史 / system / 本轮增量各占多少」。数字是估算（与压缩判据同一口径），
     * 界面上必须与真实字节分开说，不许混成一个「大小」。
     */
    readonly tree?: ContextTree | undefined;
    /** 没算出树时说清为什么（历史被压缩重写掉了 / 会话日志不在这个数据根下） */
    readonly treeNote?: string | undefined;
    /** 全文从哪来 */
    /**
     * 全文从哪来：
     *   · `journal` —— 会话日志里的**本地全文副本**（u50），与实际发出同源
     *   · `content` —— 正文仓里的逐条原文（u99）：span 只剩骨架后，新轮次的正文在这里
     *   · `trace`   —— span 上那份（受 4KB 预算，**是截断版**）
     *   · `journal-only` —— 只有会话日志的摘要（preview），没有正文
     *   · `none`    —— 两处都没记录
     */
    readonly contentSource: 'journal' | 'content' | 'trace' | 'journal-only' | 'none';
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

/**
 * 读 trace 目录里**属于这一轮**的 span（跨天；`spool/` 不读）。
 *
 * 为什么要做文本预滤：trace 一天几十 MB，全量 JSON.parse 一次要 ~3s（2026-12-23 实测）；
 * 两衣扫描：① 先找带 turnId 的行（收集 trace_id）；② 再取这些 trace 的行。
 * trace_id 是整轮共用的（turn span 还没落盘时 llm.request / step / tool 也带它）。
 */
function readSpans(traceDir: string, turnId: string): SpanLine[] {
    let names: string[];
    try {
        // 轮转出来的 `.jsonl.1` / `.jsonl.2` 也要读：一轮可能落在被轮转走的那份里
        // （10MB 就转，当天早些时候的轮次经常已在 .1；只看 `.jsonl` 会把它报成「两处都没有记录」）。
        // sync-io-ok: 一次性命令（`diy2 traces inspect`），列几十个文件名，不在请求热路径
        names = readdirSync(traceDir)
            .filter((name) => /\.jsonl(\.\d+)?$/.test(name))
            .sort();
    } catch {
        return [];
    }
    // 按日期分组（文件名以 YYYY-MM-DD 开头）：trace 目录留 14 天 ≈ 220 MB（实测），
    // 全读要 1.5s；先只读最新一天（绝大多数点击都在当天），找不到再扩到前一天 / 全量。
    const byDate = new Map<string, string[]>();
    for (const name of names) {
        const date = name.slice(0, 10);
        const list = byDate.get(date);
        if (list === undefined) byDate.set(date, [name]);
        else list.push(name);
    }
    const dates = [...byDate.keys()].sort().reverse();
    if (dates.length === 0) return [];
    const loaded: string[] = [];
    const added = new Set<string>();
    const tryDates = (count: number): SpanLine[] => {
        for (const date of dates.slice(0, count)) {
            for (const name of byDate.get(date) ?? []) {
                if (added.has(name)) continue;
                added.add(name);
                try {
                    // sync-io-ok: 人在命令行问「这一轮发了什么」，量是几 MB 的本地文件，不在请求热路径
                    loaded.push(readFileSync(join(traceDir, name), 'utf8'));
                } catch {
                    // 读不到就跳过
                }
            }
        }
        const traceIds = new Set<string>();
        for (const text of loaded) {
            for (const line of text.split('\n')) {
                if (line.trim() === '' || !line.includes(turnId)) continue;
                try {
                    const span = JSON.parse(line) as SpanLine;
                    if (span.attrs?.['diy2.turn.id'] === turnId && span.trace_id !== undefined) traceIds.add(span.trace_id);
                } catch {
                    // 半行（正在写）：跳过
                }
            }
        }
        if (traceIds.size === 0) return [];
        const markers = [...traceIds];
        const out: SpanLine[] = [];
        for (const text of loaded) {
            for (const line of text.split('\n')) {
                if (line.trim() === '') continue;
                if (!markers.some((id) => line.includes(id))) continue;
                try {
                    const span = JSON.parse(line) as SpanLine;
                    if (span.trace_id !== undefined && traceIds.has(span.trace_id)) out.push(span);
                } catch {
                    // 半行（正在写）：跳过
                }
            }
        }
        return out;
    };
    const steps = dates.length <= 2 ? [dates.length] : [1, 2, dates.length];
    for (const count of steps) {
        const out = tryDates(count);
        if (out.length > 0) return out;
    }
    return [];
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
    // **任何带了 turn id 的 span 都算**（不光 `diy2.turn`）：这一轮还在跑时 turn span 还没落盘，
    // 只有 llm.request / step / tool span 在 trace 文件里 —— 只认 `diy2.turn` 会把进行中的轮次
    // 报成「两处都没有记录」，界面的「全量 / 体量」就永远点不开（2026-12-23 用户报）。
    for (const span of spans) {
        if (span.attrs?.['diy2.turn.id'] === turnId && span.trace_id !== undefined) {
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
            ...(typeof attrs['diy2.request.system_hash'] === 'string'
                ? { systemHash: attrs['diy2.request.system_hash'] }
                : {}),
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
    /**
     * 本地全文副本（u50）：`{ system?, messages?, tools? }`。
     *
     * 有了它，「界面显示的 system」才与「实际发出的」同源；没有时（旧记录 / 超本地上限）
     * 只能退回 span 上那份 4KB 截断版，并明说「是截断版」。
     */
    readonly fullText?: { readonly system?: string; readonly messages?: unknown; readonly tools?: unknown };
}

/** 一轮的 request 记录（按 (房间,bot) 分文件，所以缺省要扫全部 bot 的文件）。
 *
 * ⚠️ **只对历史会话有效**（2026-12-11）：`request` 记录已移出会话日志（它是卡顿的根因），
 * 新会话里一条都没有 —— 所以先做一次廉价的文本探测，没有就直接返回，不解析整份文件。
 * 等老会话被 `commit()` 重写清空之后，这个函数与它对 `JournalRequest` 的依赖可以整段删掉。
 */
function journalRequestsOf(
    _dir: string,
    _turnId: string,
    _botId: string | undefined,
): { records: JournalRequest[]; file?: string } {
    /*
     * **没有了**（2026-12-12，u258）：`request` 记录 2026-12-11 就移出了会话日志（卡顿根因），
     * 历史副本原本只在 `sessions/*.jsonl` 里；会话文件退役后这条来源彻底消失。
     * 要「每轮发了什么」看 otel span（`requestsFromTrace`）—— 那是唯一还活着的来源。
     */
    return { records: [] };
}

/** 会话日志的一条 → 报告形状（没有全文，只有 preview） */
/**
 * 从一条「发给上游的消息」里取正文（本地全文副本用，u50）。
 *
 * 三种形状都要认：`content` 是字符串（最常见）、是 part 数组（多模态 / 工具调用）、
 * 或者压根没有 `content` 只有工具调用（那就没有正文，返回 undefined 而不是空串）。
 */
function textOfMessage(message: unknown): string | undefined {
    if (message === null || typeof message !== 'object') return undefined;
    const content = (message as { content?: unknown }).content;
    if (typeof content === 'string') return content === '' ? undefined : content;
    if (Array.isArray(content)) {
        const texts = content
            .map((part) => {
                if (typeof part === 'string') return part;
                const text = (part as { text?: unknown }).text;
                return typeof text === 'string' ? text : undefined;
            })
            .filter((text): text is string => text !== undefined);
        return texts.length === 0 ? undefined : texts.join('\n');
    }
    return undefined;
}

function toInspectRequest(record: JournalRequest): InspectRequest {
    const segments = record.segments ?? [];
    const segmentOf = (kind: string): Record<string, unknown> | undefined =>
        segments.find((segment) => segment['kind'] === kind);
    const system = segmentOf('system');
    const tools = segmentOf('tools');
    const messages = segmentOf('messages');
    const rawMessages = (messages?.['messages'] as Record<string, unknown>[] | undefined) ?? [];
    const full = record.fullText;
    const fullMessages = Array.isArray(full?.messages) ? (full.messages as unknown[]) : undefined;
    return {
        at: record.at ?? '',
        bytes: {
            system: Number(system?.['bytes'] ?? 0),
            tools: Number(tools?.['bytes'] ?? 0),
            messages: Number(messages?.['bytes'] ?? 0),
            total: Number(record.bytes ?? 0),
        },
        ...(typeof full?.system === 'string' ? { system: full.system } : {}),
        ...(system?.['systemChunks'] === undefined
            ? {}
            : { systemChunks: system['systemChunks'] as InspectRequest['systemChunks'] }),
        ...(tools?.['tools'] === undefined ? {} : { tools: tools['tools'] as InspectRequest['tools'] }),
        ...(typeof tools?.['hash'] === 'string' ? { toolsHash: tools['hash'] } : {}),
        messages: rawMessages.map((message, index) => {
            const full = fullMessages?.[index];
            const text = textOfMessage(full);
            const calls = toolCallsOf(full);
            // preview 优先给人话（正文首句 / `→ 工具(参数)`），最后才退回日志里的 JSON 摘要 ——
            // 真机上一条只调工具的 assistant，摘要是 `{"role":"assistant","content":null,…}`，
            // 人看不出它干了什么。
            const preview =
                text === undefined
                    ? calls.length === 0
                        ? (typeof message['preview'] === 'string' ? message['preview'] : undefined)
                        : `→ ${calls[0]!.name}(${(calls[0]!.arguments ?? '').replace(/\s+/g, ' ').slice(0, 60)})`
                    : text.replace(/\s+/g, ' ').slice(0, 80);
            return {
                role: String(message['role'] ?? 'unknown'),
                bytes: Number(message['bytes'] ?? 0),
                ...(text === undefined ? {} : { content: text }),
                ...(calls.length === 0 ? {} : { toolCalls: calls }),
                ...(preview === undefined ? {} : { preview }),
                ...(typeof message['hash'] === 'string' ? { hash: message['hash'] } : {}),
            };
        }),
        ...(record.modelKey === undefined ? {} : { modelKey: record.modelKey }),
    };
}

/**
 * 人读的片段（差异列表里那一行靠它）：正文优先；没有正文（只调工具 / 只有思维链）时
 * 用 `→ 工具名(参数)` / `💭 思维链首行` 顶上。
 *
 * 为什么不能只给 journal 的 preview：那条是 `content ?? message` 的 JSON ——
 * 真机上一条「只调工具的 assistant」预览出来是一整串 `{"role":"assistant","content":null,…}`，
 * 人看不出它做了什么（同一份数据里明明有 tool_call）。
 */
function humanPreview(message: InspectMessage): string | undefined {
    const text = message.content?.trim();
    if (text !== undefined && text !== '') return text.replace(/\s+/g, ' ').slice(0, 80);
    const call = message.toolCalls?.[0];
    if (call !== undefined) {
        const args = (call.arguments ?? '').replace(/\s+/g, ' ').slice(0, 60);
        return `→ ${call.name}(${args})`;
    }
    const reasoning = message.reasoning?.split('\n')[0]?.trim();
    if (reasoning !== undefined && reasoning !== '') return `💭 ${reasoning.slice(0, 70)}`;
    return undefined;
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
/** 从一条「发给上游的消息」里取工具调用（本地全文副本用） */
function toolCallsOf(message: unknown): { name: string; id?: string; arguments?: string }[] {
    if (message === null || typeof message !== 'object') return [];
    const calls = (message as { tool_calls?: unknown }).tool_calls;
    if (!Array.isArray(calls)) return [];
    return calls.flatMap((call) => {
        const fn = (call as { function?: { name?: unknown; arguments?: unknown } }).function;
        if (typeof fn?.name !== 'string') return [];
        return [
            {
                name: fn.name,
                ...(typeof (call as { id?: unknown }).id === 'string' ? { id: (call as { id: string }).id } : {}),
                ...(typeof fn.arguments === 'string' ? { arguments: fn.arguments } : {}),
            },
        ];
    });
}

/**
 * 逐条消息取哪一份（u50 修正，2026-12-10 用户报「全量 / 差异里 system 那条是错的」）。
 *
 * 为什么不能按下标硬拼：**两个列表不是一回事**。
 *   · 会话日志的 `fullText.messages` = 我们**交给模型的那份**（真机 35 条，不带 system）；
 *   · span 上的 `gen_ai.input.messages` = 我们**为了显示拼的**那份（真机 28 条，
 *     开头多一条「+8 条较早消息因字节预算未带上」，压缩后条目被替换）。
 * 两边条数不同，按下标拼就把「日志第 0 条 user 的正文」贴到「trace 第 0 条 system」上 ——
 * 界面上于是出现「system 里是用户那句话」。所以：**日志有全文就以日志为准**（它与原件同源），
 * 只在两边条数相等且同位置的 role 也对得上时，才用日志补 trace 缺的那几块。
 */
function journalMessagesOf(request: InspectRequest, fromJournal: InspectRequest): InspectRequest['messages'] {
    if (fromJournal.messages.some((message) => message.content !== undefined)) return fromJournal.messages;
    if (request.messages.length === 0) return fromJournal.messages;
    return request.messages.map((message, index) => {
        const fallback = fromJournal.messages[index];
        // role 不同 = 两份列表不是同一序列：宁可少给正文，也不能张冠李戴
        if (fallback === undefined || fallback.role !== message.role) return message;
        const human = humanPreview(message);
        return {
            ...message,
            ...(human !== undefined
                ? { preview: human }
                : fallback.preview === undefined
                  ? {}
                  : { preview: fallback.preview }),
            ...(fallback.hash === undefined ? {} : { hash: fallback.hash }),
            ...(message.bytes === 0 && fallback.bytes > 0 ? { bytes: fallback.bytes } : {}),
        };
    });
}

function mergeWithJournal(request: InspectRequest, journal: JournalRequest | undefined): InspectRequest {
    if (journal === undefined) return request;
    const fromJournal = toInspectRequest(journal);
    const tools = mergeTools(request.tools, fromJournal.tools);
    return {
        ...request,
        // 字节数以 trace 为准（那是「上游实际收到」）；trace 一段都没有时才退回日志
        bytes: request.bytes.total > 0 ? request.bytes : fromJournal.bytes,
        // 全文以**本地副本**为准（u50）：span 上那份受 4KB 预算，是截断版
        ...(fromJournal.system === undefined ? {} : { system: fromJournal.system }),
        ...(fromJournal.systemChunks === undefined ? {} : { systemChunks: fromJournal.systemChunks }),
        ...(request.modelKey !== undefined || fromJournal.modelKey === undefined
            ? {}
            : { modelKey: fromJournal.modelKey }),
        ...(tools === undefined ? {} : { tools }),
        ...(request.toolsHash === undefined && fromJournal.toolsHash !== undefined
            ? { toolsHash: fromJournal.toolsHash }
            : {}),
        messages: journalMessagesOf(request, fromJournal),
    };
}

// ── 逐步增量（u37）───────────────────────────────────────────────────────
//
// 人问的从来不是「这一步发了多大」，而是「比上一步多了什么」——生产实例上一轮两步：
// 868 条/1,450,081B → 870 条/1,451,608B。字节差算得出来，但**多的是哪两条**说不出来。
// 这里按消息身份（指纹优先，没指纹退到 role+字节+preview）做一次比对：
//   · 指纹都在 ⇒ 最长公共子序列对齐（消息不只会追加，压缩之后会整段重写）
//   · 指纹缺一条 ⇒ 退回位置对齐，并明说是位置对齐（比假装确定好）
//   · 重写得太多（公共部分不到一半）⇒ 说「整体重写」，不再列几十条假 diff

export type DeltaChange = 'added' | 'removed' | 'modified';

/** 一条消息的变化 */
export interface DeltaItem {
    readonly change: DeltaChange;
    readonly role: string;
    /** 位置（1 起）：added / modified 用新位置，removed 用旧位置 */
    readonly index: number;
    /**
     * 上一次请求里它在第几条（1 起）；rewritten / added 没有。
     *
     * 界面要拿「改写前的那一条」的**正文**做左右并排 diff（u46），而正文在
     * `requests[i-1].messages[...]` 里 —— 没有这个下标就只能靠位置猜，一处插入就全错位。
     */
    readonly prevIndex?: number;
    readonly bytes: number;
    readonly deltaBytes: number;
    /** 变化后的前 80 字（会话日志的 preview，内容关着也有） */
    readonly preview?: string;
    /** modified 才有：改之前的前 80 字 */
    readonly before?: string;
}

/** system / 工具这两个「段」的变化（粒度到小节 / 工具名） */
export interface DeltaPart {
    readonly label: string;
    readonly change: DeltaChange;
    readonly deltaBytes: number;
}

/** `same` / `changed` / `unknown`：判不出就写 unknown，**不冒充「没变」** */
export type SegmentVerdict = 'same' | 'changed' | 'unknown';

/** 一次请求相对上一步的变化（与 `requests` 下标对齐） */
export interface RequestDelta {
    /** 第几次请求（1 起，与 `requests` 下标 +1 相等） */
    readonly index: number;
    /** 相对哪一次（1 起）；第一次请求没有 */
    readonly comparedTo?: number;
    /**
     * 这一条是**初始请求**：没有「上一步」，所以拿**空请求**当基线比 ——
     * 于是这次带上了什么（system 各节 / 工具 / 首条输入）全是「新增」。
     *
     * 为什么这么做（用户 2026-12-10）：「第一行为啥是空的，第一行应该是有系统提示词」。
     * 原来这里只返回一句「没有上一步可比」，而「系统提示词」页签又被取消了 ——
     * 于是**第一次请求点开是一片空**，而那正是「这一轮拿什么开的场」。
     */
    readonly initial?: boolean;
    /** 消息条数 / 消息字节的增减（按会话日志或 span 的 `diy2.request.messages_*`） */
    readonly countDelta: number;
    readonly bytesDelta: number;
    /** 消息被整体重写（压缩之后）而不是追加：这时逐条对齐不可靠 */
    readonly rewritten: boolean;
    /** 对齐方式：`hash`（指纹）/ `position`（没有指纹，按位置比） */
    readonly alignment: 'hash' | 'position';
    readonly items: readonly DeltaItem[];
    readonly system: SegmentVerdict;
    readonly systemItems?: readonly DeltaPart[];
    readonly tools: SegmentVerdict;
    readonly toolItems?: readonly DeltaPart[];
    /** 一句话：`+2 条（assistant 1 · tool 1）· +685 B · system 未变 · 工具 未变` */
    readonly summary: string;
}

/** 一条消息的「身份」：有指纹用指纹，没有就退到 role+字节+preview */
function keyOfMessage(message: InspectMessage): string {
    if (message.hash !== undefined) return `h:${message.hash}`;
    return `f:${message.role}:${String(message.bytes)}:${message.preview ?? ''}`;
}

const LCS_CELL_LIMIT = 4_000_000;

/**
 * 最长公共子序列（按消息身份）：返回 `[旧下标, 新下标]` 对。
 *
 * 用 LCS 而不是「前缀 + 追加」：压缩会把历史整段换掉、工具结果会补写进旧位置，
 * 按位置硬比会把「改了 2 条」说成「后面 40 条全改了」。
 * 超过 `LCS_CELL_LIMIT` 格（两边都上千条）就放弃：宁可退回位置对齐，也不在命令行里卡 10 秒。
 */
function lcsPairs(oldKeys: readonly string[], newKeys: readonly string[]): [number, number][] | undefined {
    const n = oldKeys.length;
    const m = newKeys.length;
    if ((n + 1) * (m + 1) > LCS_CELL_LIMIT) return undefined;
    const width = m + 1;
    const table = new Int32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i -= 1) {
        for (let j = m - 1; j >= 0; j -= 1) {
            table[i * width + j] =
                oldKeys[i] === newKeys[j]
                    ? table[(i + 1) * width + j + 1]! + 1
                    : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
        }
    }
    const pairs: [number, number][] = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
        if (oldKeys[i] === newKeys[j]) {
            pairs.push([i, j]);
            i += 1;
            j += 1;
        } else if (table[(i + 1) * width + j]! >= table[i * width + j + 1]!) i += 1;
        else j += 1;
    }
    return pairs;
}

/** 比两次请求的消息：新增 / 删除 / 改写（含位置与片段） */
function diffMessages(
    before: readonly InspectMessage[],
    after: readonly InspectMessage[],
): { items: DeltaItem[]; rewritten: boolean; alignment: 'hash' | 'position' } {
    const items: DeltaItem[] = [];
    const hashesKnown = before.every((m) => m.hash !== undefined) && after.every((m) => m.hash !== undefined);
    const oldKeys = before.map(keyOfMessage);
    const newKeys = after.map(keyOfMessage);
    const pairs = hashesKnown ? lcsPairs(oldKeys, newKeys) : undefined;
    const matched = pairs === undefined ? 0 : pairs.length;
    // 「重写」的判据要拿**较小的一侧**做分母：正常的一步会把消息从 1 条涨到 3 条，
    // 用较大的一侧当分母会把这种“追加”误判成“重写”（真机踩到：`#2` 只多了两条，
    // 却报「历史整体重写（压缩后）」——那是最好的反例）。
    // 真正被压缩重写时，旧消息**一条都对不上**，跟较小的一侧怎么比都很低。
    const smaller = Math.min(before.length, after.length);
    const rewritten = pairs !== undefined && smaller > 0 && matched * 2 < smaller;
    const alignment: 'hash' | 'position' = pairs === undefined ? 'position' : 'hash';

    const pushModified = (oldIndex: number | undefined, newIndex: number | undefined): void => {
        const prev = oldIndex === undefined ? undefined : before[oldIndex];
        const next = newIndex === undefined ? undefined : after[newIndex];
        const message = next ?? prev;
        if (message === undefined) return;
        const delta = (next?.bytes ?? 0) - (prev?.bytes ?? 0);
        items.push({
            change: 'modified',
            role: message.role,
            index: (newIndex ?? oldIndex ?? 0) + 1,
            ...(oldIndex === undefined ? {} : { prevIndex: oldIndex + 1 }),
            bytes: message.bytes,
            deltaBytes: delta,
            ...(next?.preview === undefined ? {} : { preview: next.preview }),
            ...(prev?.preview === undefined ? {} : { before: prev.preview }),
        });
    };
    const pushAdded = (newIndex: number): void => {
        const message = after[newIndex];
        if (message === undefined) return;
        items.push({
            change: 'added',
            role: message.role,
            index: newIndex + 1,
            bytes: message.bytes,
            deltaBytes: message.bytes,
            ...(message.preview === undefined ? {} : { preview: message.preview }),
        });
    };
    const pushRemoved = (oldIndex: number): void => {
        const message = before[oldIndex];
        if (message === undefined) return;
        items.push({
            change: 'removed',
            role: message.role,
            index: oldIndex + 1,
            prevIndex: oldIndex + 1,
            bytes: message.bytes,
            deltaBytes: -message.bytes,
            ...(message.preview === undefined ? {} : { preview: message.preview }),
        });
    };

    if (rewritten) {
        // 整体重写：只给计数，不列逐条（列出来全是假的「改写」）
        return { items, rewritten: true, alignment };
    }

    if (pairs === undefined) {
        // 位置对齐（没有指纹）：位置对上但身份不同 = 改写；多出来 / 少掉的就是增删
        const shared = Math.min(before.length, after.length);
        for (let index = 0; index < shared; index += 1) {
            if (oldKeys[index] !== newKeys[index]) pushModified(index, index);
        }
        for (let index = shared; index < after.length; index += 1) pushAdded(index);
        for (let index = shared; index < before.length; index += 1) pushRemoved(index);
        return { items, rewritten: false, alignment };
    }

    let oldCursor = 0;
    let newCursor = 0;
    for (const [oldIndex, newIndex] of [...pairs, [before.length, after.length] as [number, number]]) {
        const oldGap = oldIndex - oldCursor;
        const newGap = newIndex - newCursor;
        // 缺口里前半段两两配对当「改写」，多出来的部分是增 / 删
        const paired = Math.min(oldGap, newGap);
        for (let k = 0; k < paired; k += 1) pushModified(oldCursor + k, newCursor + k);
        for (let k = paired; k < oldGap; k += 1) pushRemoved(oldCursor + k);
        for (let k = paired; k < newGap; k += 1) pushAdded(newCursor + k);
        oldCursor = oldIndex + 1;
        newCursor = newIndex + 1;
    }
    return { items, rewritten: false, alignment };
}

/** 按 label + hash 比两个子项列表（system 小节 / 工具） */
function diffParts(
    before: readonly { label: string; bytes: number; hash?: string }[],
    after: readonly { label: string; bytes: number; hash?: string }[],
): { verdict: SegmentVerdict; items: DeltaPart[] } {
    const oldByLabel = new Map(before.map((part) => [part.label, part]));
    const newByLabel = new Map(after.map((part) => [part.label, part]));
    const items: DeltaPart[] = [];
    for (const [label, part] of newByLabel) {
        const old = oldByLabel.get(label);
        if (old === undefined) items.push({ label, change: 'added', deltaBytes: part.bytes });
        else if (old.hash !== undefined && part.hash !== undefined && old.hash !== part.hash) {
            items.push({ label, change: 'modified', deltaBytes: part.bytes - old.bytes });
        } else if (old.hash === undefined || part.hash === undefined) {
            // 没指纹：只能比字节；字节也不同就肯定是改了，字节相同则判不出
            if (old.bytes !== part.bytes) items.push({ label, change: 'modified', deltaBytes: part.bytes - old.bytes });
        }
    }
    for (const [label, part] of oldByLabel) {
        if (!newByLabel.has(label)) items.push({ label, change: 'removed', deltaBytes: -part.bytes });
    }
    if (items.length > 0) return { verdict: 'changed', items };
    const complete = before.every((part) => part.hash !== undefined) && after.every((part) => part.hash !== undefined);
    return { verdict: complete ? 'same' : 'unknown', items };
}

/** 字节数说人话（不带符号：`44.1KB`） */
function bytesText(bytes: number): string {
    if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)}MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)}KB`;
    return `${String(bytes)}B`;
}

/** 字节数说人话（与界面同一个函数口径：B / KB / MB） */
function sizeText(bytes: number): string {
    const abs = Math.abs(bytes);
    const sign = bytes > 0 ? '+' : bytes < 0 ? '−' : '±';
    if (abs >= 1_048_576) return `${sign}${(abs / 1_048_576).toFixed(1)}MB`;
    if (abs >= 1024) return `${sign}${(abs / 1024).toFixed(1)}KB`;
    return `${sign}${String(abs)}B`;
}

/** 一句话说清「比上一步变了什么」（命令与界面共用这句话，别各写一份） */
function summarize(delta: Omit<RequestDelta, 'summary'>): string {
    const parts: string[] = [];
    const added = delta.items.filter((item) => item.change === 'added');
    const removed = delta.items.filter((item) => item.change === 'removed');
    if (delta.countDelta !== 0) {
        const roles = new Map<string, number>();
        for (const item of delta.countDelta > 0 ? added : removed)
            roles.set(item.role, (roles.get(item.role) ?? 0) + 1);
        const detail = [...roles].map(([role, count]) => `${role} ${String(count)}`).join(' · ');
        parts.push(
            `${delta.countDelta > 0 ? '+' : '−'}${String(Math.abs(delta.countDelta))} 条${detail === '' ? '' : `（${detail}）`}`,
        );
    } else if (added.length === 0 && removed.length === 0 && delta.items.length === 0) {
        parts.push('消息未变');
    }
    if (delta.rewritten) parts.push('历史整体重写（压缩后）');
    if (delta.bytesDelta !== 0) parts.push(sizeText(delta.bytesDelta));
    parts.push(
        delta.system === 'same' ? 'system 未变' : delta.system === 'changed' ? 'system 变了' : 'system 未知（无指纹）',
    );
    parts.push(delta.tools === 'same' ? '工具 未变' : delta.tools === 'changed' ? '工具 变了' : '工具 未知（无指纹）');
    return parts.join(' · ');
}

/** 逐步增量：`deltas[i]` 相对 `deltas[i-1]`（第一次没有可比的） */
export function deltasOf(requests: readonly InspectRequest[]): RequestDelta[] {
    return requests.map((request, index) => {
        const previous = index === 0 ? undefined : requests[index - 1];
        if (previous === undefined) {
            // 初始请求：基线 = 空请求 ⇒ 带上的东西全是「新增」（system 节 / 工具 / 首条输入）
            const items: DeltaItem[] = request.messages.map((message, i) => ({
                change: 'added' as const,
                role: message.role,
                index: i + 1,
                bytes: message.bytes,
                deltaBytes: message.bytes,
                ...(message.preview === undefined ? {} : { preview: message.preview }),
            }));
            const systemItems: DeltaPart[] = (request.systemChunks ?? []).map((chunk) => ({
                label: chunk.label,
                change: 'added' as const,
                deltaBytes: chunk.bytes,
            }));
            const toolItems: DeltaPart[] = (request.tools ?? []).map((tool) => ({
                label: tool.name,
                change: 'added' as const,
                deltaBytes: tool.bytes,
            }));
            const systemText =
                request.bytes.system === 0
                    ? '没有 system'
                    : `system ${bytesText(request.bytes.system)}` +
                      (systemItems.length === 0 ? '' : `（${String(systemItems.length)} 节）`);
            const toolsText =
                (request.tools ?? []).length === 0
                    ? '没有工具'
                    : `工具 ${bytesText(request.bytes.tools)}（${String((request.tools ?? []).length)} 个）`;
            return {
                index: index + 1,
                initial: true,
                countDelta: request.messages.length,
                bytesDelta: request.bytes.messages,
                rewritten: false,
                alignment: 'hash',
                items,
                ...(systemItems.length === 0 ? {} : { systemItems }),
                system: systemItems.length === 0 ? 'unknown' : 'changed',
                ...(toolItems.length === 0 ? {} : { toolItems }),
                tools: toolItems.length === 0 ? 'unknown' : 'changed',
                summary: `初始请求：${systemText} · ${toolsText} · ${String(request.messages.length)} 条输入消息 / ${bytesText(request.bytes.messages)}`,
            };
        }
        const messages = diffMessages(previous.messages, request.messages);
        // system：有分节指纹就**定位到节**（最有用的粒度），只有整体指纹就只说变没变，都没有⇒unknown
        const chunksKnown = (previous.systemChunks?.length ?? 0) > 0 && (request.systemChunks?.length ?? 0) > 0;
        let system: { verdict: SegmentVerdict; items?: DeltaPart[] };
        if (chunksKnown) {
            system = diffParts(previous.systemChunks ?? [], request.systemChunks ?? []);
        } else if (previous.systemHash !== undefined && request.systemHash !== undefined) {
            system = { verdict: previous.systemHash === request.systemHash ? 'same' : 'changed' };
        } else {
            system = { verdict: 'unknown' };
        }
        const toolsKnown = (previous.tools ?? []).length > 0 || (request.tools ?? []).length > 0;
        let tools: { verdict: SegmentVerdict; items?: DeltaPart[] };
        if (previous.toolsHash !== undefined && request.toolsHash !== undefined) {
            tools = { verdict: previous.toolsHash === request.toolsHash ? 'same' : 'changed' };
        } else if (toolsKnown) {
            const parts = diffParts(
                (previous.tools ?? []).map((tool) => ({ label: tool.name, bytes: tool.bytes })),
                (request.tools ?? []).map((tool) => ({ label: tool.name, bytes: tool.bytes })),
            );
            // 名字集 / 字节都一致时也**不能**说「未变」：工具定义的内容不在名单里
            tools = parts.verdict === 'changed' ? parts : { verdict: 'unknown' };
        } else {
            tools = { verdict: 'unknown' };
        }
        const partial = {
            index: index + 1,
            comparedTo: index,
            countDelta: request.messages.length - previous.messages.length,
            bytesDelta: request.bytes.messages - previous.bytes.messages,
            rewritten: messages.rewritten,
            alignment: messages.alignment,
            items: messages.items,
            system: system.verdict,
            ...(system.items === undefined ? {} : { systemItems: system.items }),
            tools: tools.verdict,
            ...(tools.items === undefined ? {} : { toolItems: tools.items }),
        };
        return { ...partial, summary: summarize(partial) };
    });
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
/** 正文仓里一步的正文（span 只剩骨架后，逐条原文只在这里） */
interface StoredStep {
    readonly system?: string;
    readonly systemChunks?: readonly { readonly label: string; readonly bytes: number; readonly hash: string }[];
    readonly tools?: readonly { readonly name: string; readonly bytes: number }[];
    readonly messages: readonly InspectMessage[];
}

/** 12 位短指纹（与 `system_hash` 同口径）：判「这条前后两次请求变没变」 */
function shortHashOf(text: string): string {
    return createHash('sha256').update(text).digest('hex').slice(0, 12);
}

/**
 * 正文仓里存的一条消息 → 界面视图。
 *
 * 存的是**原始请求体**里的那一条（`segmentsOfBody` 按消息切段），所以形状可能是
 * OpenAI 的 `{ role, content, tool_calls }`，也可能是 semconv 的 `{ role, parts }` —— 两种都认。
 * 认不出来也别丢：整段当正文放进去，比“有 272 字节但点开一片空白”好。
 */
function messageOfStoredBody(text: string): InspectMessage {
    const bytes = Buffer.byteLength(text, 'utf8');
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        return { role: 'raw', bytes, content: text, hash: shortHashOf(text) };
    }
    if (typeof parsed !== 'object' || parsed === null) {
        return { role: 'raw', bytes, content: text, hash: shortHashOf(text) };
    }
    const obj = parsed as Record<string, unknown>;
    const role = typeof obj['role'] === 'string' ? obj['role'] : 'unknown';
    const texts: string[] = [];
    const toolCalls: { name: string; id?: string; arguments?: string }[] = [];
    const reasons: string[] = [];
    const content = obj['content'];
    if (typeof content === 'string') texts.push(content);
    else if (Array.isArray(content)) {
        for (const part of content) {
            const p = part as { type?: unknown; text?: unknown };
            if (typeof p.text === 'string') texts.push(p.text);
        }
    }
    // semconv 形状（`parts`）：text / tool_call / reasoning 三样都要留，只取 text 会把调工具那一步变空白
    const parts = Array.isArray(obj['parts']) ? obj['parts'] : [];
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
    // OpenAI 形状：`tool_calls[].function.{name, arguments}`
    const rawCalls = obj['tool_calls'];
    if (Array.isArray(rawCalls)) {
        for (const call of rawCalls) {
            const c = call as { id?: unknown; function?: { name?: unknown; arguments?: unknown } };
            const name = c.function?.name;
            if (typeof name !== 'string') continue;
            toolCalls.push({
                name,
                ...(typeof c.id === 'string' ? { id: c.id } : {}),
                ...(typeof c.function?.arguments === 'string' ? { arguments: c.function.arguments } : {}),
            });
        }
    }
    const reasoning =
        typeof obj['reasoning_content'] === 'string'
            ? obj['reasoning_content']
            : typeof obj['reasoning'] === 'string'
              ? obj['reasoning']
              : reasons.join('\n');
    const joined = texts.join('\n');
    return {
        role,
        bytes,
        ...(joined === '' ? {} : { content: joined }),
        ...(toolCalls.length === 0 ? {} : { toolCalls }),
        ...(reasoning === '' ? {} : { reasoning }),
        hash: shortHashOf(text),
    };
}

/**
 * 正文仓里的 `message:system` 段（OpenAI 形状把 system 放在 `messages[0]`）→ system 正文。
 *
 * 不这么分的话，45 KB 的 system 会当成一条普通消息排在 `messages[0]`，「差异」页会把
 * 整段 system 当消息 diff（真机实测：10 步里每次多一条 46045B 的“消息”）。
 */
function systemOfStoredSegment(text: string): string {
    try {
        const parsed = JSON.parse(text) as { content?: unknown };
        if (typeof parsed.content === 'string') return parsed.content;
    } catch {
        // 不是 JSON：当纯文本
    }
    return text;
}

/**
 * 正文仓里这一轮的每一步（按 seq 归位）。
 *
 * 为什么要读它（u99）：本地 span 从 u77 起只留骨架（`trace.ts` 文件出口 `{ strip: true }`），
 * 而「差异 / 原始 / 全量」要看的是**逐条原文** —— 那份只在正文仓
 * （`~/.diy2/content/requests/`，按 sha 去重）里；捕获本来就是恒开的，断的只是没人来读。
 */
/** 正文仓里一条工具定义 → `{ name, bytes }`（与 messages 同口径：整条定义的 UTF-8 真字节） */
function toolViewsOfStoredText(text: string): { name: string; bytes: number }[] {
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        return [];
    }
    if (!Array.isArray(parsed)) return [];
    const out: { name: string; bytes: number }[] = [];
    for (const item of parsed) {
        if (item === null || typeof item !== 'object') continue;
        const record = item as { name?: unknown; function?: { name?: unknown } };
        const name =
            typeof record.function?.name === 'string'
                ? record.function.name
                : typeof record.name === 'string'
                  ? record.name
                  : undefined;
        if (name === undefined) continue;
        out.push({ name, bytes: Buffer.byteLength(JSON.stringify(item), 'utf8') });
    }
    return out;
}

async function contentStoreStepsOf(
    home: string,
    turnId: string,
    onlySeq?: number,
): Promise<Map<number, StoredStep>> {
    const bySeq = new Map<number, StoredStep>();
    for (const entry of await listSteps(home, turnId)) {
        // `onlySeq`：界面点开某一步只要那一步的正文 —— 一轮几十步时整轮到齐是 7 MB / 8 s
        // （2026-12-23 实测），只读被点开那一步的 blob。
        if (onlySeq !== undefined && entry.seq !== onlySeq) continue;
        const manifest = await readManifest(home, dayOfEntry(entry), entry);
        if (manifest === null) continue;
        const messages: InspectMessage[] = [];
        let system: string | undefined;
        let systemChunks: StoredStep['systemChunks'];
        let tools: StoredStep['tools'];
        for (const segment of manifest.segments) {
            // system 的分节指纹（写侧落盘时已切好；旧 manifest 没有就不给）
            if (
                systemChunks === undefined &&
                (segment.role === 'system' || (segment.role === 'message' && segment.label === 'system')) &&
                segment.chunks !== undefined
            ) {
                systemChunks = segment.chunks.map((chunk) => ({ label: chunk.label, bytes: chunk.bytes, hash: chunk.sha }));
            }
            if (segment.role !== 'system' && segment.role !== 'message' && segment.role !== 'tools') continue;
            const text = await readBlob(home, segment.sha);
            if (text === null) continue;
            if (segment.role === 'system') system = systemTextOf(text) ?? text;
            else if (segment.role === 'tools') {
                const list = toolViewsOfStoredText(text);
                if (list.length > 0) tools = list;
            } else if (segment.label === 'system') system = systemOfStoredSegment(text);
            else messages.push(messageOfStoredBody(text));
        }
        bySeq.set(entry.seq, {
            ...(system === undefined ? {} : { system }),
            ...(systemChunks === undefined ? {} : { systemChunks }),
            ...(tools === undefined ? {} : { tools }),
            messages,
        });
    }
    return bySeq;
}

/** 用正文仓那一步补上缺的正文；span / 会话日志已有的不动（它们更“当时”） */
function withStoredStep(request: InspectRequest, stored: StoredStep | undefined): InspectRequest {
    if (stored === undefined) return request;
    const hasContent = request.messages.some((message) => message.content !== undefined);
    // trace 上的 tools 只有名单（span 只有 `diy2.request.tool_names`，每个 bytes = 0）；
    // 真正的逐个字节在正文仓的 tools 段里 —— 不补的话「体量」页签每个工具都是 0KB。
    const needsTools = stored.tools !== undefined && (request.tools === undefined || request.tools.every((t) => t.bytes === 0));
    return {
        ...request,
        ...(request.system === undefined && stored.system !== undefined ? { system: stored.system } : {}),
        ...(request.systemChunks === undefined && stored.systemChunks !== undefined
            ? { systemChunks: stored.systemChunks }
            : {}),
        ...(needsTools ? { tools: stored.tools } : {}),
        messages: hasContent || stored.messages.length === 0 ? request.messages : stored.messages,
    };
}

export async function inspectTurn(opts: {
    home: string;
    turnId: string;
    botId?: string;
    /** 只补这一步的正文（界面点开某一步：其余步只给骨架，避免整轮几十步回 7 MB） */
    seq?: number;
}): Promise<InspectReport> {
    const { home, turnId } = opts;
    const sessionsDir = join(home, 'sessions');
    const traceDir = join(home, 'log', 'trace');

    const { records: journalRequests, file: journalFile } = journalRequestsOf(sessionsDir, turnId, opts.botId);
    const spans = readSpans(traceDir, turnId);
    const turnFound = turnSpanFound(spans, turnId);
    const traceRequests = requestsFromTrace(spans, turnId);

    if (journalRequests.length === 0 && traceRequests.length === 0 && !turnFound) {
        return {
            turnId,
            requests: [],
            deltas: [],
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
        const mergedRaw = traceRequests.map((request, index) => mergeWithJournal(request, journalRequests[index]));
        // 正文仓优先（u99）：span 只剩骨架、会话日志也可能没有全文，逐条原文只在正文仓里。
        // 只在“确实缺正文”时才去读（否则每次点开都白读几十个 blob）。
        const needsContent = mergedRaw.some(
            (request) => !request.messages.some((message) => message.content !== undefined),
        );
        const stored = needsContent ? await contentStoreStepsOf(home, turnId, opts.seq) : undefined;
        // 按 seq 对位（正文仓 seq 1 起 = 第几次请求；trace 的 requests 也是按发生顺序）
        const merged = mergedRaw.map((request, index) => withStoredStep(request, stored?.get(index + 1)));
        const hasContent = merged.some((request) => request.messages.some((m) => m.content !== undefined));
        // 正文是不是**从正文仓补来的**（决定 contentSource）：span 自带正文时它是 'trace'
        const fromStore = merged.some((request, index) => {
            const before = mergedRaw[index];
            return before !== undefined && (request.messages !== before.messages || request.system !== before.system);
        });
        return {
            turnId,
            requests: merged,
            deltas: deltasOf(merged),
            ...(tree === undefined ? {} : { tree }),
            ...(treeNote === undefined ? {} : { treeNote }),
            // 全文优先级：会话日志（与实际发出同源）> 正文仓（逐条原文）> span（截断版）
            contentSource: journalRequests.some((record) => typeof record.fullText?.system === 'string')
                ? 'journal'
                : fromStore
                  ? 'content'
                  : 'trace',
            ...(hasContent
                ? {}
                : {
                      note:
                          '这一轮没有正文可看：正文仓（`~/.diy2/content/`）里没有这一轮、会话日志也没存 —— ' +
                          '可能早于正文仓（##75，2026-12-12）上线，或已按保留期清掉；span 上从 u77 起只留骨架。',
                  }),
        };
    }

    const fromJournal = journalRequests.map((record) => toInspectRequest(record));
    return {
        turnId,
        requests: fromJournal,
        deltas: deltasOf(fromJournal),
        ...(tree === undefined ? {} : { tree }),
        ...(treeNote === undefined ? {} : { treeNote }),
        contentSource: 'journal-only',
        note:
            '只有会话日志里的摘要（逐条 80 字 preview）：全文在 span 上，而 span 文件已被轮转清掉' +
            '（`FileSpanExporter` 缺省留 5 个文件 / 14 天）',
    };
}

/**
 * 上下文分段（`contextTreeOf`）—— **暂时算不出来**（2026-12-12，u258）。
 *
 * 它要「这一轮当时的 transcript」+「本轮的轮次号」，两者原本都取自会话日志
 * （checkpoint 的 entries / `request` 记录的 turn）。日志文件退役后只剩两条路：
 * `bot_messages`（有 turn，但不知道「那一轮当时」哪些条目还没被压缩）与 otel span。
 * **宁缺不瞎填**：一律返回说明，等上下文树整体搬到 OTel 再恢复。
 */
function treeOf(_input: { journalFile?: string | undefined; maxTurn: number; system: string | undefined }): {
    tree?: ContextTree;
    note?: string;
} {
    return {
        note:
            '算不出上下文分段：它依赖「这一轮当时的 transcript + 轮次号」，这两样原本取自会话日志；' +
            '日志文件已退役（2026-12-12），上下文树待搬到 OTel 后恢复。',
    };
}
