// request-digest.ts —— 「整请求摘要」（u9）：一次真正发出去的请求体 → 一份可持久化的规范化摘要。
//
// 为什么是一份整 body 的摘要（2026-12-21 用户裁「全量收敛」）：
//   以前缓存前缀自检分散在 tools 指纹 / helpSig / 静态头 / manifest segments 几套各查各的，
//   每加一个顶层字段（max_tokens / reasoning_effort / …）就多一处没人记得补的盲区。
//   一份摘要盖住整个 wire body（全部顶层参数 + system + tools + 每条 messages），
//   新字段自动被覆盖 —— 不需要再补任何检测。
//
// 纪律：
//   · 规范化 = 键按字典序排序的 JSON（同一份语义不受键序影响）；
//   · 每段只存**哈希**（sha256 前 12 位），不存正文、不涨体积；
//   · 比较是纯函数（prev → cur），只回答「纯追加 / 破在哪」；
//   · 判定「要不要换段、算不算 bug」不在这里（白名单 / 账本在宿主侧）。

import { sha256Hex } from './sha256';

/** 摘要条目：规范化 JSON 的 sha256 前 12 位（与 `llm-content.fingerprint` 同精度） */
export function digestHashOf(text: string): string {
    return sha256Hex(text).slice(0, 12);
}

/**
 * 规范化 JSON：对象键按字典序排序（递归），`undefined` 的对象成员略掉（与 JSON.stringify 同口径）。
 * 数组保序（messages 的顺序就是前缀顺序，不能排）。
 */
export function canonicalJson(value: unknown): string {
    if (value === undefined) return 'null';
    if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
    if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
        .filter((key) => obj[key] !== undefined)
        .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`).join(',')}}`;
}

/** 摘要形状版本：字段口径变了就加一（旧记录解析仍认 v=1） */
export const REQUEST_BODY_DIGEST_VERSION = 1;

/** 一份请求体的规范化摘要（只存哈希，不存正文） */
export interface RequestBodyDigest {
    readonly v: number;
    /** 顶层参数（system / messages / tools 之外的每个键）：键 → 值哈希（改值 / 新增 / 删键都看得见） */
    readonly params: Readonly<Record<string, string>>;
    /** 顶层 system 字段（有才记）：哈希 */
    readonly system?: string;
    /** tools 段（有才记）：哈希 */
    readonly tools?: string;
    /** 每条消息的规范化哈希（顺序敏感：前缀 = 从头开始逐条相等） */
    readonly messages: readonly string[];
}

/**
 * 一份**真正发出去的**请求体（fetch 层的 `init.body` 原文）→ 摘要。
 *
 * 不是 JSON / 不是对象 ⇒ `undefined`（调用方当「没有摘要」，不猜）。
 */
export function digestOfRequestBody(bodyText: string): RequestBodyDigest | undefined {
    let parsed: unknown;
    try {
        parsed = JSON.parse(bodyText);
    } catch {
        return undefined;
    }
    return digestOfValue(parsed);
}

/** 已解析的 body → 摘要（同上，测试与内存态用） */
export function digestOfValue(value: unknown): RequestBodyDigest | undefined {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    const obj = value as Record<string, unknown>;
    const params: Record<string, string> = {};
    for (const key of Object.keys(obj).sort()) {
        if (key === 'system' || key === 'tools' || key === 'messages') continue;
        if (obj[key] === undefined) continue;
        params[key] = digestHashOf(canonicalJson(obj[key]));
    }
    const messagesRaw = obj['messages'];
    const messages = Array.isArray(messagesRaw)
        ? messagesRaw.map((message) => digestHashOf(canonicalJson(message)))
        : messagesRaw === undefined
          ? []
          : [digestHashOf(canonicalJson(messagesRaw))];
    return {
        v: REQUEST_BODY_DIGEST_VERSION,
        params,
        ...(obj['system'] === undefined ? {} : { system: digestHashOf(canonicalJson(obj['system'])) }),
        ...(obj['tools'] === undefined ? {} : { tools: digestHashOf(canonicalJson(obj['tools'])) }),
        messages,
    };
}

/** 会话级落盘的一条：上次真正发出去的请求摘要（`context_state.requestDigest`） */
export interface PersistedRequestBodyDigest {
    /** 落盘时刻（毫秒时间戳；请求开始发出时） */
    readonly at: number;
    readonly digest: RequestBodyDigest;
    /** 这一条相对上一条的判定（首条 / 没比对过 = 缺席） */
    readonly verdict?: RequestBreakVerdict;
}

/** 上一条 → 这一条的比对结论（纯数据，可落盘 / 可展示） */
export interface RequestBodyDigestCompare {
    /** append = 前缀完全没动（参数同 + system 同 + tools 同 + messages 纯追加）；broken = 有地方变了 */
    readonly state: 'append' | 'broken';
    /** 变的顶层参数键（排序；新增 / 删掉 / 值变都列） */
    readonly paramsChanged: readonly string[];
    readonly systemChanged: boolean;
    readonly toolsChanged: boolean;
    /** messages 第一处不一致的下标；-1 = 前缀逐条相同 */
    readonly diffAt: number;
    readonly prevLen: number;
    readonly curLen: number;
    /** 纯追加时新增的条数（broken / 缩了时为 0） */
    readonly appended: number;
    /** 人话一句（写进数据行 / 报告）；append 时为空串 */
    readonly text: string;
}

