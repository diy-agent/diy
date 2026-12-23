// src/cli/traces.ts —— 调用链的**运维命令**：看出口状态 / 补发离线批次 / 看某一轮发了什么。
//
// 与实例无关（不改库、不连实例）：只读 `<home>/` 下的文件与同样的环境裁决
// （`signalEndpointOf` / `resolveOtlpAuth`，与 `server/trace.ts` 共用一处）——
// 所以 `diy2 stop` 之后照样能用。
//
// 三个子命令各回答一个问题：
//   · `status`  —— 现在推不推、推到哪、盘上还欠多少（「有没有在上行」不该靠猜）
//   · `inspect` —— **这一轮到底发了什么**（system 全文 / 逐条消息 / tools / 三段字节）
//   · `replay`  —— 后端刚恢复，不重启进程也能把没送出去的补上

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { z } from 'zod';
import { RpcSchema } from '@diy-agent/rpc';
import { loadCatalog } from '@diy-agent/model-catalog';

import { describeRequest, inspectTurn, type InspectReport, type RequestDelta } from '@diy-agent/diy2-observability';
import { readTurnContent, type ContentReport } from '@diy-agent/diy2-observability';
import { langfuseCredsOf, otlpExportsOf, resolveOtlpAuth, signalEndpointOf } from '@diy-agent/diy2-runtime';
import {
    langfuseModelDefOf,
    listSpool,
    probeOtlpEndpoint,
    pushLangfuseModels,
    replaySpool,
    sendTraceBatch,
} from '@diy-agent/diy2-storage';

/** 数据根裁决：与其余本地命令同一条（缺省生产根，与 `diy2 runs` 一致） */
function homeOf(home: string | undefined): string {
    const explicit = home?.trim();
    if (explicit !== undefined && explicit !== '') return explicit;
    return join(process.env['HOME'] ?? process.env['USERPROFILE'] ?? '.', '.diy2');
}

