// spool.ts —— 离线不丢：**发不出去就先落盘，恢复后补发**（u4）。
//
// 为什么需要（不是「OTLP 自己会重试」就够）：把 `BatchSpanProcessor` 的重试看完了 ——
// 它只重试**有限次**（几百毫秒级退避），之后就把整批 span 丢掉、只在 diag 里留一句
// `Failed to export`。而真实场景恰恰是「断网几分钟 / 后端重启」，那段时间的所有 span
// 会**成批消失**，且没人知道丢了多少。
//
// 本地 jsonl（`<home>/log/trace/*.jsonl`）确实还在 —— 但**它撑不起补发**：落盘形态是
// 本项目自己的形状（`{at, trace_id, span_id, parent_id, name, duration_ms, status, attrs}`），
// 缺 OTLP 要的 `kind` / `flags` / `events` / `links` / `startTimeUnixNano` 等，
// 事后拿它重建等于猜。所以转存的是 **真实的 OTLP 请求体**（`JsonTraceSerializer` 的产物）。
//
// 三个动作：
//   · `export`：先写 spool 文件，再交给下游；下游报成功就删，报失败就留着（命名带序号）
//   · 启动时（或人手动跑 `diy2 traces replay`）把 spool 里的批次按时间顺序重发
//   · 发成功了才删：**幂等性由后端承担**（OTLP 没有去重语义，同一批重发会在后端看到重复
//     span —— 这是「宁可重、不可丢」的取舍，写在文档里）
//
// ⚠️ 为什么**自己发**而不是包在 `OTLPTraceExporter` 外面：实测（endpoint = 一个连不上的端口）
// 它内部 fetch 的 rejection 会从 `provider.shutdown()` **抛出来**，把整个进程带崩 ——
// 而观测是旁路，绝不能因为「后端不在」就让人起不来。自己发（`sendTraceBatch`）就能把
// 成功 / 失败 / 异常全部收成 `ExportResult`，一个都不漏。
//
// 上限：批次条数 / 总字节都有界（缺省 200 批 / 64MB），超了先删最老的并喊一句 ——
// 「无界磁盘增长」比丢 span 更糟（`~/git/AGENTS.md` 的成本红线同理：别让人等账单）。

import { Buffer } from 'node:buffer';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { JsonTraceSerializer } from '@opentelemetry/otlp-transformer';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import type { SpanExporter } from '@opentelemetry/sdk-trace';
import type { ExportResult } from '@opentelemetry/core';

import type { ExportGuard } from '@diy-agent/diy2-runtime';

/** spool 的一个批次（文件名里的序号保证重发顺序 = 产生顺序） */
export interface SpooledBatch {
    readonly file: string;
    /** OTLP/JSON 请求体（原样，一个字节都不改） */
    readonly body: string;
    readonly bytes: number;
}

export interface SpoolOptions {
    /** spool 目录（与 trace 文件同根：`<home>/log/trace/spool`） */
    readonly dir: string;
    /** 怎么发（一份 OTLP/JSON 请求体）；抛 = 没送到 */
    readonly send: (body: string) => Promise<void>;
    /**
     * 熔断器（##110）：挂起中这次**不发也不写 spool**；发成功 / 失败会回报它。
     *
     * 为什么必须有：后端配额超限（403）时，没有它每批都「写 spool → 发失败 → 留着」
     * ⇒ 3 小时把 spool 顶满 200 批，每来一批丢最老一条 + 刷一行日志（见 ./export-guard 头注）。
     * 永久拒绝（4xx）时连这一批也不留 —— 重试一百次还是 403，留着只是占盘。
     */
    readonly guard?: ExportGuard;
    /** 最多留多少批（组合根传 200）；超了删最老的 */
    readonly maxBatches: number;
    /** 最多占多少字节（组合根传 64MB）；超了删最老的 */
    readonly maxBytes: number;
    /** 说一句人话（缺省走 `process.stderr`，装配层会换成正式日志） */
    readonly log?: (message: string, detail?: Record<string, unknown>) => void;
}

export const DEFAULT_MAX_BATCHES = 200;
export const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
/** 文件名：`<毫秒时间戳>-<随机>.otlp.json`（按名字排序 = 按产生顺序） */
const NAME_PATTERN = /^(\d{13})-([a-z0-9]+)\.otlp\.json$/;

