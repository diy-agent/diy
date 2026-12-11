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
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { z } from 'zod';
import { RpcSchema } from '@diy-agent/rpc';

import { footprintOf, healthLine, healthOf, type HealthReport } from '../../server/health';
import { restartStats } from '../../server/boot-history';

const execFileAsync = promisify(execFile);

/**
 * launchctl 的 user domain 输出 → 跟 diy2 沾边的 label（纯函数，便于单测）。
 *
 * 为什么要扫：2026-12-12 的重启风暴就是 `launchctl submit -l diy2-restart-once` 造成的 ——
 * submit 的 job 默认 **keepalive**，于是「延迟重启一次」变成每 21 秒一轮。
 * 这里是**只读线索**：列出 label 与拆掉它的命令，不替人执行（可能有人真在用它做守护）。
 */
export function suspectsFromLaunchctl(text: string): string[] {
    const out = new Set<string>();
    for (const line of text.split('\n')) {
        // services 段的一行，状态列会长成 `0` / `-` / `M D` / `M` / `A` 等：
        //   `<pid|-> <status...> <label>`（pid 那列也可能是 `0x…` 的十六进制）
        // 所以不按列位置切，而是「首列像 pid，末列就是 label」。
        const parts = line.trim().split(/\s+/);
        if (parts.length < 3) continue;
        if (!/^(?:-|\d+|0x[0-9a-f]+)$/i.test(parts[0]!)) continue;
        const label = parts[parts.length - 1]!;
        if (!/diy2/i.test(label)) continue;
        out.add(label);
    }
    return [...out].sort();
}

/** 读本机 launchd（仅 macOS；失败 / 非 macOS → 空表，ops 不许因为外部命令挂掉） */
export async function listLaunchdSuspects(): Promise<string[]> {
    if (process.platform !== 'darwin') return [];
    try {
        const { stdout } = await execFileAsync('launchctl', ['print', `gui/${String(process.getuid?.() ?? 0)}`], {
            timeout: 1500,
            encoding: 'utf8',
        });
        return suspectsFromLaunchctl(stdout);
    } catch {
        return [];
    }
}

/** 启动史的「最近 N 分钟几次」（实例没在跑时也有用：文件在数据根里） */
async function bootNote(home: string): Promise<string> {
    const stats = await restartStats(home);
    if (stats.count < 2) return '';
    const minutes = Math.round(stats.windowMs / 60_000);
    return `｜最近 ${String(minutes)} 分钟启动 ${String(stats.count)} 次`;
}

function suspectNote(suspects: readonly string[]): string {
    if (suspects.length === 0) return '';
    return (
        `｜外部托管可疑：${suspects.join('、')}` +
        `（launchctl submit 的 job 默认 keepalive，会每轮重启；确认是临时重启就 launchctl remove <label>）`
    );
}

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
                        /** 本机侧线索：macOS 上 label 里带 diy2 的 launchd job（只读、不代拆） */
                        host: z.object({ launchd: z.array(z.string()) }).optional(),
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
            /** 本机侧线索（不是实例自报）：macOS 上跟 diy2 沾边的 launchd label */
            host?: { launchd: string[] } | undefined;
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
                    const suspects = await listLaunchdSuspects();
                    return {
                        ok: true,
                        port: null,
                        verdict: report.verdict,
                        line: `${healthLine(report)}${await bootNote(home)}${suspectNote(suspects)}`,
                        report,
                        ...(suspects.length === 0 ? {} : { host: { launchd: suspects } }),
                    };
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
                    const suspects = await listLaunchdSuspects();
                    return {
                        ok: false,
                        port: null,
                        verdict: report.verdict,
                        line:
                            `${healthLine(report)}${await bootNote(home)}｜实例没在跑（只报了体积；要看延迟加 --port）` +
                            suspectNote(suspects),
                        report,
                        error: `${home}/app.port 读不到 —— 实例没在跑？`,
                        ...(suspects.length === 0 ? {} : { host: { launchd: suspects } }),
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
                    // 实例自报的 restarts 在 report 里；本机侧还要一条：是谁在托管它
                    const suspects = await listLaunchdSuspects();
                    return {
                        ok: true,
                        port,
                        verdict: report.verdict,
                        line: `${healthLine(report)}${suspectNote(suspects)}`,
                        report,
                        ...(suspects.length === 0 ? {} : { host: { launchd: suspects } }),
                    };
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