export const tracesApi = RpcSchema.group({
    children: {
        traces: RpcSchema.group({
            desc:
                'diy2 的调用链：看出口状态 / 看某一轮发了什么 / 补发离线批次。' +
                '\n\n' +
                '**离线不丢**：开了外部出口（`OTEL_EXPORTER_OTLP_ENDPOINT`）时，发不出去的批次会留在' +
                '`<home>/log/trace/spool/`；实例启动时会自动补一次，也可以在这里手动补。',
            children: {
                status: RpcSchema.unary({
                    desc: '出口是否开着、推到哪、认证头从哪来、盘上还欠多少批（欠 = 待补发）',
                    input: {
                        home: z.string().optional().cliOption({ placeholder: 'dir', desc: '数据根（缺省 ~/.diy2）' }),
                    },
                    output: z.object({
                        home: z.string(),
                        otlp: z.string().nullable(),
                        auth: z.string(),
                        spoolDir: z.string(),
                        /** 盘上待补发的批次 */
                        pending: z.number(),
                        /** 待补发的字节数 */
                        bytes: z.number(),
                    }),
                }),
                /**
                 * 「这一轮到底发了什么」（u20）：system 全文 + 逐条消息 + tools + 三段字节。
                 *
                 * 数据由 `<home>/sessions` 的 request 摘要与 `<home>/log/trace` 的 span 正文合成 ——
                 * 两边各有缺口，见 `server/inspect.ts` 文件头。
                 */
                inspect: RpcSchema.unary({
                    desc:
                        '看某一轮实际发出去的上下文：每次请求的三段字节、system 分节、逐条消息' +
                        '（有全文时带全文，没有时说清为什么没有）',
                    input: {
                        home: z.string().optional().cliOption({ placeholder: 'dir', desc: '数据根（缺省 ~/.diy2）' }),
                        turnId: z.string().cliOption({ desc: '轮次 id（turn-xxxx，房间消息里能看到）' }),
                        botId: z
                            .string()
                            .optional()
                            .cliOption({ placeholder: 'id', desc: '只看某个 bot（缺省 = 扫全部会话日志）' }),
                    },
                    output: z.any(),
                }),
                /**
                 * 看某一轮每一步**发了什么正文**（u76）：正文仓按内容寻址存的那一份。
                 *
                 * 与 `inspect` 的分工：`inspect` 读的是 trace 与请求摘要（正文受 4 KB 预算截断，
                 * 真机 system 57902 B 只看到 3984 B）；这条读**正文仓**，给的是全文的骨架 ——
                 * 每步各段的字节与 sha、system 的 preamble / help / vars 分节、以及相对上一步变了什么。
                 * 只读 index + manifest（不解正文），所以一步几十 KB 也只回几十行。
                 */
                show: RpcSchema.unary({
                    desc:
                        '看某一轮每一步发了什么正文：各段字节与 sha、system 的三段（preamble / help / vars）、' +
                        '相对上一步的变化（只读正文仓索引，不吐全文）',
                    input: {
                        home: z.string().optional().cliOption({ placeholder: 'dir', desc: '数据根（缺省 ~/.diy2）' }),
                        turnId: z.string().cliOption({ desc: '轮次 id（turn-xxxx，房间消息里能看到）' }),
                        seq: z
                            .number()
                            .optional()
                            .cliOption({ placeholder: 'n', desc: '只看某一步（缺省 = 这一轮全部步）' }),
                    },
                    output: z.any(),
                }),
                /**
                 * 探一次外部出口：**通不通、key 对不对**（发一个空批次，只看它接不接）。
                 *
                 * 接云后端时最难受的是「不知道通没通」—— 而「没数据」有四种不同的原因
                 * （key 错 / 区域错 / 网络不通 / 根本没配）。这条命令把四种分开。
                 */
                probe: RpcSchema.unary({
                    desc: '往算出来的端点发一个空批次，报告通 / 认证没过 / 端点错 / 连不上（不写任何 span）',
                    input: {
                        home: z
                            .string()
                            .optional()
                            .cliOption({ placeholder: 'dir', desc: '数据根（缺省 ~/.diy2；只用来读 logfire.json）' }),
                    },
                    output: z.any(),
                }),
                /**
                 * 把 diy2 的模型价目推到 Langfuse，让**花费**能算出来。
                 *
                 * Langfuse 的花费 = 它自己的 model definition × 我们上报的 usage。
                 * 不定价 ⇒ `costDetails` 恒空（界面上有 token 数但没有钱），而手动在
                 * Settings → Models 里一个个填几十个模型，没人会做。
                 */
                /**
                 * 看**内存里**最近的 span（u10）。要连正在跑的实例 —— 那条数据在进程内存里。
                 *
                 * 与 `inspect` 的分工：`recent` 回答「刚刚发生了什么」（不用知道 turnId、
                 * 不用等落盘），`inspect` 回答「某一轮具体发了什么」（全文口径）。
                 */
                recent: RpcSchema.unary({
                    desc: '从正在跑的实例读内存里最近的 span（不读文件、不等落盘）',
                    input: {
                        home: z.string().optional().cliOption({ placeholder: 'dir', desc: '数据根（缺省 ~/.diy2）' }),
                        limit: z.number().optional().cliOption({ placeholder: 'n', desc: '最多几条（缺省 20）' }),
                        'trace-id': z.string().optional().cliOption({ placeholder: 'id', desc: '只看某一条 trace' }),
                        'turn-id': z
                            .string()
                            .optional()
                            .cliOption({ placeholder: 'id', desc: '只看某一轮（界面手里的就是它）' }),
                    },
                    output: z.any(),
                }),
                /**
                 * 最慢的调用（u35）：把这一轮里所有 span 按耗时降序排，回答「卡在哪」。
                 *
                 * 与 `recent` 的分工：那个是「按发生顺序列出」，这个是「按耗时排序」——
                 * 看「发生了什么」和看「哪里慢」是两个问题，前者有几百条时后者就不够用了。
                 */
                slow: RpcSchema.unary({
                    desc: '按耗时列出这一轮最慢的几个调用（RPC / 工具 / DB / LLM 混排，带占比）',
                    input: {
                        home: z.string().optional().cliOption({ placeholder: 'dir', desc: '数据根（缺省 ~/.diy2）' }),
                        'turn-id': z
                            .string()
                            .optional()
                            .cliOption({ placeholder: 'id', desc: '只看某一轮（缺省 = 内存里全部最近的）' }),
                        limit: z.number().optional().cliOption({ placeholder: 'n', desc: '最多几条（缺省 15）' }),
                    },
                    output: z.any(),
                }),
                'sync-models': RpcSchema.unary({
                    desc: '把 diy2 目录里的模型价目（USD/1M tokens）推到 Langfuse（每 token 价自动换算）',
                    input: {
                        home: z.string().optional().cliOption({ placeholder: 'dir', desc: '数据根（缺省 ~/.diy2）' }),
                        'dry-run': z.boolean().optional().cliOption({ desc: '只算不推：打印会发出去的价目' }),
                    },
                    output: z.any(),
                }),
                replay: RpcSchema.unary({
                    desc: '把 spool 里的批次按产生顺序补发；成功即删，失败留着下次再试（失败即停）',
                    input: {
                        home: z.string().optional().cliOption({ placeholder: 'dir', desc: '数据根（缺省 ~/.diy2）' }),
                        endpoint: z
                            .string()
                            .optional()
                            .cliOption({ placeholder: 'url', desc: '覆盖出口（缺省按 OTEL_* 环境变量算）' }),
                    },
                    output: z.object({
                        sent: z.number(),
                        kept: z.number(),
                        bytes: z.number(),
                        error: z.string().nullable(),
                    }),
                }),
            },
        }),
    },
});