function nameOf(at: number, salt: string): string {
    return `${String(at)}-${salt}.otlp.json`;
}

/**
 * 包一层 `SpanExporter`：**发不出去就留在盘上**。
 *
 * 与 `redactingSpanExporter` 的分工：那个削绝对路径（隐私），这个保命（可靠性）。
 * 装配顺序是先 redact 再 spool —— spool 里存的是**已经脱敏的**请求体，
 * 于是「补发」不会绕过脱敏（这一点很容易写反，会在磁盘上留一份原始正文）。
 */
export function spoolingSpanExporter(options: SpoolOptions): SpanExporter {
    const log =
        options.log ??
        ((message, detail) => process.stderr.write(`[spool] ${message} ${JSON.stringify(detail ?? {})}\n`));
    const maxBatches = options.maxBatches;
    const maxBytes = options.maxBytes;

    /**
     * 在途的发送：`shutdown()` 要等它们（有上限）。
     *
     * 为什么必须有这个集合：`export` 是 fire-and-forget（下面 `void (async …)()`），
     * 于是 `provider.shutdown()` 只等到「export 被调用」，返回时请求还在飞行中 ——
     * 进程一退，**最后那一批就丢了**（实测：两个出口的端到端测试里，收端一个字节都收不到）。
     *
     * 上限的意义：后端不在时（连接被拒 / 黑洞）不能让退出卡住 —— 观测是旁路，
     * 「退不掉进程」比丢一批 span 严重得多。
     */
    const inFlight = new Set<Promise<unknown>>();
    return {
        export: (spans: ReadableSpan[], done: (result: ExportResult) => void): void => {
            const task = (async (): Promise<void> => {
                // 挂起中（熔断）：**这一批直接丢** —— 不写 spool、不发、不喊日志。
                // 回 SUCCESS 而不是 FAILED：SDK 收到失败只是记一句 diag，没必要再给它一个「失败」。
                if (options.guard !== undefined && !options.guard.allow()) {
                    done({ code: 0 });
                    return;
                }
                // 先落盘再发：反过来的话「发了但落盘失败」还能忍，而「落盘了没发出去」正是要保的
                const path = await spoolOnce(spans, options.dir).catch((error: unknown) => {
                    // spool 自己失败不该连累出口：照发，只是这次没法补发
                    log('写 spool 失败（这次失去补发能力）', { dir: options.dir, error: String(error) });
                    return undefined;
                });
                // trim 在**写完这一批之后**：早一步会读到还没落盘的目录（实测永远不删）
                void prune(options.dir, maxBatches, maxBytes, log);
                if (path === undefined) {
                    done({ code: 1, error: new Error('序列化失败') });
                    return;
                }
                try {
                    await options.send(await readFile(path, 'utf8'));
                    options.guard?.recordSuccess();
                    // 发出去了：这份副本没用了（删失败也无所谓，trim 会兜）
                    await rm(path, { force: true }).catch(() => undefined);
                    done({ code: 0 });
                } catch (error) {
                    const verdict = options.guard?.recordFailure(error);
                    // 永久拒绝（401/403/400…）：重发多少次都是同一句拒绝 —— **不留**这一批，
                    // 否则 spool 只会在下一次挂起前又攒几份永远送不出去的字节
                    if (verdict?.permanent === true) {
                        await rm(path, { force: true }).catch(() => undefined);
                    }
                    // 没送到（暂态）：批次留在盘上，`replaySpool` 会按顺序再发
                    done({ code: 1, error: error instanceof Error ? error : new Error(String(error)) });
                }
            })();
            inFlight.add(task);
            void task.finally(() => inFlight.delete(task));
        },
        shutdown: async (): Promise<void> => {
            if (inFlight.size === 0) return;
            // 等一个上限：`SHUTDOWN_WAIT_MS` 到点就放手（后端不在时不能把退出卡死）
            await Promise.race([
                Promise.allSettled(inFlight),
                new Promise<void>((resolve) => setTimeout(resolve, SHUTDOWN_WAIT_MS).unref()),
            ]);
        },
    };
}

/** 退出时等在途批次的上限（毫秒）。选了 3s：正常的 OTLP 之后端都在几百毫秒内。 */
const SHUTDOWN_WAIT_MS = 3_000;

