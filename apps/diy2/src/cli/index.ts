// src/cli/index.ts —— diy2 的命令行（全部命令都在这里，包括 `web` 的进程生命周期）。
//
// 为什么用 RPC 的 CLI 能力而不是手写 switch：
//   · 命令树 / help / `--json` / 退出码从 zod 声明**生成**，与将来的远端域同一套；
//   · 本地命令用 **mem 传输**（`CliApp.inProcess`）：不起服务、不开端口，
//     域定义与 handlers 就是普通函数 —— 既是 CLI，也是单测入口；
//   · 以后需要实例的域（agent / chat / task …）换成 http/ws 传输即可，命令层不动。
//
// `bin/diy2` 只做三件事：找到这个产物、清掉继承来的 `DIY2_*`、把 argv 原样交过来。
// 参数声明在 ./options（一份形状三处消费），裁决在 server/config.ts —— bin 里不再有解析器。

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { z } from 'zod';
import '@diy-agent/rpc'; // .cliOption 的 zod 扩展（副作用补丁）
import { CliApp } from '@diy-agent/rpc/cli';

import { findAppRoot } from '../../server/config';
import { instanceApi, instanceHandlers } from './instance';
import { factsApi, factsHandlers } from './facts';
import { docsApi, docsHandlers } from './docs';
import { runsApi, runsHandlers } from './runs';
import { sessionsApi, sessionsHandlers } from './sessions';
import { usageApi, usageHandlers } from './usage';
import { opsApi, opsHandlers } from './ops';
import { servicesApi, servicesHandlers } from './services';
import { renderInspect, renderSlow, renderTurnContent, tracesApi, tracesHandlers } from './traces';

/** 全局选项（只在 CLI 进程里消费；与 diy-app 的 `--json` 同形） */
const globalOptions = z.object({
    json: z.boolean().default(false).cliOption({ short: 'j', desc: '以 JSON 输出（脚本消费）' }),
});

const moduleDir = import.meta.dirname;

/**
 * 版本号从 package.json 读（不再由 bin 塞进 `DIY2_CLI_VERSION` 环境变量）：
 * 产物在 `<appRoot>/build/prod/cli/`，向上找 appRoot 与发布形态/仓库形态都成立。
 */
const version = await (async (): Promise<string> => {
    const appRoot = await findAppRoot(moduleDir);
    if (appRoot === undefined) return '';
    try {
        const pkg = JSON.parse(await readFile(join(appRoot, 'package.json'), 'utf8')) as { version?: string };
        return pkg.version ?? '';
    } catch {
        return '';
    }
})();

const argv = process.argv.slice(2);

const cli = CliApp.inProcess({
    name: 'diy2',
    version,
    scopes: [
        { prefix: 'diy2', api: instanceApi, handlers: instanceHandlers({ moduleDir }) },
        { prefix: 'diy2', api: factsApi, handlers: factsHandlers() },
        { prefix: 'diy2', api: docsApi, handlers: docsHandlers() },
        { prefix: 'diy2', api: runsApi, handlers: runsHandlers() },
        { prefix: 'diy2', api: usageApi, handlers: usageHandlers() },
        { prefix: 'diy2', api: sessionsApi, handlers: sessionsHandlers() },
        // 只是本机文件与环境裁决（不连实例）：所以 handlers 直接内联，不走实例域
        { prefix: 'diy2', api: tracesApi, handlers: tracesHandlers() },
        { prefix: 'diy2', api: opsApi, handlers: opsHandlers() },
        // 受管外部服务（##63）：不连实例，直接读设备目录 + 收发信号
        { prefix: 'diy2', api: servicesApi, handlers: servicesHandlers() },
    ],
    // `instance` 摊平（`diy2 list` / `diy2 web` / `diy2 stop`）；其余域保留域层（`diy2 facts brief` / `diy2 sessions prune`），
    // 免得它们与实例命令抢顶层、也免得和将来的域撞名。
    // ⚠️ **新加一个域时这里必须补 `!<域>`**：漏了它就被埋在 `instance` 下面、顶层的
    // `diy2 <域> …` 直接报 Unknown command（`sessions` 2026-12-12 就是这么漏的 ——
    // u258 交付了 `diy2 sessions prune`，但交付时没跑过这个入口）。
    cliRootPath: ['instance', '!facts', '!docs', '!runs', '!usage', '!sessions', '!traces', '!ops', '!service'],
    globalOptions,
    cwd: process.cwd(),
});