interface StatusResult {
    home: string;
    /** 第一条出口（老字段；多出口时看 `exports`） */
    otlp: string | null;
    auth: string;
    /**
     * **全部**出口，各带自己的待补发量。
     *
     * 为什么要按出口分开数：每个后端一个 spool 子目录（`spool/<名字>/`），
     * 一个后端挂了只积压它自己那一份 —— 报一个总数会让人以为「整个观测都堵了」。
     */
    exports: { name: string; endpoint: string; auth: string; pending: number; bytes: number }[];
    spoolDir: string;
    /** 全部出口的待补发合计 */
    pending: number;
    bytes: number;
}

async function statusOf(home: string | undefined): Promise<StatusResult> {
    const root = homeOf(home);
    const spoolDir = join(root, 'log', 'trace', 'spool');
    const exports = otlpExportsOf({ home: root, env: process.env, signal: 'traces' });
    const withSpool = await Promise.all(
        exports.map(async (item) => {
            // 新布局 `spool/<名字>/`；老的平铺文件（升级前留下的）算进第一条，免得不显示
            const batches = await listSpool(join(spoolDir, item.name));
            return {
                name: item.name,
                endpoint: item.endpoint,
                auth: item.authSource,
                pending: batches.length,
                bytes: batches.reduce((sum, batch) => sum + batch.bytes, 0),
            };
        }),
    );
    const legacy = await listSpool(spoolDir);
    return {
        home: root,
        otlp: exports[0]?.endpoint ?? null,
        auth: exports[0]?.authSource ?? 'none',
        exports: withSpool,
        spoolDir,
        pending: withSpool.reduce((sum, item) => sum + item.pending, 0) + legacy.length,
        bytes: withSpool.reduce((sum, item) => sum + item.bytes, 0) + legacy.reduce((sum, b) => sum + b.bytes, 0),
    };
}

/**
 * handlers（与 `usage` / `runs` 同一形状：schema 只声明**参数与回包**，逻辑在这里）。
 *
 * `inspect` 的回包就是 `InspectReport` 本身 —— 它已经是「给人看」的形状（`describeRequest`
 * 是同一份说法），UI / 命令都用它，不再各写一份。
 */
/**
 * `traces show` 的**人类可读**渲染。
 *
 * 纯函数（不读文件、不打印）：形状靠测试钉，命令层只负责把行打出来。
 * 为什么不直接把 `ContentReport` 打出去：一轮几十步时那份 JSON 是几万字节，
 * 而人看这个命令只想知道「每步发了多少、system 三段各占多少、这一步变了吗」。
 */