/** 一次请求相对上一条的定性：纯追加 / 已知换段（不报 bug）/ 意外破坏（真 bug） */
export type RequestBreakKind = 'append' | 'known-reset' | 'unexpected';

/** 判定结论（落 `context_state.requestDigest.verdict`；u10 预检与 u11 归因共读它） */
export interface RequestBreakVerdict {
    readonly kind: RequestBreakKind;
    /** known-reset：记下的换段语义（如 `compact` / `tools-changed · tools-changed`） */
    readonly reason?: string;
    /** 一句话（append 时为空串） */
    readonly text: string;
}

/**
 * 定性一次请求的 broken（纯函数；查白名单之外的事在调用方）：
 *   · append → 没事；
 *   · broken + 上一条发出后有已登记的换段 → known-reset（不报 bug）；
 *   · broken + 没有换段记录 → unexpected（= 我们破坏缓存，真 bug）。
 *
 * 口径与花费归因（`cost-analysis.ts` 的 `attributeOf`）同一天平：两边不各算各的。
 */
export function judgeRequestBodyBreak(
    cmp: RequestBodyDigestCompare,
    options: { readonly resetsSincePrev?: readonly { readonly kind: string; readonly detail?: string }[] } = {},
): RequestBreakVerdict {
    if (cmp.state === 'append') return { kind: 'append', text: '' };
    const reset = options.resetsSincePrev?.at(-1);
    if (reset !== undefined) {
        const reason = reset.detail === undefined ? reset.kind : `${reset.kind} · ${reset.detail}`;
        return {
            kind: 'known-reset',
            reason,
            text: cmp.text === '' ? reason : `${reset.kind}：${cmp.text}`,
        };
    }
    return { kind: 'unexpected', text: cmp.text };
}

/**
 * 发前预检未过的错误：请求**尚未发出**（fetch 出口抛，上层据此阻断）。
 *
 * 怎么处理（换段重建 / 再发）由上层决定；这里只负责「能把这类错误认出来」。
 */
export class PrefixBreakBlockedError extends Error {
    readonly code = 'prefix/break';
    constructor(readonly verdict: RequestBreakVerdict) {
        super(`缓存前缀预检未过（未发送）：${verdict.text}`);
        this.name = 'PrefixBreakBlockedError';
    }
}

/** 是否发前预检阻断的错误（沿 cause 链找：provider / SDK 可能把它再包一层） */
export function isPrefixBreakBlocked(error: unknown): error is PrefixBreakBlockedError {
    let current: unknown = error;
    for (let depth = 0; depth < 6 && current !== null && current !== undefined; depth += 1) {
        if (current instanceof PrefixBreakBlockedError) return true;
        current = (current as { cause?: unknown }).cause;
    }
    return false;
}

/** 比较上一份摘要与这一份：纯追加 / 破在哪（改了哪一个参数 / system / tools / 第几条消息） */
export function compareRequestBodyDigest(prev: RequestBodyDigest, cur: RequestBodyDigest): RequestBodyDigestCompare {
    const paramKeys = new Set([...Object.keys(prev.params), ...Object.keys(cur.params)]);
    const paramsChanged = [...paramKeys].filter((key) => prev.params[key] !== cur.params[key]).sort();
    const systemChanged = prev.system !== cur.system;
    const toolsChanged = prev.tools !== cur.tools;
    const prevLen = prev.messages.length;
    const curLen = cur.messages.length;
    const n = Math.min(prevLen, curLen);
    let diffAt = -1;
    for (let i = 0; i < n; i += 1) {
        if (prev.messages[i] !== cur.messages[i]) {
            diffAt = i;
            break;
        }
    }
    const prefixSame = diffAt === -1;
    const shrunk = prefixSame && curLen < prevLen;
    const appendOnly = paramsChanged.length === 0 && !systemChanged && !toolsChanged && prefixSame && !shrunk;
    const appended = prefixSame && curLen >= prevLen ? curLen - prevLen : 0;

    const parts: string[] = [];
    if (paramsChanged.length > 0) parts.push(`params: ${paramsChanged.join(', ')}`);
    if (systemChanged) parts.push('system 变');
    if (toolsChanged) parts.push('tools 变');
    if (!prefixSame) parts.push(`#${String(diffAt)} 条消息变（${String(prevLen)}→${String(curLen)} 条）`);
    else if (shrunk) parts.push(`messages 缩了（${String(prevLen)}→${String(curLen)} 条）`);

    return {
        state: appendOnly ? 'append' : 'broken',
        paramsChanged,
        systemChanged,
        toolsChanged,
        diffAt,
        prevLen,
        curLen,
        appended,
        text: parts.join(' + '),
    };
}
