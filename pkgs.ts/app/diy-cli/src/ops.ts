// src/cli/ops.ts —— 「这台实例现在健不健康、慢在哪」的命令行入口（u56）。
//
// 给谁用：**bot 自己**。房间里的 agent 想知道“是不是我这一轮把实例拖慢了”时，
// 跑一句 `diy ops health` 就能拿到结论 + 最慢的几项，不用人去读仪表盘。
//
// 两段口径：
//   · 实例在跑 → 走 `GET /api/health`（那里能拿到事件循环延迟、RSS、内存 span 环里的最慢项）；
//   · 实例没跑 → 退化成只报**数据体积**（footprint 只读文件系统，`diy stop` 之后照样能用）。
//
// 为什么不自己算 lag：事件循环延迟只有进程内测得到；命令行里算出来的只是「命令行自己」。

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { z } from 'zod';
import { os } from '@diy-agent/os';
import { RpcSchema } from '@diy-agent/rpc';

import { footprintOf, healthLine, healthOf, type HealthReport } from '@diy-agent/diy-observability';
import { restartStats } from '@diy-agent/diy-observability';

const execFileAsync = promisify(execFile);

/**
 * launchctl 的 user domain 输出 → 跟 diy 沾边的 label（纯函数，便于单测）。
 *
 * 为什么要扫：2026-12-12 的重启风暴就是 `launchctl submit -l diy-restart-once` 造成的 ——
 * submit 的 job 默认 **keepalive**，于是「延迟重启一次」变成每 21 秒一轮。
 * 这里是**只读线索**：列出 label 与拆掉它的命令，不替人执行（可能有人真在用它做守护）。
 */
export interface LaunchdSuspect {
    /** launchd 域：`gui/<uid>` 或 `user/<uid>`（ssh / 非 Aqua 会话里的 job 落在后者） */
    readonly domain: string;
    readonly label: string;
}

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
        if (!/diy/i.test(label)) continue;
        out.add(label);
    }
    return [...out].sort();
}

/**
 * 读本机 launchd（仅 macOS；失败 / 非 macOS → 空表，ops 不许因为外部命令挂掉）。
 *
 * 为什么要扫两个域：`launchctl submit` / 普通登录会话的 job 在 `gui/<uid>`；
 * 从 ssh 或非 Aqua 会话里提交的落在 `user/<uid>` —— 只扫一个域会漏，
 * 而漏掉的恰恰是最像「事故里那条」的用法。`system` 域要 root，这里不碰。
 */
export async function listLaunchdSuspects(): Promise<LaunchdSuspect[]> {
    if (!os.caps.launchd) return [];
    const uid = process.getuid?.() ?? 0;
    const out: LaunchdSuspect[] = [];
    for (const domain of [`gui/${String(uid)}`, `user/${String(uid)}`]) {
        try {
            const { stdout } = await execFileAsync('launchctl', ['print', domain], {
                timeout: 1_500,
                encoding: 'utf8',
            });
            for (const label of suspectsFromLaunchctl(stdout)) out.push({ domain, label });
        } catch {
            // 域不存在 / 没权限：跳过（另一个域照样扫）
        }
    }
    return out;
}

function suspectNote(suspects: readonly LaunchdSuspect[]): string {
    if (suspects.length === 0) return '';
    const list = suspects.map((item) => `${item.label}（${item.domain}）`).join('、');
    return `｜外部托管可疑：${list}（launchctl submit 的 job 默认 keepalive，会每轮重启；拆：launchctl bootout <domain>/<label>）`;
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
                        home: z
                            .string({ error: '数据根必传：--home <dir>（生产：~/.diy）' })
                            .min(1, '数据根不能为空：--home <dir>（生产：~/.diy）')
                            .cliOption({ placeholder: 'dir', desc: '数据根（**必传**：生产传 ~/.diy；核心没有缺省）' }),
                        port: z
                            .number()
                            .optional()
                            .cliOption({ desc: '实例端口（缺省读 <home>/app.port；给 0 则只读本地体积）' }),
                    },
                    output: z.object({
                        /** 实际查的数据根（`--home` 必传；回传让人 / 脚本看清楚查的是哪份） */
                        home: z.string(),
                        ok: z.boolean(),
                        port: z.number().nullable(),
                        verdict: z.string(),
                        /** 一句话（直接能念给人听） */
                        line: z.string(),
                        /** 实例在跑时是完整报告；没跑时只有 data 部分 */
                        report: z.unknown().nullable(),
                        error: z.string().optional(),
                        /** 本机侧线索：macOS 上 label 里带 diy 的 launchd job（只读、不代拆） */
                        host: z
                            .object({ launchd: z.array(z.object({ domain: z.string(), label: z.string() })) })
                            .optional(),
                    }),
                }),
            },
        }),
    },
});

/** 只要 volume 的那份报告（实例没跑时的兜底） */
/**
 * 只读本地的报告（实例没在跑 / `--port 0`）。
 *
 * 启动史也在这里算：否则实例挂掉时 `ops health --json` 会给出 `verdict: "ok"`，
 * 而同一句话里却写着「最近 10 分钟启动 12 次」—— 机器读的字段和人对不上。
 */
async function localReport(home: string): Promise<HealthReport> {
    return healthOf({
        footprint: footprintOf(home, { refresh: true }),
        restarts: await restartStats(home, Date.now()),
    });
}

export function opsHandlers(): {
    ops: {
        health: (req: { input: { home: string; port?: number } }) => Promise<{
            home: string;
            ok: boolean;
            port: number | null;
            verdict: string;
            line: string;
            report: unknown;
            error?: string;
            /** 本机侧线索（不是实例自报）：macOS 上跟 diy 沾边的 launchd job */
            host?: { launchd: { domain: string; label: string }[] } | undefined;
        }>;
    };
} {
    return {
        ops: {
            async health({ input }) {
                const home = input.home;
                // `--port 0` = 明确要「只读本地体积」
                if (input.port === 0) {
                    const report = await localReport(home);
                    const suspects = await listLaunchdSuspects();
                    return {
                        home,
                        ok: true,
                        port: null,
                        verdict: report.verdict,
                        line: `${healthLine(report)}${suspectNote(suspects)}`,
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
                    const report = await localReport(home);
                    const suspects = await listLaunchdSuspects();
                    return {
                        home,
                        ok: false,
                        port: null,
                        verdict: report.verdict,
                        line:
                            `${healthLine(report)}｜实例没在跑（只报了体积；要看延迟加 --port）` +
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
                            home,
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
                        home,
                        ok: true,
                        port,
                        verdict: report.verdict,
                        line: `${healthLine(report)}${suspectNote(suspects)}`,
                        report,
                        ...(suspects.length === 0 ? {} : { host: { launchd: suspects } }),
                    };
                } catch (error) {
                    return {
                        home,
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