export function renderTurnContent(report: ContentReport): string[] {
    const size = (bytes: number): string =>
        bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${String(bytes)} B`;
    if (report.source === 'none') {
        const lines = [`${report.turnId}：正文仓里没有这一轮`];
        if (report.note !== undefined) lines.push(`  ${report.note}`);
        lines.push('  （正文仓只存 ##75 之后写进来的请求；更早的轮次去 `diy2 traces inspect`）');
        return lines;
    }
    const lines: string[] = [`${report.turnId}  ${String(report.steps.length)} 步`];
    for (const step of report.steps) {
        const total = step.segments.reduce((sum, segment) => sum + segment.bytes, 0);
        lines.push('');
        lines.push(
            `step ${String(step.seq)}  ${step.at}` +
                `${step.model === undefined ? '' : `  ${step.model}`}  合计 ${size(total)}`,
        );
        for (const segment of step.segments) {
            const label = segment.label === undefined ? segment.role : `${segment.role}:${segment.label}`;
            lines.push(`  ${label.padEnd(18)} ${size(segment.bytes).padStart(9)}  ${segment.sha}`);
            for (const chunk of segment.chunks ?? []) {
                lines.push(`    ${chunk.label.padEnd(12)} ${size(chunk.bytes).padStart(9)}  ${chunk.sha}`);
            }
        }
        if (step.diffFromPrev !== undefined) {
            const changes = step.diffFromPrev.map((change) => {
                const name = change.label ?? change.role;
                const verb = change.change === 'added' ? '新增' : change.change === 'removed' ? '没了' : '变了';
                return `${name} ${verb}`;
            });
            lines.push(changes.length === 0 ? '  与上一步比：一样' : `  与上一步比：${changes.join('、')}`);
        }
    }
    lines.push('');
    lines.push(
        '读某一步的 system 全文：`diy2 traces show <turnId> --seq <n> --json | jq -r .steps[0].system.text`',
    );
    return lines;
}

export function tracesHandlers(): {
    traces: {
        status: (req: { input: { home?: string } }) => Promise<StatusResult>;
        inspect: (req: { input: { home?: string; turnId: string; botId?: string } }) => Promise<InspectReport>;
        show: (req: { input: { home?: string; turnId: string; seq?: number } }) => Promise<ContentReport>;
        recent: (req: {
            input: { home?: string; limit?: number; 'trace-id'?: string; 'turn-id'?: string };
        }) => Promise<{
            ok: boolean;
            port: number | null;
            stats: unknown;
            spans: readonly { name: string; duration_ms?: number; trace_id: string; attrs?: Record<string, unknown> }[];
            error?: string;
        }>;
        /**
         * 最慢的几个调用（u35）—— 回答「这一轮到底卡在哪」。
         *
         * 为什么不复用 `recent` 让人自己看：真机一轮里 `diy2.db` 就有 42 条，
         * 加上 step / llm / tool / rpc 是几十上百条 —— 在几十条里用眼睛找最慢的那几个，
         * 正是观测该替人做的事。
         */
        slow: (req: { input: { home?: string; 'turn-id'?: string; limit?: number } }) => Promise<{
            ok: boolean;
            port: number | null;
            /** 这一轮 / 这批 span 的总时长（排占比用） */
            totalMs: number;
            calls: readonly SlowCall[];
            error?: string;
        }>;
        'sync-models': (req: { input: { home?: string; 'dry-run'?: boolean } }) => Promise<{
            scanned: number;
            pushed: number;
            skipped: number;
            ok: boolean;
            verdict: string;
            problems?: readonly string[];
        }>;
        probe: (req: { input: { home?: string } }) => Promise<{
            endpoint: string;
            auth: string;
            status?: number;
            verdict: string;
            detail?: string;
        }>;
        replay: (req: { input: { home?: string; endpoint?: string } }) => Promise<{
            sent: number;
            kept: number;
            bytes: number;
            error: string | null;
        }>;
    };
} {
    return {
        traces: {
            status: ({ input }) => statusOf(input.home),
            inspect: async ({ input }) =>
                inspectTurn({
                    home: homeOf(input.home),
                    turnId: input.turnId,
                    ...(input.botId === undefined ? {} : { botId: input.botId }),
                }),
            show: async ({ input }) =>
                readTurnContent({
                    home: homeOf(input.home),
                    turnId: input.turnId,
                    ...(input.seq === undefined ? {} : { seq: input.seq }),
                }),
            async recent({ input }) {
                const home = homeOf(input.home);
                // 端口从 `app.port` 读（实例自己写的）；读不到说明它没在跑
                let port: number | null = null;
                try {
                    const raw = readFileSync(join(home, 'app.port'), 'utf8').trim();
                    const parsed = Number.parseInt(raw, 10);
                    if (!Number.isNaN(parsed) && parsed > 0) port = parsed;
                } catch {
                    return {
                        ok: false,
                        port: null,
                        stats: null,
                        spans: [],
                        error: `${home}/app.port 读不到 —— 实例没在跑？`,
                    };
                }
                const query = new URLSearchParams();
                query.set('limit', String(input.limit ?? 20));
                if (input['trace-id'] !== undefined) query.set('trace_id', input['trace-id']);
                if (input['turn-id'] !== undefined) query.set('turn_id', input['turn-id']);
                try {
                    const res = await fetch(`http://127.0.0.1:${String(port)}/api/traces/recent?${query.toString()}`, {
                        signal: AbortSignal.timeout(5_000),
                    });
                    if (!res.ok) {
                        return { ok: false, port, stats: null, spans: [], error: `HTTP ${String(res.status)}` };
                    }
                    const body = (await res.json()) as { stats?: unknown; spans?: [] };
                    return { ok: true, port, stats: body.stats ?? null, spans: body.spans ?? [] };
                } catch (error) {
                    return { ok: false, port, stats: null, spans: [], error: String(error) };
                }
            },
            async slow({ input }) {
                const home = homeOf(input.home);
                const recent = await tracesHandlers().traces.recent({
                    input: {
                        home,
                        limit: 1_000,
                        ...(input['turn-id'] === undefined ? {} : { 'turn-id': input['turn-id'] }),
                    },
                });
                if (!recent.ok) {
                    return {
                        ok: false,
                        port: recent.port,
                        totalMs: 0,
                        calls: [],
                        error: recent.error ?? '读不到 span',
                    };
                }
                const ranked = rankSlowCalls(recent.spans);
                return {
                    ok: true,
                    port: recent.port,
                    totalMs: ranked.totalMs,
                    calls: input.limit === undefined ? ranked.calls : ranked.calls.slice(0, Math.max(1, input.limit)),
                };
            },
            async 'sync-models'({ input }) {
                const home = homeOf(input.home);
                const creds = langfuseCredsOf(home, process.env);
                if (creds === undefined) {
                    return {
                        scanned: 0,
                        pushed: 0,
                        skipped: 0,
                        ok: false,
                        verdict: '没配 Langfuse 凭证（`<home>/langfuse.json` 或 LANGFUSE_* 都没有）—— 价格无处可推',
                    };
                }
                // 目录的 `modelId` 正好等于 span 上的 `gen_ai.request.model`
                // （实测 `deepseek/deepseek-v4.1-flash`）—— Langfuse 就是拿那个值来比的，
                // 所以这里不能用 `diy2.model.key`（那是 `gh@commandcode/…`，带账号前缀，匹配不上）
                const entries = loadCatalog(home);
                const defs = [];
                let skipped = 0;
                for (const entry of entries) {
                    const cost = entry.cost;
                    if (cost?.input === undefined || cost.output === undefined) {
                        skipped += 1;
                        continue;
                    }
                    defs.push(
                        langfuseModelDefOf({
                            modelKey: entry.modelId,
                            cost: { input: cost.input, output: cost.output },
                        }),
                    );
                }
                if (input['dry-run'] === true) {
                    return {
                        scanned: defs.length + skipped,
                        pushed: 0,
                        skipped,
                        ok: true,
                        verdict: `dry-run：会推 ${String(defs.length)} 个模型（示例 ${JSON.stringify(defs[0] ?? null)}）`,
                    };
                }
                const auth = resolveOtlpAuth({ home, env: process.env, signal: 'traces' });
                const { pushed, problems } = await pushLangfuseModels({
                    baseUrl: creds.base,
                    headers: auth.headers,
                    defs,
                });
                return {
                    scanned: defs.length + skipped,
                    pushed,
                    skipped,
                    ok: problems.length === 0,
                    verdict:
                        `推了 ${String(pushed)} 个模型的价目（跳过 ${String(skipped)} 个没价目的）` +
                        (problems.length === 0 ? '' : `；${String(problems.length)} 个失败`),
                    ...(problems.length === 0 ? {} : { problems: problems.slice(0, 5) }),
                };
            },
            async probe({ input }) {
                const home = homeOf(input.home);
                const endpoint = signalEndpointOf(process.env, 'traces', { home });
                if (endpoint === undefined) {
                    return {
                        endpoint: '',
                        auth: 'none',
                        verdict:
                            '没配外部出口：既没有 OTEL_EXPORTER_OTLP_ENDPOINT，也没有 LANGFUSE_PUBLIC_KEY / SECRET_KEY / BASE_URL，' +
                            `也没有 <home>/langfuse.json（缺省位置 ${join(home, 'langfuse.json')}）`,
                    };
                }
                const auth = resolveOtlpAuth({ home, env: process.env, signal: 'traces' });
                return probeOtlpEndpoint({ endpoint, headers: auth.headers, authSource: auth.source });
            },
            async replay({ input }) {
                const home = homeOf(input.home);
                const exports = otlpExportsOf({ home, env: process.env, signal: 'traces' });
                if (input.endpoint !== undefined) {
                    // 显式给一个端点：只补到那里（临时排障用），头仍按优先级链取
                    const auth = resolveOtlpAuth({ home, env: process.env, signal: 'traces' });
                    const result = await replaySpool(
                        join(home, 'log', 'trace', 'spool'),
                        (body) => sendTraceBatch(input.endpoint as string, auth.headers, body),
                        (message, detail) =>
                            process.stderr.write(`[traces] ${message} ${JSON.stringify(detail ?? {})}\n`),
                    );
                    return { ...result, error: result.error ?? null };
                }
                if (exports.length === 0) {
                    throw new Error(
                        '没有出口可补发：配 `OTEL_EXPORTER_OTLP_ENDPOINT` 或 `<home>/langfuse.json`（也可以用 --endpoint 显式给）',
                    );
                }
                // **每个出口补自己那一份**（`spool/<名字>/`）。一个后端恢复不该把别的
                // 后端的积压也发过来 —— 那会把「谁欠着」这件事弄混。
                let total = { sent: 0, kept: 0, bytes: 0 };
                const problems: string[] = [];
                for (const item of exports) {
                    const result = await replaySpool(
                        join(home, 'log', 'trace', 'spool', item.name),
                        (body) => sendTraceBatch(item.endpoint, item.headers, body),
                        (message, detail) =>
                            process.stderr.write(`[traces/${item.name}] ${message} ${JSON.stringify(detail ?? {})}\n`),
                    );
                    total = {
                        sent: total.sent + result.sent,
                        kept: total.kept + result.kept,
                        bytes: total.bytes + result.bytes,
                    };
                    if (result.error !== undefined) problems.push(`${item.name}: ${result.error}`);
                }
                return { ...total, error: problems.length === 0 ? null : problems.join('; ') };
            },
        },
    };
}

