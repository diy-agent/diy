// errors.ts —— 把 SDK / 网络错误翻译成人能读的一句话（别把堆栈甩给用户），
// 同时给出**机器可读的事实**（`errorFactsOf`）—— 界面靠它决定错误卡长什么样。

import type { ErrorFacts, ModelUnavailableFacts } from '@diy-agent/protocol';

/** 从任意错误里抖出「属于这条错误的全部文本」（含 cause / lastError 链） */
function errorTextOf(error: unknown): string {
    const parts: string[] = [];
    const seen = new Set<unknown>();
    let cur: unknown = error;
    while (cur !== null && typeof cur === 'object' && !seen.has(cur)) {
        seen.add(cur);
        const node = cur as { message?: unknown; code?: unknown; lastError?: unknown; cause?: unknown };
        if (typeof node.message === 'string') parts.push(node.message);
        if (typeof node.code === 'string') parts.push(node.code);
        cur = node.lastError ?? node.cause;
    }
    if (parts.length === 0) parts.push(String(error));
    return parts.join('\n');
}

/**
 * 上游是不是以「上下文超窗」为由拒了这次请求？
 *
 * 判据只认**明确的信号**（code / 文案），**不看 status 400**：400 里混着大量与长度无关的错
 * （reasoning_content 缺失、模型不在套餐里）—— 拿 400 当超窗会把它们也拖进「压缩 + 重试」，
 * 白花一次大请求的钱，还掩盖真正的错误。
 *
 * 这是「可以自愈」的判据（压缩一次再发通常就过了），不是一句人话：
 * 话术在 `friendlyError`，事实交给 `run.failed.overflow`（见 session 的重试路径）。
 */
export function isContextOverflow(error: unknown): boolean {
    const text = errorTextOf(error);
    if (/context_length_exceeded/i.test(text)) return true;
    // deepseek 一类网关：窗口是 **input+output 合计**。请求写了 max_tokens，输入一长就合成超窗，
    // 文案里没有 "context length" 字样（2026-12-03 实测：「accepts at most 1048576 combined
    // input and output tokens ... 668795 input tokens and asks for 384000 output tokens」）。
    if (/combined input and output/i.test(text)) return true;
    if (/input tokens and asks for \d+ output tokens/i.test(text)) return true;
    return /maximum context length|prompt is too long|too many tokens|reduce the length of the messages/i.test(text);
}

/**
 * 这次失败是「请求根本没送达」吗？（可以安全重发的那种）
 *
 * 判据分两路，都要：
 * ① **没有 HTTP 响应**（`statusCode` 缺失）—— 有状态码就是上游收下并拒了，不归这条管；
 * ② 错误链上出现建连 / 写体阶段的网络特征（`EPIPE` / `ECONNRESET` / `ENOTFOUND` / undici 的 `UND_ERR_*`）。
 *
 * 为什么需要它：`EPIPE` 意味着我们把请求体写到了一条**对端已关闭**的连接上，模型一个 token
 * 还没开始生成 —— 重发一次就好（2026-11-29：一天 6 次，全部被当成整轮失败）。
 * 判定必须在能看见原始错误的这一层做（`agent.ts`）；只看 `friendlyError()` 的人话会认出 `ECONNRESET`
 * 却漏掉 `EPIPE`（那句话当时被原样翻成「Cannot connect to API: write EPIPE」）。
 */
export function isTransportFailure(error: unknown): boolean {
    const status = (error as { statusCode?: unknown } | undefined)?.statusCode;
    if (typeof status === 'number') return false;
    return /EPIPE|ECONNRESET|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|UND_ERR_(?:CONNECT|SOCKET|HEADERS|BODY)_TIMEOUT/i.test(
        errorTextOf(error),
    );
}

/**
 * 错误链上的「模型不可用」事实（`@diy-agent/model-runtime` 的 `ModelUnavailableError`）。
 *
 * 不 import 那个包（agent 不依赖 model-runtime）：按属性认 —— `code` + providerId/modelId/reason。
 */