const { code, out, err } = await cli.run(argv);
// 有些命令的回包是**给人看的**（不是给脚本消费的），默认的 `JSON.stringify(result, null, 2)`
// 会把「这一轮发了什么」打成 19 万字节的花括号。命令层补一次改写：命令树 / 参数 / 退出码
// 仍由 RPC 生成，只有「怎么打印」在这一层 —— 不去改 RPC 的通用输出契约。
const rendered = renderHumanOutput(argv, out);
for (const line of rendered) console.log(line);
for (const line of err) console.error(line);
cli.dispose();
process.exit(code);

/**
 * 少数命令的人类可读输出。
 *
 * 判据：**只有**在没给 `--json` / `-j` 时才改写 —— 脚本消费要的永远是机器形状，
 * 那一份原样不动（`JSON.stringify` 产出的单行）。
 */
function renderHumanOutput(argv: readonly string[], out: string[]): string[] {
    if (argv.includes('--json') || argv.includes('-j')) return out;
    // `ops health`：人要看的是「一句话结论 + 需要动的几条」，不是三屏 JSON
    if (argv[0] === 'ops' && argv[1] === 'health' && out.length > 0) {
        let report: unknown;
        try {
            report = JSON.parse(out.join('\n'));
        } catch {
            return out;
        }
        if (typeof report !== 'object' || report === null) return out;
        const health = report as {
            ok?: boolean;
            line?: string;
            error?: string;
            report?: { checks?: readonly { level: string; what: string; detail: string; hint?: string }[] };
        };
        const lines: string[] = [health.line ?? '（没有结论）'];
        for (const check of health.report?.checks ?? []) {
            if (check.level === 'ok') continue;
            lines.push(`  [${check.level}] ${check.what}: ${check.detail}`);
            if (check.hint !== undefined) lines.push(`         → ${check.hint}`);
        }
        if (health.ok === false && health.error !== undefined) lines.push(`  （${health.error}）`);
        return lines;
    }
    const isTraces = argv[0] === 'traces';
    const sub = isTraces ? argv[1] : undefined;
    if ((sub !== 'inspect' && sub !== 'slow' && sub !== 'show') || out.length === 0) return out;
    let report: unknown;
    try {
        report = JSON.parse(out.join('\n'));
    } catch {
        return out;
    }
    // `show`：一轮正文的骨架（u76）—— 人要看的是每步多少字节、三段占比、这一步变了没
    if (sub === 'show') {
        const shown = report as Parameters<typeof renderTurnContent>[0];
        if (typeof shown !== 'object' || shown === null || !Array.isArray(shown.steps)) return out;
        return renderTurnContent(shown);
    }
    // `slow`：按耗时排序的清单（u35）—— 人要看的是排名，不是原始 JSON
    if (sub === 'slow') {
        if (typeof report !== 'object' || report === null) return out;
        const slow = report as { ok?: boolean; error?: string; totalMs?: number; calls?: [] };
        if (slow.ok === false) return [`读不到 span：${slow.error ?? '未知原因'}`];
        if (!Array.isArray(slow.calls)) return out;
        return [
            renderSlow({ totalMs: slow.totalMs ?? 0, calls: slow.calls }),
        ];
    }
    // 回包就是结果本身（`CliApp.inProcess` 走 `JSON.stringify(result)`，不套 `{ok,data}` ——
    // 那个壳只在 `--json` 分支里才有）
    if (typeof report !== 'object' || report === null) return out;
    const report0 = report as Parameters<typeof renderInspect>[0];
    if (!Array.isArray(report0.requests)) return out;
    return [renderInspect(report0)];
}
