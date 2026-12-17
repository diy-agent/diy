// next-request.ts —— 「下一次请求」预估 + 相对上一次实际请求的差异（预览 tab 与 bot 校验 API 共用）。
//
// 数据来源分工：
//   · 预估侧：`BotRuntime.nextRequestEstimate()` 现算（system = instructionsOf 同口径、
//     messages = TurnEngine.previewNextMessages、delta = ContextSession.preview 不 commit）。
//   · 基线侧：内容仓（`<home>/content/requests`）里**最新一轮的最后一步**（上一次真正发出去的请求）。
//   · 差异：本文件算好一份（消息级 LCS 对齐 + system 分节 + 工具描述），界面与 bot 读同一份。
//
// 字节口径：system 是原文 UTF-8 字节；消息 / 工具都是**归一正文**的 canonical JSON 字节
// （预估的 ModelMessage 与基线的 OpenAI wire JSON 分别归一后同一把尺子），所以
// `bytesDelta` 不会被 wire 编码细节（tool_calls / reasoning 字段摆放）带偏。
// 这不是上游实际计费字节 —— 要「真发出去多大」看执行视图（span / 内容仓）。

import { createHash } from 'node:crypto';

import type { ModelMessage } from 'ai';

import type {
    NextRequestContent,
    NextRequestDelta,
    NextRequestDeltaItem,
    NextRequestDeltaPart,
    NextRequestMessage,
    NextRequestPreview,
    NextRequestTool,
} from '@diy-agent/protocol';
import type { NextRequestEstimate } from '@diy-agent/entity-runtime';

import { listSteps } from './content-store';
import { splitSystem } from './system-chunks';
import { resolveTurn, stepOf } from './traces-read';

function bytesOf(text: string): number {
    return Buffer.byteLength(text, 'utf8');
}

function shortHash(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12);
}

/** 把 JSON 值的键排序（tool arguments 的语义比较：顺序无关） */
function sorted(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(sorted);
    if (value !== null && typeof value === 'object') {
        const obj = value as Record<string, unknown>;
        return Object.fromEntries(
            Object.keys(obj)
                .sort()
                .map((key) => [key, sorted(obj[key])]),
        );
    }
    return value;
}

/** arguments 文本的规范化：能解析成 JSON 就按键排序重序列化，否则原样（不抛） */
function canonicalArgs(args: string | undefined): string {
    if (args === undefined) return '';
    try {
        return JSON.stringify(sorted(JSON.parse(args)));
    } catch {
        return args;
    }
}

function canonicalToolCalls(calls: readonly { name: string; arguments?: string }[] | undefined): unknown {
    return (calls ?? []).map((call) => ({ name: call.name, args: canonicalArgs(call.arguments) }));
}

/** 归一后的「消息身份」：判两条消息是不是同一件事（与 wire 排版无关） */
function messageKey(message: NextRequestMessage): string {
    return JSON.stringify([
        message.role,
        message.content ?? '',
        canonicalToolCalls(message.toolCalls),
        message.reasoning ?? '',
    ]);
}