function modelUnavailableOf(
    error: unknown,
): { readonly code: 'model/disabled' | 'model/not-found'; readonly model: ModelUnavailableFacts } | undefined {
    const seen = new Set<unknown>();
    let cur: unknown = error;
    while (cur !== null && typeof cur === 'object' && !seen.has(cur)) {
        seen.add(cur);
        const node = cur as {
            code?: unknown;
            providerId?: unknown;
            modelId?: unknown;
            reason?: unknown;
            lastError?: unknown;
            cause?: unknown;
        };
        if (
            (node.code === 'model/disabled' || node.code === 'model/not-found') &&
            typeof node.providerId === 'string' &&
            typeof node.modelId === 'string' &&
            (node.reason === 'disabled' || node.reason === 'missing')
        ) {
            return {
                code: node.code,
                model: { providerId: node.providerId, modelId: node.modelId, reason: node.reason },
            };
        }
        cur = node.lastError ?? node.cause;
    }
    return undefined;
}

/**
 * 一次失败 → **机器可读的事实**（给界面渲染错误卡、给日志聚合用）。
 *
 * 判据顺序刻意是「先确定的、后模糊的」：超窗 → 传输 → HTTP 状态 → 兜底 unknown。
 *
 * ── `retryable` 的口径（2026-12-06 用户裁）──
 * 只给「重发就对了」的算可重试；**认不出来的不算** —— 停下来报错，由 UI 给人工重试按钮。
 * 旧实现是 `status === 429 || 408 || >= 500`，于是 “The request body did not arrive in time”
 * 这种**上游忙一下就回的 400** 被判死，一轮直接作废、用户得手打「继续」
 * （实测 2026-12-06 一天 7 次、5 个不同会话）。那根本不是「请求有问题」，是「没按时送到」。
 */
export function errorFactsOf(error: unknown): ErrorFacts {
    const raw = rawOf(error);
    const status = statusCodeOf(error);
    const unavailable = modelUnavailableOf(error);
    if (unavailable !== undefined) {
        return {
            code: unavailable.code,
            origin: 'app',
            retryable: false,
            ...(status === undefined ? {} : { httpStatus: status }),
            model: unavailable.model,
            raw,
        };
    }
    if (isContextOverflow(error)) {
        return { code: 'context/overflow', origin: 'context', retryable: false, ...(status === undefined ? {} : { httpStatus: status }), raw };
    }
    if (isTransportFailure(error)) {
        const code = /EPIPE|ECONNRESET|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN/i.exec(errorTextOf(error))?.[0] ?? 'unknown';
        return { code: `network/${code.toUpperCase()}`, origin: 'network', retryable: true, raw };
    }
    if (status !== undefined) {
        if (status === 401 || status === 403) {
            return { code: `provider/${String(status)}`, origin: 'provider', retryable: false, httpStatus: status, raw };
        }
        // 400 里分两种：**参数真错**（重发没用）与**上游一时的脾气**（重发就好）
        if (status === 400 && looksLikeRequestShapeError(errorTextOf(error))) {
            return { code: 'gateway/400', origin: 'gateway', retryable: false, httpStatus: status, raw };
        }
        // 其余 4xx/5xx 一律可重试：429 / 408 / 5xx 是等一会就好，别的 4xx 多半是上游一时的毛病
        return { code: `gateway/${String(status)}`, origin: 'gateway', retryable: true, httpStatus: status, raw };
    }
    // 认不出来的错误：**不自动重试**（用户 2026-12-06 裁）。
    // 理由：「不知道原因」时自动重发既可能白花钱，也会把真因掩盖在一串重试后面；
    // 正确做法是停下来报错，并在 UI 上给一个**人工点**的重试按钮。
    return { code: 'app/unknown', origin: 'app', retryable: false, raw };
}

/**
 * 这个 400 是不是「请求本身构造错了」（重发也不可能变）。
 *
 * 判据只看上游的**机器码/固定话术**，不看自由文本 —— 宁可多试一次，也别把偶发失败判死。
 * “did not arrive in time” / “try again” 这类**明确是偶发**的话术要优先排除（反例保护）。
 */
