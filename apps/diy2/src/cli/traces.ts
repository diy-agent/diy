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

import { join } from 'node:path';

import { z } from 'zod';
import { RpcSchema } from '@diy-agent/rpc';

import { describeRequest, inspectTurn, type InspectReport } from '../../server/inspect';
import { resolveOtlpAuth, signalEndpointOf } from '../../server/otlp';
import { listSpool, probeOtlpEndpoint, replaySpool, sendTraceBatch } from '../../server/spool';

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
                        home: z
                            .string()
                            .optional()
                            .cliOption({ placeholder: 'dir', desc: '数据根（缺省 ~/.diy2）' }),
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
                        home: z
                            .string()
                            .optional()
                            .cliOption({ placeholder: 'dir', desc: '数据根（缺省 ~/.diy2）' }),
                        turnId: z.string().cliOption({ desc: '轮次 id（turn-xxxx，房间消息里能看到）' }),
                        botId: z
                            .string()
                            .optional()
                            .cliOption({ placeholder: 'id', desc: '只看某个 bot（缺省 = 扫全部会话日志）' }),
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
                replay: RpcSchema.unary({
                    desc: '把 spool 里的批次按产生顺序补发；成功即删，失败留着下次再试（失败即停）',
                    input: {
                        home: z
                            .string()
                            .optional()
                            .cliOption({ placeholder: 'dir', desc: '数据根（缺省 ~/.diy2）' }),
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
    otlp: string | null;
    auth: string;
    spoolDir: string;
    pending: number;
    bytes: number;
}

async function statusOf(home: string | undefined): Promise<StatusResult> {
    const root = homeOf(home);
    const spoolDir = join(root, 'log', 'trace', 'spool');
    const batches = await listSpool(spoolDir);
    return {
        home: root,
        otlp: signalEndpointOf(process.env, 'traces', { home: root }) ?? null,
        auth: resolveOtlpAuth({ home: root, env: process.env, signal: 'traces' }).source,
        spoolDir,
        pending: batches.length,
        bytes: batches.reduce((sum, batch) => sum + batch.bytes, 0),
    };
}

/**
 * handlers（与 `usage` / `runs` 同一形状：schema 只声明**参数与回包**，逻辑在这里）。
 *
 * `inspect` 的回包就是 `InspectReport` 本身 —— 它已经是「给人看」的形状（`describeRequest`
 * 是同一份说法），UI / 命令都用它，不再各写一份。
 */
export function tracesHandlers(): {
    traces: {
        status: (req: { input: { home?: string } }) => Promise<StatusResult>;
        inspect: (req: { input: { home?: string; turnId: string; botId?: string } }) => Promise<InspectReport>;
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
                const endpoint = input.endpoint ?? signalEndpointOf(process.env, 'traces', { home: homeOf(input.home) });
                if (endpoint === undefined) {
                    throw new Error('没有出口可补发：设 OTEL_EXPORTER_OTLP_ENDPOINT（或用 --endpoint 显式给）');
                }
                const auth = resolveOtlpAuth({ home, env: process.env, signal: 'traces' });
                const result = await replaySpool(
                    join(home, 'log', 'trace', 'spool'),
                    (body) => sendTraceBatch(endpoint, auth.headers, body),
                    (message, detail) =>
                        process.stderr.write(`[traces] ${message} ${JSON.stringify(detail ?? {})}\n`),
                );
                return { ...result, error: result.error ?? null };
            },
        },
    };
}

/** 命令行的默认输出：一行摘要 + 可选的逐条（`--json` 时不用它） */
export function renderInspect(report: InspectReport, options: { full?: boolean } = {}): string {
    const lines: string[] = [`轮次 ${report.turnId} · ${String(report.requests.length)} 次请求 · 正文来源 ${report.contentSource}`];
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
            const share = report.tree.perRequestEstimatedTokens === 0
                ? 0
                : Math.round((segment.tokens / report.tree.perRequestEstimatedTokens) * 100);
            lines.push(
                `  ${String(share).padStart(3)}%  ${String(segment.tokens).padStart(7)} tok  ${segment.label}` +
                    (segment.entries === undefined ? '' : `（${String(segment.entries)} 条）`),
            );
            // 历史按轮拆：只列最大的 5 轮（全列出来没人读）
            const children = [...(segment.children ?? [])].sort((a, b) => b.tokens - a.tokens).slice(0, 5);
            for (const child of children) {
                const childShare = report.tree.perRequestEstimatedTokens === 0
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
        if (request.systemChunks !== undefined) {
            lines.push('  system 分节（字节 / 首句）：');
            for (const chunk of request.systemChunks) {
                lines.push(`    ${String(chunk.bytes).padStart(7)}  ${chunk.label}`);
            }
        }
        if (request.tools !== undefined) {
            lines.push(`  tools（${String(request.tools.length)} 个）：${request.tools.map((tool) => tool.name).join(', ')}`);
        }
        lines.push(`  messages（${String(request.messages.length)} 条）：`);
        for (const message of request.messages) {
            const text = options.full === true ? (message.content ?? message.preview ?? '') : (message.preview ?? firstLine(message.content));
            lines.push(`    ${String(message.bytes).padStart(7)}  ${message.role.padEnd(9)} ${text.replace(/\n/g, ' ⏎ ').slice(0, options.full === true ? 100_000 : 160)}`);
        }
    }
    return lines.join('\n');
}

function firstLine(text: string | undefined): string {
    if (text === undefined) return '(无正文)';
    const line = text.split('\n')[0] ?? '';
    return line.length > 0 ? line : text.slice(0, 120);
}