/** 一个批次 → 盘上一份 OTLP 请求体；返回文件名（序列化不了就给 `undefined`，不抛） */
async function spoolOnce(spans: ReadableSpan[], dir: string): Promise<string | undefined> {
    const body = JsonTraceSerializer.serializeRequest(spans);
    if (body === undefined) return undefined;
    await mkdir(dir, { recursive: true });
    const path = join(dir, nameOf(Date.now(), Math.random().toString(36).slice(2, 8)));
    await writeFile(path, Buffer.from(body));
    return path;
}

/** 删最老的，直到条数 / 字节数回到上限内（超了才喊，正常不吵） */
async function prune(
    dir: string,
    maxBatches: number,
    maxBytes: number,
    log: (message: string, detail?: Record<string, unknown>) => void,
): Promise<void> {
    const batches = await listSpool(dir);
    if (batches.length === 0) return;
    let total = batches.reduce((sum, batch) => sum + batch.bytes, 0);
    let count = batches.length;
    // 先算「要删几条」，再删 —— 边删边判容易被「刚写进来的那批」插队搞错
    let drop = 0;
    while (count - drop > maxBatches || total > maxBytes) {
        if (drop >= batches.length) break;
        total -= batches[drop]!.bytes;
        drop += 1;
    }
    if (drop === 0) return;
    for (const batch of batches.slice(0, drop)) await rm(batch.file, { force: true });
    log('spool 超上限，丢了最老的批次', { dropped: drop, kept: count - drop, bytes: total });
}

/** spool 里现存的批次（**按时间升序**：重发必须按产生顺序） */
export async function listSpool(dir: string): Promise<SpooledBatch[]> {
    let names: string[];
    try {
        names = await readdir(dir);
    } catch {
        return [];
    }
    const found: SpooledBatch[] = [];
    for (const name of names) {
        if (!NAME_PATTERN.test(name)) continue;
        const file = join(dir, name);
        try {
            const bytes = (await stat(file)).size;
            found.push({ file, body: '', bytes });
        } catch {
            // 刚好被删掉（补发中）：不算错误
        }
    }
    found.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
    return found;
}

export interface ReplayResult {
    /** 重发成功并已删除的批次 */
    readonly sent: number;
    /** 失败仍留着的批次（下次再试） */
    readonly kept: number;
    /** 成功发出的字节数 */
    readonly bytes: number;
    /** 第一个失败原因（没有失败就没有） */
    readonly error?: string;
}

/**
 * 把 spool 里的批次按顺序重发。**失败即停**（后端不通的话继续发只是白等）。
 *
 * @param dir spool 目录
 * @param send 怎么发（缺省 = 标准 `OTLPTraceExporter`；测试注入假的）
 * @param log 说一句人话
 * @param guard 熔断器（给了就：挂起中跳过；成功 / 失败回报它）
 */
export async function replaySpool(
    dir: string,
    send: (body: string) => Promise<void>,
    log: (message: string, detail?: Record<string, unknown>) => void = () => undefined,
    guard?: ExportGuard,
): Promise<ReplayResult> {
    const batches = await listSpool(dir);
    if (batches.length === 0) return { sent: 0, kept: 0, bytes: 0 };
    // 挂起中且冷却没到：整轮不发（不白敲后端，也不该每启动一次就把积压再打一遍）
    if (guard !== undefined && !guard.allow()) return { sent: 0, kept: batches.length, bytes: 0 };
    let sent = 0;
    let bytes = 0;
    for (const [index, batch] of batches.entries()) {
        let body: string;
        try {
            body = await readFile(batch.file, 'utf8');
        } catch {
            continue; // 被别的进程发掉了
        }
        try {
            await send(body);
        } catch (error) {
            guard?.recordFailure(error);
            const kept = batches.length - index;
            log('补发中断（剩下的下次再试）', { file: batch.file, kept, error: String(error) });
            return { sent, kept, bytes, error: String(error) };
        }
        guard?.recordSuccess();
        await rm(batch.file, { force: true });
        sent += 1;
        bytes += batch.bytes;
    }
    log('补发完成', { sent, bytes });
    return { sent, kept: 0, bytes };
}