function looksLikeRequestShapeError(text: string): boolean {
    if (/did not arrive in time|try again|temporar|overloaded|rate.?limit|timeout/i.test(text)) return false;
    return /context_length_exceeded|maximum context length|max_tokens|model_not_found|does not exist|unsupported (?:parameter|value|model)|invalid (?:parameter|schema|type)/i.test(
        text,
    );
}

/** 沿错误链找 HTTP 状态（ai-sdk 把 statusCode 放在 APICallError 上，也可能被包在 cause 里） */
function statusCodeOf(error: unknown): number | undefined {
    const seen = new Set<unknown>();
    let cur: unknown = error;
    while (cur !== null && typeof cur === 'object' && !seen.has(cur)) {
        seen.add(cur);
        const status = (cur as { statusCode?: unknown }).statusCode;
        if (typeof status === 'number') return status;
        cur = (cur as { lastError?: unknown }).lastError ?? (cur as { cause?: unknown }).cause;
    }
    return undefined;
}

/** 原始错误的最小快照：类型 / 消息 / 栈 / 上游错误体（截断，避免整页塞进条目） */
function rawOf(error: unknown): NonNullable<ErrorFacts['raw']> {
    const message = error instanceof Error ? error.message : String(error);
    const body = (error as { responseBody?: unknown } | undefined)?.responseBody;
    return {
        ...(error instanceof Error ? { type: error.name } : {}),
        message,
        ...(error instanceof Error && error.stack !== undefined ? { stack: error.stack } : {}),
        ...(typeof body === 'string' ? { responseBody: body.length > 2048 ? `${body.slice(0, 2048)}…` : body } : {}),
    };
}

/** Go 限额 429 响应体里的 metadata（limitName / resetsAt）—— 对齐式提取，不要求整个 body 是合法 JSON */
interface GoLimitDetails {
    limitName?: string;
    resetsAt?: string;
    /** 链上第一份非空 responseBody 原文（判「是不是 Go 额度错」也看它） */
    bodyText: string;
}

function goLimitDetailsOf(error: unknown): GoLimitDetails {
    const seen = new Set<unknown>();
    let cur: unknown = error;
    let bodyText = '';
    let limitName: string | undefined;
    let resetsAt: string | undefined;
    while (cur !== null && typeof cur === 'object' && !seen.has(cur)) {
        seen.add(cur);
        const node = cur as { responseBody?: unknown; lastError?: unknown; cause?: unknown };
        const body = typeof node.responseBody === 'string' ? node.responseBody : '';
        if (body !== '') {
            if (bodyText === '') bodyText = body;
            limitName ??= /"limitName"\s*:\s*"([^"]+)"/.exec(body)?.[1];
            resetsAt ??= /"resetsAt"\s*:\s*"([^"]+)"/.exec(body)?.[1];
        }
        cur = node.lastError ?? node.cause;
    }
    return {
        bodyText,
        ...(limitName === undefined ? {} : { limitName }),
        ...(resetsAt === undefined ? {} : { resetsAt }),
    };
}

/** 上游的窗口名 → 人说的一句（不认识就原样） */
function windowLabelOf(limitName: string): string {
    if (limitName === '5 hour' || limitName === 'rolling' || limitName === '5h') return '5 小时窗口';
    if (limitName === 'weekly') return '每周';
    if (limitName === 'monthly') return '每月';
    return limitName;
}