function previewOf(message: {
    content?: string;
    toolCalls?: readonly { name: string; arguments?: string }[];
    reasoning?: string;
}): string | undefined {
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

function normalizeMessage(fields: {
    role: string;
    content?: string;
    toolCalls?: readonly { name: string; id?: string; arguments?: string }[];
    reasoning?: string;
}): NextRequestMessage {
    const content = fields.content === undefined || fields.content === '' ? undefined : fields.content;
    const toolCalls = fields.toolCalls === undefined || fields.toolCalls.length === 0 ? undefined : fields.toolCalls;
    const reasoning = fields.reasoning === undefined || fields.reasoning === '' ? undefined : fields.reasoning;
    const message: NextRequestMessage = {
        role: fields.role,
        bytes: 0,
        ...(content === undefined ? {} : { content }),
        ...(toolCalls === undefined ? {} : { toolCalls }),
        ...(reasoning === undefined ? {} : { reasoning }),
    };
    const preview = previewOf(message);
    const canonical = JSON.stringify([
        message.role,
        content ?? '',
        canonicalToolCalls(toolCalls),
        reasoning ?? '',
    ]);
    return {
        ...message,
        bytes: bytesOf(canonical),
        ...(preview === undefined ? {} : { preview }),
    };
}

/** 基线（内容仓重组出的 body，OpenAI wire 形状）里的一条消息 → 归一消息 */
function messageFromWire(raw: unknown): NextRequestMessage {
    if (raw === null || typeof raw !== 'object') return normalizeMessage({ role: 'unknown', content: String(raw) });
    const obj = raw as Record<string, unknown>;
    const role = typeof obj['role'] === 'string' ? obj['role'] : 'unknown';
    const texts: string[] = [];
    const content = obj['content'];
    if (typeof content === 'string') texts.push(content);
    else if (Array.isArray(content)) {
        for (const part of content) {
            const p = part as { type?: unknown; text?: unknown };
            if (typeof p.text === 'string') texts.push(p.text);
        }
    }
    // semconv 形状（历史 raw 可能带 parts）
    const parts = Array.isArray(obj['parts']) ? obj['parts'] : [];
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
    return normalizeMessage({
        role,
        ...(texts.length === 0 ? {} : { content: texts.join('\n') }),
        ...(toolCalls.length === 0 ? {} : { toolCalls }),
        ...(reasoning === '' ? {} : { reasoning }),
    });
}

/** tool-result 的 output → 展示/比对用正文（与 OpenAI tool 消息 content 同义） */
function outputTextOf(output: unknown): string {
    if (output === undefined || output === null) return '';
    if (typeof output === 'string') return output;
    if (typeof output !== 'object') return String(output);
    const out = output as { type?: unknown; value?: unknown };
    if (out.type === 'text' || out.type === 'error-text') return typeof out.value === 'string' ? out.value : '';
    if (out.type === 'json') return out.value === undefined ? '' : (JSON.stringify(out.value) ?? '');
    if (out.type === 'content' && Array.isArray(out.value)) {
        return out.value
            .map((part) => {
                const p = part as { text?: unknown };
                return typeof p.text === 'string' ? p.text : (JSON.stringify(part) ?? '');
            })
            .join('');
    }
    return JSON.stringify(output) ?? '';
}

/** 预估侧的 ModelMessage → 归一消息（与基线 `messageFromWire` 产出同形） */
export function messageFromModel(message: ModelMessage): NextRequestMessage {
    const role = message.role;
    const texts: string[] = [];
    const toolCalls: { name: string; id?: string; arguments?: string }[] = [];
    const reasons: string[] = [];
    const content = message.content;
    if (typeof content === 'string') texts.push(content);
    else if (Array.isArray(content)) {
        for (const part of content as unknown[]) {
            const p = part as {
                type?: unknown;
                text?: unknown;
                toolName?: unknown;
                toolCallId?: unknown;
                input?: unknown;
                output?: unknown;
            };
            if (p.type === 'text' && typeof p.text === 'string') texts.push(p.text);
            else if (p.type === 'reasoning' && typeof p.text === 'string') reasons.push(p.text);
            else if (p.type === 'tool-call' && typeof p.toolName === 'string') {
                toolCalls.push({
                    name: p.toolName,
                    ...(typeof p.toolCallId === 'string' ? { id: p.toolCallId } : {}),
                    arguments: JSON.stringify(p.input ?? {}),
                });
            } else if (p.type === 'tool-result') texts.push(outputTextOf(p.output));
            else if (p.type === 'image') texts.push('[image]');
        }
    }
    return normalizeMessage({
        role,
        ...(texts.length === 0 ? {} : { content: texts.join('\n') }),
        ...(toolCalls.length === 0 ? {} : { toolCalls }),
        ...(reasons.length === 0 ? {} : { reasoning: reasons.join('\n') }),
    });
}

/** 工具描述归一：字节 = {name, description} canonical JSON 的 UTF-8 长 */
export function normalizeTool(name: string, description: string | undefined): NextRequestTool {
    const desc = description ?? '';
    return {
        name,
        bytes: bytesOf(JSON.stringify({ name, description: desc })),
        ...(desc === '' ? {} : { description: desc }),
    };
}

function systemChunksOf(system: string): { label: string; bytes: number; hash: string }[] {
    return splitSystem(system).map((part) => ({
        label: part.label,
        bytes: bytesOf(part.text),
        hash: shortHash(part.text),
    }));
}

/** 用统一口径组一份 `NextRequestContent` */
export function buildContent(input: {
    at: string;
    system: string;
    tools: readonly NextRequestTool[];
    messages: readonly NextRequestMessage[];
    modelKey?: string;
}): NextRequestContent {
    const systemChunks = systemChunksOf(input.system);
    const messagesBytes = input.messages.reduce((sum, message) => sum + message.bytes, 0);
    const toolsBytes = input.tools.reduce((sum, tool) => sum + tool.bytes, 0);
    const systemBytes = bytesOf(input.system);
    return {
        at: input.at,
        bytes: {
            system: systemBytes,
            tools: toolsBytes,
            messages: messagesBytes,
            total: systemBytes + toolsBytes + messagesBytes,
        },
        ...(input.system === '' ? {} : { system: input.system }),
        systemChunks,
        tools: [...input.tools],
        messages: [...input.messages],
        ...(input.modelKey === undefined || input.modelKey === '' ? {} : { modelKey: input.modelKey }),
    };
}

/** 预估素材 → `NextRequestContent` */
export function contentFromEstimate(estimate: NextRequestEstimate): NextRequestContent {
    return buildContent({
        at: estimate.at,
        system: estimate.system,
        tools: estimate.tools.map((tool) => normalizeTool(tool.name, tool.description)),
        messages: estimate.messages.map(messageFromModel),
        modelKey: estimate.modelKey,
    });
}

/** 内容仓重组 body（`{model, system, messages, tools}`）→ `NextRequestContent` */
export function contentFromWireBody(
    parsed: unknown,
    meta: { at: string; modelKey?: string },
): NextRequestContent {
    const obj = parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    const system = typeof obj['system'] === 'string' ? obj['system'] : '';
    const rawMessages = Array.isArray(obj['messages']) ? obj['messages'] : [];
    const messages = rawMessages.map(messageFromWire);
    const tools: NextRequestTool[] = [];
    if (Array.isArray(obj['tools'])) {
        for (const raw of obj['tools']) {
            const t = raw as { name?: unknown; description?: unknown; function?: { name?: unknown; description?: unknown } };
            const name = typeof t.function?.name === 'string' ? t.function.name : typeof t.name === 'string' ? t.name : '';
            if (name === '') continue;
            const description =
                typeof t.function?.description === 'string'
                    ? t.function.description
                    : typeof t.description === 'string'
                      ? t.description
                      : undefined;
            tools.push(normalizeTool(name, description));
        }
    }
    const modelKey = meta.modelKey ?? (typeof obj['model'] === 'string' ? obj['model'] : undefined);
    return buildContent({ at: meta.at, system, tools, messages, ...(modelKey === undefined ? {} : { modelKey }) });
}

const LCS_CELL_LIMIT = 4_000_000;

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

function diffParts(
    before: readonly { label: string; bytes: number; hash: string }[],
    after: readonly { label: string; bytes: number; hash: string }[],
): { verdict: 'same' | 'changed'; items: NextRequestDeltaPart[] } {
    const oldByLabel = new Map(before.map((part) => [part.label, part]));
    const newByLabel = new Map(after.map((part) => [part.label, part]));
    const items: NextRequestDeltaPart[] = [];
    for (const [label, part] of newByLabel) {
        const old = oldByLabel.get(label);
        if (old === undefined) items.push({ label, change: 'added', deltaBytes: part.bytes });
        else if (old.hash !== part.hash) items.push({ label, change: 'modified', deltaBytes: part.bytes - old.bytes });
    }
    for (const [label, part] of oldByLabel) {
        if (!newByLabel.has(label)) items.push({ label, change: 'removed', deltaBytes: -part.bytes });
    }
    return { verdict: items.length > 0 ? 'changed' : 'same', items };
}

function diffTools(
    before: readonly NextRequestTool[],
    after: readonly NextRequestTool[],
): { verdict: 'same' | 'changed'; items: NextRequestDeltaPart[] } {
    const oldByName = new Map(before.map((tool) => [tool.name, tool]));
    const newByName = new Map(after.map((tool) => [tool.name, tool]));
    const items: NextRequestDeltaPart[] = [];
    for (const [name, tool] of newByName) {
        const old = oldByName.get(name);
        if (old === undefined) items.push({ label: name, change: 'added', deltaBytes: tool.bytes });
        else if ((old.description ?? '') !== (tool.description ?? '')) {
            items.push({ label: name, change: 'modified', deltaBytes: tool.bytes - old.bytes });
        }
    }
    for (const [name, tool] of oldByName) {
        if (!newByName.has(name)) items.push({ label: name, change: 'removed', deltaBytes: -tool.bytes });
    }
    return { verdict: items.length > 0 ? 'changed' : 'same', items };
}

function sizeText(bytes: number): string {
    const abs = Math.abs(bytes);
    const sign = bytes > 0 ? '+' : bytes < 0 ? '−' : '±';
    if (abs >= 1_048_576) return `${sign}${(abs / 1_048_576).toFixed(1)}MB`;
    if (abs >= 1024) return `${sign}${(abs / 1024).toFixed(1)}KB`;
    return `${sign}${String(abs)}B`;
}

/** 预估下一次请求相对上一次实际请求的变化 */
export function diffNextContent(before: NextRequestContent, after: NextRequestContent): NextRequestDelta {
    const oldKeys = before.messages.map(messageKey);
    const newKeys = after.messages.map(messageKey);
    const pairs = lcsPairs(oldKeys, newKeys);
    const smaller = Math.min(before.messages.length, after.messages.length);
    const matched = pairs === undefined ? 0 : pairs.length;
    const rewritten = pairs !== undefined && smaller > 0 && matched * 2 < smaller;
    const alignment: 'hash' | 'position' = pairs === undefined ? 'position' : 'hash';
    const items: NextRequestDeltaItem[] = [];

    const pushModified = (oldIndex: number | undefined, newIndex: number | undefined): void => {
        const prev = oldIndex === undefined ? undefined : before.messages[oldIndex];
        const next = newIndex === undefined ? undefined : after.messages[newIndex];
        const message = next ?? prev;
        if (message === undefined) return;
        items.push({
            change: 'modified',
            role: message.role,
            index: (newIndex ?? oldIndex ?? 0) + 1,
            ...(oldIndex === undefined ? {} : { prevIndex: oldIndex + 1 }),
            bytes: message.bytes,
            deltaBytes: (next?.bytes ?? 0) - (prev?.bytes ?? 0),
            ...(next?.preview === undefined ? {} : { preview: next.preview }),
            ...(prev?.preview === undefined ? {} : { before: prev.preview }),
        });
    };
    const pushAdded = (newIndex: number): void => {
        const message = after.messages[newIndex];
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
        const message = before.messages[oldIndex];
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

    if (!rewritten) {
        if (pairs === undefined) {
            const shared = Math.min(before.messages.length, after.messages.length);
            for (let index = 0; index < shared; index += 1) {
                if (oldKeys[index] !== newKeys[index]) pushModified(index, index);
            }
            for (let index = shared; index < after.messages.length; index += 1) pushAdded(index);
            for (let index = shared; index < before.messages.length; index += 1) pushRemoved(index);
        } else {
            let oldCursor = 0;
            let newCursor = 0;
            for (const [oldIndex, newIndex] of [...pairs, [before.messages.length, after.messages.length] as [number, number]]) {
                const oldGap = oldIndex - oldCursor;
                const newGap = newIndex - newCursor;
                const paired = Math.min(oldGap, newGap);
                for (let k = 0; k < paired; k += 1) pushModified(oldCursor + k, newCursor + k);
                for (let k = paired; k < oldGap; k += 1) pushRemoved(oldCursor + k);
                for (let k = paired; k < newGap; k += 1) pushAdded(newCursor + k);
                oldCursor = oldIndex + 1;
                newCursor = newIndex + 1;
            }
        }
    }

    const system = diffParts(before.systemChunks ?? [], after.systemChunks ?? []);
    const tools = diffTools(before.tools ?? [], after.tools ?? []);
    const countDelta = after.messages.length - before.messages.length;
    const bytesDelta = after.bytes.messages - before.bytes.messages;
    const added = items.filter((item) => item.change === 'added').length;
    const removed = items.filter((item) => item.change === 'removed').length;
    const modified = items.filter((item) => item.change === 'modified').length;
    const parts: string[] = [];
    if (countDelta !== 0) {
        const roles = new Map<string, number>();
        for (const item of items.filter((i) => i.change === (countDelta > 0 ? 'added' : 'removed'))) {
            roles.set(item.role, (roles.get(item.role) ?? 0) + 1);
        }
        const detail = [...roles].map(([role, count]) => `${role} ${String(count)}`).join(' · ');
        parts.push(
            `${countDelta > 0 ? '+' : '−'}${String(Math.abs(countDelta))} 条${detail === '' ? '' : `（${detail}）`}`,
        );
    } else if (modified > 0 && added === 0 && removed === 0) {
        parts.push(`改写 ${String(modified)} 条`);
    } else if (added === 0 && removed === 0 && modified === 0) {
        parts.push('消息未变');
    }
    if (rewritten) parts.push('历史整体重写（压缩后）');
    if (bytesDelta !== 0) parts.push(sizeText(bytesDelta));
    parts.push(system.verdict === 'same' ? 'system 未变' : 'system 变了');
    parts.push(tools.verdict === 'same' ? '工具 未变' : '工具 变了');
    return {
        index: 2,
        comparedTo: 1,
        countDelta,
        bytesDelta,
        rewritten,
        alignment,
        items,
        system: system.verdict,
        ...(system.items.length === 0 ? {} : { systemItems: system.items }),
        tools: tools.verdict,
        ...(tools.items.length === 0 ? {} : { toolItems: tools.items }),
        summary: parts.join(' · '),
    };
}

/** 内容仓里这个房间最新一轮最后一步（= 上一次实际请求）；没有就给出原因 */
export async function lastRequestOf(
    home: string,
    chatId: string,
): Promise<{ turnId: string; seq: number; at: string; request: NextRequestContent } | { note: string }> {
    const resolved = resolveTurn({ home, chatId });
    if (resolved.turnId === undefined) return { note: resolved.note };
    const steps = await listSteps(home, resolved.turnId);
    const last = [...steps].sort((a, b) => a.seq - b.seq).at(-1);
    if (last === undefined) {
        return { note: `最新一轮 ${resolved.turnId} 在内容仓里没有请求记录（可能已轮换或早于正文仓上线）` };
    }
    const step = await stepOf({ home, turnId: resolved.turnId, seq: last.seq });
    if (!step.ok || typeof step.body !== 'string') {
        return { note: step.reason ?? '上一次请求读不出来' };
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(step.body);
    } catch {
        return { note: '上一次请求原件不是合法 JSON' };
    }
    const at = new Date(last.at).toISOString();
    return {
        turnId: resolved.turnId,
        seq: last.seq,
        at,
        request: contentFromWireBody(parsed, {
            at,
            ...(step.modelKey === null || step.modelKey === undefined ? {} : { modelKey: step.modelKey }),
        }),
    };
}

/** 「下一次请求」预估全量：现算的 estimate + 基线 + diff */
export async function nextRequestPreview(opts: {
    home: string;
    chatId: string;
    botId?: string;
    estimate: NextRequestEstimate;
}): Promise<NextRequestPreview> {
    const next = contentFromEstimate(opts.estimate);
    const baseline = await lastRequestOf(opts.home, opts.chatId);
    const base = {
        ok: true,
        chatId: opts.chatId,
        ...(opts.botId === undefined ? {} : { botId: opts.botId }),
        at: opts.estimate.at,
        modelKey: opts.estimate.modelKey,
        running: opts.estimate.running,
        next,
        varsDelta:
            opts.estimate.delta === null
                ? null
                : { text: opts.estimate.delta.text, paths: [...opts.estimate.delta.paths] },
    };
    if ('note' in baseline) {
        const note = opts.estimate.note ?? baseline.note;
        return { ...base, ...(note === '' ? {} : { note }) };
    }
    const delta = diffNextContent(baseline.request, next);
    return {
        ...base,
        baseline: {
            turnId: baseline.turnId,
            seq: baseline.seq,
            at: baseline.at,
            request: baseline.request,
        },
        delta,
        ...(opts.estimate.note === undefined ? {} : { note: opts.estimate.note }),
    };
}