/** 外送被后端拒绝（带 HTTP 状态码；`permanent` 由 ./export-guard 按状态码判） */
export class HttpExportError extends Error {
    readonly status: number;
    constructor(status: number, message: string) {
        super(message);
        this.name = 'HttpExportError';
        this.status = status;
    }
}

/** 从响应正文里取一句人话（Langfuse 的 403 带 `{"message":"Ingestion suspended…"}`） */
function detailOfBody(text: string): string {
    const trimmed = text.trim();
    if (trimmed === '') return '';
    try {
        const parsed = JSON.parse(trimmed) as { message?: unknown };
        if (typeof parsed.message === 'string' && parsed.message !== '') return parsed.message;
    } catch {
        // 不是 JSON：截一段原文
    }
    return trimmed;
}

/**
 * 把一份 OTLP/JSON 请求体发给后端（`replaySpool` 的缺省实现）。
 *
 * 为什么不用 `OTLPTraceExporter`：它要 `ReadableSpan[]`，而 spool 里存的是**已经序列化好的
 * 请求体**（那正是离线能补发的原因）。这里只做一次 POST —— 与 SDK 发的是同一个 URL / 同一种
 * 编码（`JsonTraceSerializer` 的产物原样发回）。
 *
 * @param endpoint 完整 URL（`<base>/v1/traces`，由 `signalEndpointOf` 算好）
 * @param headers 认证头（`resolveOtlpAuth` 算好）
 * @param fetchImpl 测试注入
 */
export async function sendTraceBatch(
    endpoint: string,
    headers: Record<string, string>,
    body: string,
    fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<void> {
    const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body,
        signal: AbortSignal.timeout(30_000),
    });
    // 只认 2xx：4xx/5xx 都算没送到（429 也留着，下次再试比丢掉强）
    if (!res.ok) {
        // 把后端原话带上：「Ingestion suspended: Usage threshold exceeded」这种
        // 直接告诉人「不是网的问题」—— 服务处的挂起原因就靠它
        const detail = detailOfBody(await res.text().catch(() => '')).slice(0, 200);
        const base = `HTTP ${String(res.status)} ${res.statusText}`.trim();
        throw new HttpExportError(res.status, detail === '' ? base : `${base} — ${detail}`);
    }
    // 后端可能回 partialSuccess（部分被拒）：那是「到了但没全收」，不重发（重发只会放大重复）
    await res.arrayBuffer().catch(() => undefined);
}

export interface ProbeResult {
    /** 算出来的完整端点（没配就是空） */
    readonly endpoint: string;
    /** 认证头从哪来（与启动行同一个词） */
    readonly auth: string;
    /** HTTP 状态码；没发出去（DNS / TLS / 超时）就没有 */
    readonly status?: number;
    /** 一句话结论（给人看的：通 / key 不对 / 区域不对 / 网络不通） */
    readonly verdict: string;
    /** 后端回的原话（截断；诊断 401 时它最有用） */
    readonly detail?: string;
}

/**
 * 探一次端点：发一个**空批次**，只看它接不接。
 *
 * 为什么值得有：接云后端时最难受的是「不知道通没通」—— 只能去后台翻，而
 * 「没数据」有四种完全不同的原因（key 错 / 区域错 / 网络不通 / 根本没配）。
 * 空批次是最小代价的探针：OTLP 允许零 span 的请求，Langfuse 会回 200；
 * key 不对会回 401 且**带一句人话**（实测 `Invalid credentials. Confirm that you've
 * configured the correct host.` —— 这句话直接把「区域错」和「key 错」指出来）。
 */