/** 一条「慢调用」（u35）：横跨 RPC / 工具 / DB / LLM，形状统一才好混排 */
export interface SlowCall {
    readonly name: string;
    /** 给人看的类别：`模型请求` / `工具 bash` / `DB select` / `RPC flow.status` / … */
    readonly label: string;
    readonly durationMs: number;
    /** 占总时长的百分比（0~100，一位小数） */
    readonly share: number;
}

/**
 * span 列表 → 按耗时降序的调用清单。
 *
 * 三个决定（都是踩过才知道的）：
 *
 * 1. **按「最外层」取值，不把父子都算一遍**。`diy2.turn` 包着 `diy2.step`，step 又包着
 *    llm / tool / db —— 全部参与排序的话，同一个耗时会在三行里各出现一次，占比加起来
 *    超过 100%。所以这里**只排叶子**（没有子 span 的那些）与它上层里「有独立语义」的那层：
 *    实际做法是先排除 `diy2.turn` / `diy2.step` 这两个**纯容器**。
 * 2. **`diy2.db` 会很多**（真机一轮 42 条），所以按 `名字 + 种类` 聚合：人问的是
 *    「DB 查询花了多少」，不是「第 17 条 select 花了 0ms」。
 * 3. 总时长取 `diy2.turn` 的；没有 turn（比如只看 rpc）就用最慢那条的耗时当分母，
 *    免得占比算成一片 0。
 */
