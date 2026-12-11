// src/cli/ops.ts —— 「这台实例现在健不健康、慢在哪」的命令行入口（u56）。
//
// 给谁用：**bot 自己**。房间里的 agent 想知道“是不是我这一轮把实例拖慢了”时，
// 跑一句 `diy2 ops health` 就能拿到结论 + 最慢的几项，不用人去读仪表盘。
//
// 两段口径：
//   · 实例在跑 → 走 `GET /api/health`（那里能拿到事件循环延迟、RSS、内存 span 环里的最慢项）；
//   · 实例没跑 → 退化成只报**数据体积**（footprint 只读文件系统，`diy2 stop` 之后照样能用）。
//
// 为什么不自己算 lag：事件循环延迟只有进程内测得到；命令行里算出来的只是「命令行自己」。

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { z } from 'zod';
import { RpcSchema } from '@diy-agent/rpc';

import { footprintOf, healthLine, healthOf, type HealthReport } from '../../server/health';

function homeOf(home: string | undefined): string {
    const explicit = home?.trim();
    if (explicit !== undefined && explicit !== '') return explicit;
    return join(process.env['HOME'] ?? process.env['USERPROFILE'] ?? '.', '.diy2');
}

export const opsApi = RpcSchema.group({
    children: {
        ops: RpcSchema.group({
            desc: '运维读数：这台实例健不健康、慢在哪（数据体积 / 事件循环延迟 / 最慢的几项）',
            children: {
                health: RpcSchema.unary({
                    desc:
                        '一句话结论 + 逐条 findings + 最慢的几项。' +
                        '\n\n实例没在跑时退化成只报数据体积（`<home>` 下 sessions / trace / request / profile 各多大）。',
                    input: {
                        home: z.string().optional().cliOption({ placeholder: 'dir', desc: '数据根（缺省 ~/.diy2）' }),
                        port: z
                            .number()
                            .optional()
                            .cliOption({ desc: '实例端口（缺省读 <home>/app.port；给 0 则只读本地体积）' }),
                    },
                    output: z.object({
                        ok: z.boolean(),
                        port: z.number().nullable(),
                        verdict: z.string(),
                        /** 一句话（直接能念给人听） */
                        line: z.string(),
                        /** 实例在跑时是完整报告；没跑时只有 data 部分 */
                        report: z.unknown().nullable(),
                        error: z.string().optional(),
                    }),
                }),
            },
        }),
    },
});

/** 只要 volume 的那份报告（实例没跑时的兜底） */
function localReport(home: string): HealthReport {
    return healthOf({ footprint: footprintOf(home, { refresh: true }) });
}

export function opsHandlers(): {
    ops: {
        health: (req: { input: { home?: string; port?: number } }) => Promise<{
            ok: boolean;
            port: number | null;
            verdict: string;
            line: string;
            report: unknown;
            error?: string;
        }>;
    };
} {
    return {
        ops: {
            async health({ input }) {
                const home = homeOf(input.home);
                // `--port 0` = 明确要「只读本地体积」
                if (input.port === 0) {
                    const report = localReport(home);
                    return { ok: true, port: null, verdict: report.verdict, line: healthLine(report), report };
                }
                let port: number | null = input.port ?? null;
                if (port === null) {
                    try {
                        const parsed = Number.parseInt(readFileSync(join(home, 'app.port'), 'utf8').trim(), 10);
                        if (!Number.isNaN(parsed) && parsed > 0) port = parsed;
                    } catch {
                        port = null;
                    }
                }
                if (port === null) {
                    const report = localReport(home);
                    return {
                        ok: false,
                        port: null,
                        verdict: report.verdict,
                        line: `${healthLine(report)}｜实例没在跑（只报了体积；要看延迟加 --port）`,
                        report,
                        error: `${home}/app.port 读不到 —— 实例没在跑？`,
                    };
                }
                try {
                    const res = await fetch(`http://127.0.0.1:${String(port)}/api/health`, {
                        signal: AbortSignal.timeout(5_000),
                    });
                    if (!res.ok) {
                        return {
                            ok: false,
                            port,
                            verdict: 'unknown',
                            line: `HTTP ${String(res.status)}`,
                            report: null,
                            error: `HTTP ${String(res.status)}`,
                        };
                    }
                    const report = (await res.json()) as HealthReport;
                    return { ok: true, port, verdict: report.verdict, line: healthLine(report), report };
                } catch (error) {
                    return {
                        ok: false,
                        port,
                        verdict: 'unknown',
                        line: String(error),
                        report: null,
                        error: String(error),
                    };
                }
            },
        },
    };
}
