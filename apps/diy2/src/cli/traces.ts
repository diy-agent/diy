// src/cli/traces.ts —— 调用链的**运维命令**：看出口状态、把离线留下的批次补发出去。
//
// 为什么要有（u4）：装配层在启动时会自动补一次，但人还需要两个动作 ——
//   · `status`：现在推不推、推到哪、盘上还欠多少（「有没有在上行」不该靠猜）
//   · `replay`：不重启进程也能补（后端刚恢复，而实例已经跑了几小时）
//
// 与实例无关（不改库、不连实例）：它只读 `<home>/log/trace/` 与同样的环境裁决
// （`signalEndpointOf` / `resolveOtlpAuth`，与 `server/trace.ts` 共用一处）——
// 所以 `diy2 stop` 之后照样能补发。

import { join } from 'node:path';

import { z } from 'zod';
import { RpcSchema } from '@diy-agent/rpc';

import { resolveOtlpAuth, signalEndpointOf } from '../../server/otlp';
import { listSpool, replaySpool, sendTraceBatch } from '../../server/spool';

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
                'diy2 的调用链出口：看状态 / 把离线留下的批次补发出去。' +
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

/**
 * handlers（与 `usage` / `runs` 同一形状：schema 只声明**参数与回包**，逻辑在这里）。
 *
 * 不连实例、不改库：只读 `<home>/log/trace/` 与同样的环境裁决 —— 所以 `diy2 stop` 之后照样能补。
 */
export function tracesHandlers(): {
    traces: {
        status: (req: { input: { home?: string } }) => Promise<{
            home: string;
            otlp: string | null;
            auth: string;
            spoolDir: string;
            pending: number;
            bytes: number;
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
            async status({ input }) {
                const home = homeOf(input.home);
                const otlp = signalEndpointOf(process.env, 'traces') ?? null;
                const auth = resolveOtlpAuth({ home, env: process.env, signal: 'traces' });
                const spoolDir = join(home, 'log', 'trace', 'spool');
                const batches = await listSpool(spoolDir);
                return {
                    home,
                    otlp,
                    auth: auth.source,
                    spoolDir,
                    pending: batches.length,
                    bytes: batches.reduce((sum, batch) => sum + batch.bytes, 0),
                };
            },
            async replay({ input }) {
                const home = homeOf(input.home);
                const endpoint = input.endpoint ?? signalEndpointOf(process.env, 'traces');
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