export function rankSlowCalls(
    spans: readonly {
        name: string;
        duration_ms?: number;
        trace_id: string;
        attrs?: Record<string, unknown>;
    }[],
): { totalMs: number; calls: SlowCall[] } {
    const turnSpans = spans.filter((span) => span.name === 'diy2.turn');
    const totalMs = Math.max(
        turnSpans.reduce((sum, span) => sum + (span.duration_ms ?? 0), 0),
        0,
    );

    // 聚合键：DB 按种类合（42 条 select 合成一条），其余一 span 一条
    const buckets = new Map<string, { label: string; ms: number; count: number }>();
    for (const span of spans) {
        // 纯容器：它们的耗时 = 里面那些之和，单独排会把占比算重复
        if (span.name === 'diy2.turn' || span.name === 'diy2.step') continue;
        const ms = span.duration_ms ?? 0;
        const { key, label } = labelOf(span.name, span.attrs);
        const bucket = buckets.get(key);
        if (bucket === undefined) buckets.set(key, { label, ms, count: 1 });
        else {
            bucket.ms += ms;
            bucket.count += 1;
        }
    }

    const denominator = totalMs > 0 ? totalMs : Math.max(0, ...[...buckets.values()].map((bucket) => bucket.ms));
    const calls = [...buckets.entries()]
        .map(([key, bucket]) => ({
            name: key,
            label: bucket.count > 1 ? `${bucket.label} ×${String(bucket.count)}` : bucket.label,
            durationMs: bucket.ms,
            share: denominator === 0 ? 0 : Math.round((bucket.ms / denominator) * 1000) / 10,
        }))
        .sort((a, b) => b.durationMs - a.durationMs);
    return { totalMs: denominator, calls };
}