/** ISO 时间 → 本地 `YYYY-MM-DD HH:mm`（解析不了就返原串） */
function formatResetAt(iso: string): string {
    const at = Date.parse(iso);
    if (Number.isNaN(at)) return iso;
    const d = new Date(at);
    const pad = (n: number): string => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 常见失败 → 人能读的提示；认不出来就返回第一行原文 */
export function friendlyError(error: unknown): string {
    const raw = error instanceof Error ? error.message : String(error);
    const cause = (error as { cause?: { message?: string } } | undefined)?.cause?.message ?? '';
    // 模型不可用（未启用 / 目录里没有）：抛出层已经把原因写成可控的人话，原样用
    // （后面的 401/429/5xx 正则是在猜上游响应，这里根本没发请求）
    if (modelUnavailableOf(error) !== undefined) return raw.split('\n')[0] ?? raw;

    if (/Connect Timeout|connect timeout/i.test(raw) || /ConnectTimeout/i.test(cause)) {
        const host = /\(attempted address: ([^,\s)]+)/.exec(raw)?.[1] ?? '模型网关';
        return `连不上 ${host}（连接超时）。检查网络 / 代理，或换一个模型后重试。`;
    }
    if (/EPIPE|ECONNRESET|fetch failed|ENOTFOUND|EAI_AGAIN|ECONNREFUSED/i.test(`${raw} ${cause}`)) {
        return '请求没能送达（连接被对端关掉了）。会重发一次；反复出现请检查网络或换模型。';
    }
    if (/BodyStreamBuffer|aborted|abort/i.test(`${raw} ${cause}`)) {
        return '模型响应被中断（连接中止）。重试一次；如果反复出现，检查网络或换模型。';
    }
    if (/Failed to process successful response/i.test(raw)) {
        return '模型网关返回了无法解析的响应（provider 侧问题）。重试一次，或换一个模型。';
    }
    // 超窗：压缩过的上下文仍然装不下。**这一条只在自动压缩也救不回来时才看得到** ——
    // 能救的情形（压一次就过）在 session 里已经重试掉了，不该让人看见这句。
    if (isContextOverflow(error)) {
        return '这次请求的上下文超过了模型窗口，自动压缩后仍然装不下。换一个窗口更大的模型，或在这个房间里开一个新会话。';
    }
    if (/\b401\b|Unauthorized|invalid api key/i.test(raw)) {
        return '模型网关拒绝了请求：API key 无效或过期。';
    }
    // 额度用尽不是「限流」：429 里夹着 usage limit / quota 的一律先认出来，
    // 并把网关自己给的「多久后重置」抄进话术 —— 那是用户唯一能行动的信息
    // （2026-11-25：一轮 turn 撞 OpenCode Go 月度额度，界面上只说「稍后重试」）。
    //
    // #240 调研 §3.B：opencode 的 GoUsageLimitError 在响应体 metadata 里给了
    // limitName（5 hour / weekly / monthly）与 resetsAt（ISO）—— 比 message 里的
    // “resets in 20h 6m” 精确（且在 message 未带时长时也能说清）。
    const goLimit = goLimitDetailsOf(error);
    const limitText = `${raw} ${cause} ${goLimit.bodyText}`;
    if (/usage limit|quota exceeded|insufficient_quota|GoUsageLimitError/i.test(limitText)) {
        const parts: string[] = [];
        if (goLimit.limitName !== undefined) parts.push(windowLabelOf(goLimit.limitName));
        const resetAt = goLimit.resetsAt === undefined ? undefined : formatResetAt(goLimit.resetsAt);
        if (resetAt !== undefined) parts.push(`预计 ${resetAt} 重置`);
        else {
            const reset = /resets? in ([^."]+)/i.exec(limitText)?.[1]?.trim();
            if (reset !== undefined) parts.push(`${reset} 后重置`);
        }
        const tail = parts.length === 0 ? '' : `（${parts.join('，')}）`;
        return `模型额度已用尽${tail}。换一个模型，或等它重置（这一轮不会再自动重试）。`;
    }
    if (/\b429\b|rate limit/i.test(raw)) {
        return '模型网关限流（429），稍后重试。';
    }
    if (/\b5\d\d\b/.test(raw)) {
        return `模型网关返回服务端错误（${/\b5\d\d\b/.exec(raw)?.[0] ?? '5xx'}），稍后重试。`;
    }
    return raw.split('\n')[0] ?? raw;
}