export async function probeOtlpEndpoint(opts: {
    endpoint: string;
    headers: Record<string, string>;
    authSource: string;
    fetchImpl?: typeof globalThis.fetch;
}): Promise<ProbeResult> {
    const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    const base = { endpoint: opts.endpoint, auth: opts.authSource };
    let res: Response;
    try {
        res = await fetchImpl(opts.endpoint, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...opts.headers },
            body: JSON.stringify({ resourceSpans: [] }),
            signal: AbortSignal.timeout(15_000),
        });
    } catch (error) {
        return { ...base, verdict: '连不上（DNS / TLS / 超时）—— 检查网络或端点域名', detail: String(error) };
    }
    const text = await res.text().catch(() => '');
    const detail = text === '' ? undefined : text.slice(0, 300);
    if (res.status === 200 || res.status === 202)
        return { ...base, status: res.status, verdict: '通了（后端接受了这一批）' };
    if (res.status === 401 || res.status === 403) {
        return {
            ...base,
            status: res.status,
            verdict: '认证没过 —— key 不对，或者区域 / host 配错了（Langfuse 的 401 会把两种情况一起说）',
            ...(detail === undefined ? {} : { detail }),
        };
    }
    if (res.status === 404) {
        return {
            ...base,
            status: res.status,
            verdict: '端点路径不存在 —— base 或 `/api/public/otel` 拼错了',
            ...(detail === undefined ? {} : { detail }),
        };
    }
    return {
        ...base,
        status: res.status,
        verdict: `后端回了 ${String(res.status)}`,
        ...(detail === undefined ? {} : { detail }),
    };
}

export interface ModelSyncResult {
    /** 目录里带价目的模型数 */
    readonly scanned: number;
    /** 推到 Langfuse 的（新建或更新） */
    readonly pushed: number;
    /** 跳过（没价目） */
    readonly skipped: number;
    /** 后端没接 / 不是 Langfuse 时为 false */
    readonly ok: boolean;
    /** 一句话结论 */
    readonly verdict: string;
    /** 失败明细（最多几条） */
    readonly problems?: readonly string[];
}

/** Langfuse 的 model definition 里我们关心的那几项（单位 = USD / token） */
export interface LangfuseModelDef {
    readonly modelName: string;
    readonly matchPattern: string;
    readonly unit: 'TOKENS';
    readonly inputPrice?: number;
    readonly outputPrice?: number;
}

/**
 * diy2 的价目（USD / **1M** tokens）→ Langfuse 的价目（USD / **1 token**）。
 *
 * 为什么必须转：Langfuse 的 `inputPrice` 是**每 token** 的美元价（实测它内置的
 * `babbage-002` 是 `4e-07`，即 $0.4/1M）。差 1e6 —— 直接抄过去会算出一百万倍的花费，
 * 而那个数字看起来「有点大但也不是不可能」，很难被发现。
 */
export function langfuseModelDefOf(input: {
    modelKey: string;
    cost: { input: number; output: number };
}): LangfuseModelDef {
    // matchPattern 用**精确匹配**：diy2 的 modelKey 已经带 provider 前缀（`gh@commandcode/…`），
    // 而 Langfuse 拿 span 上的 `gen_ai.request.model` 去比。两者不完全相等时就靠 pattern 兜。
    const escaped = input.modelKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return {
        modelName: input.modelKey,
        matchPattern: `(?i)^(${escaped})$`,
        unit: 'TOKENS',
        inputPrice: input.cost.input / 1_000_000,
        outputPrice: input.cost.output / 1_000_000,
    };
}

/**
 * 把模型价目推到 Langfuse（`POST /api/public/models`）。
 *
 * 为什么要它：Langfuse 的花费 = 它自己的 model definition × 我们上报的 usage。
 * 不定价 ⇒ `costDetails` 恒空，界面上看到 token 数但没有钱。而手动在
 * Settings → Models 里一个个填几十个模型的价格，没人会做。
 */
export async function pushLangfuseModels(opts: {
    baseUrl: string;
    headers: Record<string, string>;
    defs: readonly LangfuseModelDef[];
    fetchImpl?: typeof globalThis.fetch;
}): Promise<{ pushed: number; problems: readonly string[] }> {
    const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    const problems: string[] = [];
    let pushed = 0;
    for (const def of opts.defs) {
        try {
            const res = await fetchImpl(`${opts.baseUrl.replace(/\/+$/, '')}/api/public/models`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', ...opts.headers },
                body: JSON.stringify(def),
                signal: AbortSignal.timeout(15_000),
            });
            if (res.ok) {
                pushed += 1;
                continue;
            }
            const text = await res.text().catch(() => '');
            // 已存在时 Langfuse 回 400/409；那不算失败（价格已经在里面了）
            if (res.status === 400 || res.status === 409) continue;
            problems.push(`${def.modelName}: HTTP ${String(res.status)} ${text.slice(0, 120)}`);
        } catch (error) {
            problems.push(`${def.modelName}: ${String(error)}`);
        }
    }
    return { pushed, problems };
}