/** span 名 + 属性 → (聚合键, 人话标签) */
function labelOf(name: string, attrs: Record<string, unknown> | undefined): { key: string; label: string } {
    if (name === 'diy2.db') {
        const kind = typeof attrs?.['diy2.db.kind'] === 'string' ? attrs['diy2.db.kind'] : 'other';
        return { key: `diy2.db:${kind}`, label: `DB ${kind}` };
    }
    if (name.startsWith('diy2.tool.')) {
        const tool = name.slice('diy2.tool.'.length);
        return { key: name, label: `工具 ${tool}` };
    }
    if (name === 'diy2.llm.request') return { key: name, label: '模型请求' };
    if (name === 'diy2.compact') return { key: name, label: '压缩' };
    if (name === 'diy2.rpc') {
        const method = typeof attrs?.['diy2.rpc.method'] === 'string' ? attrs['diy2.rpc.method'] : name;
        return { key: `diy2.rpc:${method}`, label: `RPC ${method}` };
    }
    return { key: name, label: name };
}

/** `slow` 命令的给人看的输出 */
export function renderSlow(result: { totalMs: number; calls: readonly SlowCall[] }): string {
    if (result.calls.length === 0) return '没有 span —— 这一轮还没跑过任何东西（或内存环已滑过）。';
    const lines = [`总时长 ${(result.totalMs / 1000).toFixed(2)}s（占比按它算）`, ''];
    for (const call of result.calls) {
        const ms = call.durationMs >= 1000 ? `${(call.durationMs / 1000).toFixed(2)}s` : `${String(call.durationMs)}ms`;
        lines.push(`  ${String(call.share).padStart(5)}%  ${ms.padStart(8)}  ${call.label}`);
    }
    return lines.join('\n');
}

/** 命令行的默认输出：一行摘要 + 可选的逐条（`--json` 时不用它） */
export function renderInspect(report: InspectReport, options: { full?: boolean } = {}): string {
    const lines: string[] = [
        `轮次 ${report.turnId} · ${String(report.requests.length)} 次请求 · 正文来源 ${report.contentSource}`,
    ];
    if (report.note !== undefined) lines.push(`⚠ ${report.note}`);
    // 上下文树（u23）：**估算**的 token 分段，与上面的真实字节分开说 ——
    // 混成一个「大小」正是 `context-tree.ts` 头注里警告的那种误读
    if (report.treeNote !== undefined) lines.push('', `⚠ ${report.treeNote}`);
    if (report.tree !== undefined) {
        lines.push(
            '',
            '上下文分段（**估算**，与压缩判据同一口径）',
            '  ⚠ 这里算的是 **system + 历史消息**；**tools 不在其中**（工具定义是静态的，',
            '    不随对话涨）。所以这个数会比上面那行「合计」小，不是矛盾，是两个口径。',
            `  单次请求约 ${String(report.tree.perRequestEstimatedTokens)} tok：`,
        );
        for (const segment of report.tree.segments) {
            const share =
                report.tree.perRequestEstimatedTokens === 0
                    ? 0
                    : Math.round((segment.tokens / report.tree.perRequestEstimatedTokens) * 100);
            lines.push(
                `  ${String(share).padStart(3)}%  ${String(segment.tokens).padStart(7)} tok  ${segment.label}` +
                    (segment.entries === undefined ? '' : `（${String(segment.entries)} 条）`),
            );
            // 历史按轮拆：只列最大的 5 轮（全列出来没人读）
            const children = [...(segment.children ?? [])].sort((a, b) => b.tokens - a.tokens).slice(0, 5);
            for (const child of children) {
                const childShare =
                    report.tree.perRequestEstimatedTokens === 0
                        ? 0
                        : Math.round((child.tokens / report.tree.perRequestEstimatedTokens) * 100);
                lines.push(
                    `         ${String(childShare).padStart(3)}%  ${String(child.tokens).padStart(7)} tok    ${child.label}`,
                );
            }
        }
    }
    for (const [index, request] of report.requests.entries()) {
        lines.push('', `#${String(index + 1)} ${describeRequest(request)}`);
        const delta = report.deltas[index];
        if (delta !== undefined) lines.push(...deltaLines(delta, options.full === true));
        if (request.systemChunks !== undefined) {
            lines.push('  system 分节（字节 / 首句）：');
            for (const chunk of request.systemChunks) {
                lines.push(`    ${String(chunk.bytes).padStart(7)}  ${chunk.label}`);
            }
        }
        if (request.tools !== undefined) {
            lines.push(
                `  tools（${String(request.tools.length)} 个）：${request.tools.map((tool) => tool.name).join(', ')}`,
            );
        }
        lines.push(`  messages（${String(request.messages.length)} 条）：`);
        for (const message of request.messages) {
            // 「调工具那一步」的正文是空的（全是 tool_call part）—— 只打 content 会变成一行空白。
            // 把工具调用与思维链接在后面，人才能看出「这一条到底做了什么」。
            const extras: string[] = [];
            if (message.toolCalls !== undefined) {
                extras.push(`→ ${message.toolCalls.map((call) => `${call.name}(${call.arguments ?? ''})`).join(', ')}`);
            }
            if (message.reasoning !== undefined) extras.push(`💭 ${message.reasoning.split('\n')[0] ?? ''}`);
            const body =
                options.full === true
                    ? (message.content ?? message.preview ?? '')
                    : (message.preview ?? firstLine(message.content));
            const text = [...extras, body].filter((piece) => piece !== '').join('  ');
            lines.push(
                `    ${String(message.bytes).padStart(7)}  ${message.role.padEnd(9)} ${(options.full === true ? text : text.slice(0, 160)).replace(/\n/g, ' ⏎ ')}`,
            );
        }
    }
    return lines.join('\n');
}

/** 逐步增量那几行（u37）：一句话 + 逐条，最多列 20 条 */
function deltaLines(delta: RequestDelta, full: boolean): string[] {
    // 初始请求没有「上一步」，只报它带上了什么（system 各节 / 工具 / 首条输入）
    const lines: string[] = [
        delta.initial === true
            ? `  ${delta.summary}`
            : `  相对 #${delta.comparedTo === undefined ? '—' : String(delta.comparedTo)}：${delta.summary}`,
    ];
    if (delta.rewritten) {
        lines.push('    （历史被整体重写 —— 压缩之后逐条对齐不可靠，只给计数）');
    } else {
        const shown = delta.items.slice(0, 20);
        for (const item of shown) {
            const sign = item.change === 'added' ? '+' : item.change === 'removed' ? '−' : '~';
            const text = (item.preview ?? '').replace(/\s+/g, ' ');
            lines.push(
                `    ${sign} ${item.role.padEnd(9)} #${String(item.index).padStart(4)} ` +
                    `${String(item.deltaBytes >= 0 ? '+' : '−') + String(Math.abs(item.deltaBytes))}B  ` +
                    (full ? text : text.slice(0, 100)) +
                    (item.change === 'modified' && item.before !== undefined && full ? `\n      ← ${item.before}` : ''),
            );
        }
        if (delta.items.length > shown.length) lines.push(`    …还有 ${String(delta.items.length - shown.length)} 条`);
    }
    for (const part of delta.systemItems ?? []) {
        const sign = part.change === 'added' ? '+' : part.change === 'removed' ? '−' : '~';
        lines.push(
            `    ${sign} system 节「${part.label}」${part.deltaBytes >= 0 ? '+' : '−'}${String(Math.abs(part.deltaBytes))}B`,
        );
    }
    for (const part of delta.toolItems ?? []) {
        const sign = part.change === 'added' ? '+' : part.change === 'removed' ? '−' : '~';
        lines.push(
            `    ${sign} 工具 ${part.label} ${part.deltaBytes >= 0 ? '+' : '−'}${String(Math.abs(part.deltaBytes))}B`,
        );
    }
    return lines;
}

function firstLine(text: string | undefined): string {
    if (text === undefined) return '(无正文)';
    const line = text.split('\n')[0] ?? '';
    return line.length > 0 ? line : text.slice(0, 120);
}
