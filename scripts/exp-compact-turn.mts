#!/usr/bin/env node
/**
 * exp-compact-turn.mts —— 轮内压缩 vs 轮间压缩 实跑对照实验装置（#272 u7 / Work #315）
 *
 * 方案文档：docs/plans/2026-12-31-compact-turn-mode-experiment.md
 *
 * 做四件事（每次 run 一个全新的隔离数据根 + 全新工程目录，不碰任何老会话）：
 *   1. 建 `run/diy/exp-compact/<runId>/home`，从 ~/.diy/model 拷模型配置，写 `<home>/bot/compact/compact.yaml`
 *      （Work #334 起：ceilingRatio / foldToRatio 一对比例，triggerTokens 已删）
 *   2. resolveConfig({ overrides: { home, maxSteps } }) → createDiyApp（与 apps/diy/tests 同一入口）
 *   3. diy.projects.create（dir = 任务工程目录，modelKey 钉死）→ diy.chat.send → diy.wait.idle
 *      每轮结尾 checker 未过 → 轮间组直接调 diy.chat.compact（从零 / 不摘要）→ 再发「继续」
 *   4. 落 result.json（checker / 轮数 / 压缩事件按 reason 分 / 总 cost / 每步请求行）
 *
 * 用法（在仓根）：
 *   npx tsx scripts/exp-compact-turn.mts --group A --task mid-read --repeat 1 --dry
 *   npx tsx scripts/exp-compact-turn.mts --group A,B,C --task mid-read --repeat 2 --model <modelKey>
 *   npx tsx scripts/exp-compact-turn.mts --summarize run/diy/exp-compact
 *
 * 参数：
 *   --group A|B|C|A,B   组（可多个）：A=轮内护栏（低 ceilingRatio 一对比例 → 轮内折/换段）；
 *                       B=轮间压缩（同一对比例 + 每轮结束 directCompact）；C=无压缩对照（缺省比例）
 *   --task <name>       mid-read | file-hunt | code-fix | big-read（缺省 file-hunt）
 *   --repeat N          每格重复次数（缺省 1）
 *   --model <key>       模型 key（projects.create 的 modelKey；缺省用数据根的 defaultModel）
 *   --out <dir>         输出根（缺省 run/diy/exp-compact）
 *   --dry               只建数据根 + 工程目录 + 写 plan.json，不起实例、不花钱
 *   --max-turns N       每 run 最多续几轮「继续」（缺省 12）
 *   --turn-timeout-ms N 单轮 wait.idle 上限（缺省 900000 = 15 分钟）
 *   --ceiling R         覆盖组配置的 ceilingRatio（如 0.035；可选）
 *   --fold-to R         覆盖组配置的 foldToRatio（如 0.01；可选）
 *   --max-steps N       覆盖组配置的 maxSteps（可选）
 *   --summarize <dir>   只汇总（读该目录下所有 result.json）
 */

import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..');
const MODULE_DIR = join(REPO, 'apps', 'diy');

interface Group {
    name: 'A' | 'B' | 'C';
    maxSteps: number | undefined;
    /** Work #334 起：压缩配置是一对比例（W = 窗口预算 = 窗口 − limit.output） */
    ceilingRatio: number;
    foldToRatio: number;
    /** 轮间压缩：每轮结束（任务未完成）直接调 diy.chat.compact（从零：keepTurns 0 / 不摘要）再发「继续」 */
    directCompact?: boolean;
}

/** 垫一轮旧历史（prelude）：轮内水位折叠 / 轮间压缩都压得到它。 */
const PRELUDE_PROMPT =
    '背景信息（请记住）：本次会话的项目代号是 ZEBRA-42，负责人是阿黎。你不必做任何事，回复「收到」即可。';

/**
 * 一对比例按窗口预算算（Work #334）：W = 窗口 − limit.output
 * （deepseek-v4.1-flash-eco-1214：1,000,000 − 384,000 = 616,000）。
 * · ceilingRatio 0.035 → 轮首线 = W×0.035 = 21,560 tokens；
 * · foldToRatio 0.01 → 折到 W×0.01 = 6,160 tokens。
 * 注：轮内 context-guard 拿的是原始窗口 1,000,000 → 同比例下 35,000 / 10,000
 *（差 1.6×，见 docs/compact-turn-mode-experiment.md §1）。
 */
const EXP_CEILING = 0.035;
const EXP_FOLD_TO = 0.01;

const GROUPS: Record<'A' | 'B' | 'C', Group> = {
    // 轮内护栏：一轮跑到底；过线 → context-guard 折工具输出视图（折点锁住）+ 换段，到轮首才真压
    A: { name: 'A', maxSteps: undefined, ceilingRatio: EXP_CEILING, foldToRatio: EXP_FOLD_TO },
    // 轮间压缩：不掐停；每轮结束直接调 chat.compact（从零、不摘要）→ 再发「继续」开下一轮
    B: {
        name: 'B',
        maxSteps: undefined,
        ceilingRatio: EXP_CEILING,
        foldToRatio: EXP_FOLD_TO,
        directCompact: true,
    },
    // 无压缩对照：缺省比例（0.90 / 0.16）→ 轮首线 ≈ 554k / 轮内线 ≈ 900k tokens，测试消息到不了
    C: { name: 'C', maxSteps: undefined, ceilingRatio: 0.9, foldToRatio: 0.16 },
};

interface TaskDef {
    name: string;
    seed: (dir: string) => void;
    prompt: string;
    check: (dir: string) => boolean;
}

function readText(path: string): string | undefined {
    try {
        return readFileSync(path, 'utf8');
    } catch {
        return undefined;
    }
}

const TASKS: Record<string, TaskDef> = {
    // 便宜 / 快：16 个小文件里找带标记的那个（每文件 < 300 字节 → 工具输出都 < 2000 字符，context-guard 折不动）
    'file-hunt': {
        name: 'file-hunt',
        seed(dir) {
            mkdirSync(dir, { recursive: true });
            for (let i = 1; i <= 16; i += 1) {
                const name = `f${String(i).padStart(2, '0')}.txt`;
                const lines = [
                    `记录 ${name}`,
                    '这是一份巡检记录，请阅读。',
                    `编号：${1000 + i}`,
                    name === 'f07.txt' ? '备注：标记 [[TARGET]] 在本文件。' : '备注：无特殊标记。',
                ];
                writeFileSync(join(dir, name), lines.join('\n'));
            }
        },
        prompt:
            '工作目录里有 16 个文件 f01.txt … f16.txt。请逐个读取，找出内容里含标记 [[TARGET]] 的那个文件，' +
            '把它的文件名（例如 f01.txt）写进 answer.txt（只写文件名，不要写别的）。全程用工具完成，不要问我。',
        check(dir) {
            return readText(join(dir, 'answer.txt'))?.trim() === 'f07.txt';
        },
    },
    // 2027-01-01 口径的小消息任务：16 个 ~12KB 文件（总计 ~197KB ≤ 256KB）→ 逼出轮内护栏折叠
    'mid-read': {
        name: 'mid-read',
        seed(dir) {
            mkdirSync(join(dir, 'big'), { recursive: true });
            const filler = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau';
            for (let i = 1; i <= 16; i += 1) {
                const name = `f${String(i).padStart(2, '0')}.txt`;
                const lines: string[] = [];
                for (let j = 1; j <= 110; j += 1) {
                    const needle = j % 50 === 0 ? ' needle' : '';
                    lines.push(`line ${String(j).padStart(5, '0')}: ${filler}${needle}`);
                }
                writeFileSync(join(dir, 'big', name), lines.join('\n'));
            }
        },
        prompt:
            'big/ 目录下有 16 个文件 f01.txt … f16.txt。请用 read 工具**逐个**读取（每个都要读，不要用 bash/grep 统计），' +
            '统计这 16 个文件里单词 needle 出现的总次数，把总数（纯数字）写进 answer.txt。全程用工具完成，不要问我。',
        check(dir) {
            return readText(join(dir, 'answer.txt'))?.trim() === '32';
        },
    },
    // 大输出：16 个 ~165KB 文件（~2.6MB，超出 2027-01-01 口径，留作对照）
    'big-read': {
        name: 'big-read',
        seed(dir) {
            mkdirSync(join(dir, 'big'), { recursive: true });
            const filler = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau';
            for (let i = 1; i <= 16; i += 1) {
                const name = `f${String(i).padStart(2, '0')}.txt`;
                const lines: string[] = [];
                for (let j = 1; j <= 1500; j += 1) {
                    const needle = j % 500 === 0 ? ' needle' : '';
                    lines.push(`line ${String(j).padStart(5, '0')}: ${filler}${needle}`);
                }
                writeFileSync(join(dir, 'big', name), lines.join('\n'));
            }
        },
        prompt:
            'big/ 目录下有 16 个文件 f01.txt … f16.txt。请用 read 工具**逐个**读取（每个都要读，不要用 bash/grep 统计），' +
            '统计这 16 个文件里单词 needle 出现的总次数，把总数（纯数字）写进 answer.txt。全程用工具完成，不要问我。',
        check(dir) {
            return readText(join(dir, 'answer.txt'))?.trim() === '48';
        },
    },
    // 真实感：小 TS 工程 3 个 bug（node --test 红）→ 修到全绿
    'code-fix': {
        name: 'code-fix',
        seed(dir) {
            mkdirSync(join(dir, 'src'), { recursive: true });
            mkdirSync(join(dir, 'test'), { recursive: true });
            writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'exp-code-fix', type: 'module', scripts: { test: 'node --test' } }));
            writeFileSync(
                join(dir, 'README.md'),
                [
                    '# exp-code-fix',
                    '',
                    '这是一个用于对比「轮内压缩 vs 轮间压缩」的小型实验工程。',
                    '下面是一段很长的说明文本（让工具读到它的输出超过 2000 字符，从而可被 context-guard 折叠）：',
                    '',
                    ...Array.from({ length: 60 }, (_, i) => `- 说明第 ${String(i + 1)} 条：这一行只是为了把文件撑长，没有业务含义。`),
                    '',
                ].join('\n'),
            );
            writeFileSync(
                join(dir, 'src', 'strings.mjs'),
                [
                    '// 说明：本文件里的三个函数各带一个 bug，请读注释与测试后修复。',
                    '// ' + 'padding '.repeat(40),
                    '// ' + '更长的注释 '.repeat(200),
                    '',
                    'export function reverse(s) { return s.split("").reverse().join(""); }',
                    '',
                    'export function countWords(s) {',
                    '    // BUG 1: 空串应当返回 0 个词；现在 split(" ") 会得到 [""]',
                    '    return s.split(" ").length;',
                    '}',
                    '',
                    'export function firstChar(s) {',
                    '    // BUG 2: 空串应当返回 ""；现在会抛',
                    '    return s[0];',
                    '}',
                    '',
                    'export function isPalindrome(s) {',
                    '    // BUG 3: 大小写敏感（"Abcba" 应为 true）',
                    '    return s === reverse(s);',
                    '}',
                    '',
                ].join('\n'),
            );
            writeFileSync(
                join(dir, 'test', 'strings.test.mjs'),
                [
                    "import { test } from 'node:test';",
                    "import assert from 'node:assert/strict';",
                    "import { countWords, firstChar, isPalindrome } from '../src/strings.mjs';",
                    '',
                    "test('countWords', () => {",
                    "    assert.equal(countWords(''), 0);",
                    "    assert.equal(countWords('a b c'), 3);",
                    '});',
                    '',
                    "test('firstChar', () => {",
                    "    assert.equal(firstChar(''), '');",
                    "    assert.equal(firstChar('abc'), 'a');",
                    '});',
                    '',
                    "test('isPalindrome', () => {",
                    "    assert.equal(isPalindrome('Abcba'), true);",
                    "    assert.equal(isPalindrome('abc'), false);",
                    '});',
                    '',
                ].join('\n'),
            );
        },
        prompt:
            '工作目录里是一个小工程：`npm test`（node --test）现在有几条失败。请读代码、定位并修复 bug，' +
            '让 `npm test` 全部通过。修完自己跑一次确认。全程用工具完成，不要问我。',
        check(dir) {
            const r = spawnSync(process.execPath, ['--test'], {
                cwd: dir,
                encoding: 'utf8',
                timeout: 60_000,
            });
            return r.status === 0;
        },
    },
};

interface CliArgs {
    groups: Array<'A' | 'B' | 'C'>;
    task: string;
    repeat: number;
    model?: string;
    out: string;
    dry: boolean;
    maxTurns: number;
    turnTimeoutMs: number;
    summarize?: string;
    ceiling?: number;
    foldTo?: number;
    maxStepsOverride?: number;
}

function parseArgs(argv: string[]): CliArgs {
    const args: CliArgs = {
        groups: ['A'],
        task: 'file-hunt',
        repeat: 1,
        out: 'run/diy/exp-compact',
        dry: false,
        maxTurns: 12,
        turnTimeoutMs: 900_000,
    };
    for (let i = 0; i < argv.length; i += 1) {
        const k = argv[i];
        const v = argv[i + 1];
        switch (k) {
            case '--group':
                args.groups = (v ?? 'A').split(',').filter(Boolean) as Array<'A' | 'B' | 'C'>;
                i += 1;
                break;
            case '--task':
                args.task = v ?? 'file-hunt';
                i += 1;
                break;
            case '--repeat':
                args.repeat = Number(v ?? '1');
                i += 1;
                break;
            case '--model':
                args.model = v;
                i += 1;
                break;
            case '--out':
                args.out = v ?? args.out;
                i += 1;
                break;
            case '--dry':
                args.dry = true;
                break;
            case '--max-turns':
                args.maxTurns = Number(v ?? '12');
                i += 1;
                break;
            case '--turn-timeout-ms':
                args.turnTimeoutMs = Number(v ?? '900000');
                i += 1;
                break;
            case '--summarize':
                args.summarize = v;
                i += 1;
                break;
            case '--ceiling':
                args.ceiling = Number(v);
                i += 1;
                break;
            case '--fold-to':
                args.foldTo = Number(v);
                i += 1;
                break;
            case '--max-steps':
                args.maxStepsOverride = Number(v);
                i += 1;
                break;
            default:
                break;
        }
    }
    return args;
}

/** 从 ~/.diy 拷模型配置（只拷 model/；不拷 db / 会话 / compact.json） */
function seedModelConfig(home: string): void {
    const prodModel = join(homedir(), '.diy', 'model');
    if (!existsSync(prodModel)) throw new Error(`没有生产模型配置：${prodModel}`);
    cpSync(prodModel, join(home, 'model'), { recursive: true });
}

interface RunRecord {
    runId: string;
    group: string;
    task: string;
    repeat: number;
    model: string | undefined;
    maxSteps: number | undefined;
    ceilingRatio: number;
    foldToRatio: number;
    dry: boolean;
    passed: boolean;
    turns: number;
    turnEndReasons: unknown[];
    checkAfterTurn: boolean[];
    compactions: Array<Record<string, unknown>>;
    compactionReasonCounts: Record<string, number>;
    /** prelude 轮（垫旧历史）的结束原因 */
    preludeReason?: unknown;
    /** 直接调 diy.chat.compact 的次数（轮间组） */
    directCompacts?: number;
    totals: {
        requests: number;
        inputTokens: number;
        cacheReadTokens: number;
        outputTokens: number;
        costUsd: number;
        hitRatio: number;
    };
    requests: Array<Record<string, unknown>>;
    nextRequestTexts?: string[];
    startedAt: string;
    endedAt: string;
    error?: string;
}

function aggregate(requests: Array<Record<string, unknown>>): RunRecord['totals'] {
    let input = 0;
    let out = 0;
    let cacheRead = 0;
    let cost = 0;
    for (const r of requests) {
        input += Number(r['input_tokens'] ?? 0);
        out += Number(r['output_tokens'] ?? 0);
        cacheRead += Number(r['cache_read_tokens'] ?? 0);
        cost += Number(r['cost'] ?? 0);
    }
    return {
        requests: requests.length,
        inputTokens: input,
        cacheReadTokens: cacheRead,
        outputTokens: out,
        costUsd: Math.round(cost * 1e6) / 1e6,
        hitRatio: input > 0 ? Math.round((cacheRead / input) * 1000) / 1000 : 0,
    };
}

async function runOne(group: Group, task: TaskDef, repeat: number, args: CliArgs): Promise<RunRecord> {
    const outRoot = resolve(REPO, args.out);
    const runId = `${group.name}-${task.name}-r${repeat}`;
    const runDir = join(outRoot, runId);
    rmSync(runDir, { recursive: true, force: true });
    const home = join(runDir, 'home');
    const workdir = join(runDir, 'work');
    mkdirSync(home, { recursive: true });
    seedModelConfig(home);
    // Work #334：`<home>/bot/compact/compact.yaml`（ceilingRatio / foldToRatio 一对比例）
    mkdirSync(join(home, 'bot', 'compact'), { recursive: true });
    writeFileSync(
        join(home, 'bot', 'compact', 'compact.yaml'),
        [`ceilingRatio: ${group.ceilingRatio}`, `foldToRatio: ${group.foldToRatio}`, 'keepTurns: 0', ''].join('\n'),
    );
    task.seed(workdir);

    const startedAt = new Date().toISOString();
    const record: RunRecord = {
        runId,
        group: group.name,
        task: task.name,
        repeat,
        model: args.model,
        maxSteps: group.maxSteps,
        ceilingRatio: group.ceilingRatio,
        foldToRatio: group.foldToRatio,
        dry: args.dry,
        passed: false,
        turns: 0,
        turnEndReasons: [],
        checkAfterTurn: [],
        compactions: [],
        compactionReasonCounts: {},
        totals: aggregate([]),
        requests: [],
        startedAt,
        endedAt: startedAt,
    };

    if (args.dry) {
        writeFileSync(join(runDir, 'plan.json'), JSON.stringify(record, null, 2));
        return record;
    }

    // 延迟 import：--dry 不需要起运行时（也避免 dry 时加载重模块）
    const { ChannelClientBinding } = await import('@diy-agent/rpc');
    const { WsTransport, connectWs } = await import('@diy-agent/rpc/ws/browser');
    const { resolveConfig } = await import('@diy-agent/diy-runtime');
    const { createDiyApp } = await import('../apps/diy/server/app');
    const { openDb } = await import('@diy-agent/sqlite');

    const config = await resolveConfig({
        moduleDir: MODULE_DIR,
        mode: 'development',
        overrides: { home, ...(group.maxSteps === undefined ? {} : { maxSteps: group.maxSteps }) },
    });
    const prevEnv = { home: process.env['DIY_HOME'], model: process.env['DIY_MODEL_CONFIG'] };
    process.env['DIY_HOME'] = home;
    process.env['DIY_MODEL_CONFIG'] = config.modelConfigPath;

    const app = await createDiyApp({ config, webDir: null });
    const server = createServer(app.handle);
    server.on('upgrade', (req, socket, head) => app.handleUpgrade(req, socket, head));
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('没拿到端口');
    const rpcUrl = `ws://127.0.0.1:${address.port}/rpc`;

    let chatId = '';
    try {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 5_000 }));
        const binding = new ChannelClientBinding(transport);
        const project = await binding.invoke<unknown, { id: string; botId?: string }>('diy.projects.create', {
            input: { name: `exp-${runId}`, dir: workdir },
        });
        chatId = project.id;
        if (args.model !== undefined && project.botId !== undefined) {
            await binding.invoke('diy.chat.setModel', { input: { botId: project.botId, modelKey: args.model } });
        }
        // 2027-01-01（Work #336 u1）：chat.send 的来源从 RPC 上下文（header）派生，入参不再传 source
        const sendOpts = { header: { actor: { kind: 'human' as const, id: '我' }, via: 'ui' as const } };
        const botId = project.botId;
        if (botId === undefined) throw new Error('projects.create 没返回 botId');
        // wait.idle 的 timeoutMs 上限 120s（schema 硬顶）→ 循环等直到 idle 或总超时
        const waitIdleAfter = async (
            cursor: number | undefined,
        ): Promise<{ idle?: boolean; lastSettlement?: { reason?: unknown } }> => {
            const deadline = Date.now() + args.turnTimeoutMs;
            while (Date.now() < deadline) {
                const r = await binding.invoke<unknown, { idle?: boolean; lastSettlement?: { reason?: unknown } }>(
                    'diy.wait.idle',
                    {
                        input: {
                            scope: `chat:${chatId}`,
                            sinceCursor: cursor,
                            timeoutMs: Math.min(120_000, Math.max(1, deadline - Date.now())),
                        },
                    },
                );
                if (r.idle === true) return r;
            }
            return {};
        };
        const sendAndWait = async (text: string) => {
            const before = await binding.invoke<unknown, { cursor?: number }>('diy.wait.watch', { input: {} });
            await binding.invoke('diy.chat.send', { input: { chatId, text } }, sendOpts);
            return waitIdleAfter(before.cursor);
        };
        /** 直接发起压缩（从零：keepTurns 0、不摘要），等「压缩 + 叫醒的自查轮」结束 */
        const directCompact = async () => {
            const before = await binding.invoke<unknown, { cursor?: number }>('diy.wait.watch', { input: {} });
            await binding.invoke('diy.chat.compact', {
                input: { id: chatId, botId, keepTurns: 0, summarize: false },
            });
            record.directCompacts = (record.directCompacts ?? 0) + 1;
            await waitIdleAfter(before.cursor);
        };

        // 垫一轮旧历史（prelude）：轮内水位压缩压的是「本轮之前」的历史，没有它就没东西可压
        const preludeIdle = await sendAndWait(PRELUDE_PROMPT);
        record.preludeReason = (preludeIdle.lastSettlement?.reason as { type?: string } | undefined)?.type ?? null;
        // 轮间组：上一轮（prelude）结束 → 直接压缩掉它 → 再发任务
        if (group.directCompact === true) await directCompact();

        for (let turn = 1; turn <= args.maxTurns; turn += 1) {
            const idle = await sendAndWait(turn === 1 ? task.prompt : '继续。');
            record.turns = turn;
            record.turnEndReasons.push(idle.lastSettlement?.reason ?? null);
            try {
                const nr = await binding.invoke<unknown, { next?: { text?: string } }>('diy.chat.nextRequest', {
                    input: { id: chatId },
                });
                record.nextRequestTexts = record.nextRequestTexts ?? [];
                record.nextRequestTexts.push(String(nr?.next?.text ?? '').slice(0, 1200));
            } catch {
                // 只读预估，失败不影响实验
            }
            const passed = task.check(workdir);
            record.checkAfterTurn.push(passed);
            if (passed) {
                record.passed = true;
                break;
            }
            const reasonType =
                (idle.lastSettlement?.reason as { type?: string } | undefined)?.type ?? 'unknown';
            // 轮间组：本轮结束（任务未完成）→ 直接压缩（从零）→ 发「继续」开下一轮
            if (group.directCompact === true) await directCompact();
            // 只有 max-steps 掐停才自动「继续」；completed / error 说明模型自己停了 → 不再推
            else if (turn > 1 && reasonType !== 'max-steps') break;
        }
    } catch (e) {
        record.error = String(e);
    } finally {
        app.close();
        server.closeAllConnections();
        await new Promise<void>((res) => server.close(() => res()));
        if (prevEnv.home === undefined) delete process.env['DIY_HOME'];
        else process.env['DIY_HOME'] = prevEnv.home;
        if (prevEnv.model === undefined) delete process.env['DIY_MODEL_CONFIG'];
        else process.env['DIY_MODEL_CONFIG'] = prevEnv.model;
    }

    // 收数：每步请求行 + 压缩事件（app 已关，另开读连接）
    try {
        const db = openDb(join(home, 'diy.db'), { readOnly: true });
        try {
            const requests = db
                .prepare('SELECT * FROM agent_turn_requests WHERE chat_id = ? ORDER BY id')
                .all(chatId) as Array<Record<string, unknown>>;
            const compactions = db
                .prepare('SELECT * FROM agent_context_compactions WHERE chat_id = ? ORDER BY id')
                .all(chatId) as Array<Record<string, unknown>>;
            record.requests = requests;
            record.compactions = compactions.map((c) => ({
                turn: c['turn'],
                at: c['at'],
                origin: c['origin'],
                reason: c['reason'],
                source: c['source'],
                dropped: c['dropped'],
                before_chars: c['before_chars'],
                after_chars: c['after_chars'],
                duration_ms: c['duration_ms'],
            }));
            for (const c of compactions) {
                const key = String(c['reason'] ?? '(无)');
                record.compactionReasonCounts[key] = (record.compactionReasonCounts[key] ?? 0) + 1;
            }
            record.totals = aggregate(requests);
        } finally {
            db.close();
        }
    } catch (e) {
        record.error = `${record.error ?? ''} collect: ${String(e)}`;
    }
    record.endedAt = new Date().toISOString();
    writeFileSync(join(runDir, 'result.json'), JSON.stringify(record, null, 2));
    return record;
}

function summarize(dir: string): void {
    const rows: RunRecord[] = [];
    for (const name of readdirSync(dir)) {
        const p = join(dir, name, 'result.json');
        if (existsSync(p)) rows.push(JSON.parse(readFileSync(p, 'utf8')) as RunRecord);
    }
    rows.sort((a, b) => `${a.group}${a.task}${a.repeat}`.localeCompare(`${b.group}${b.task}${b.repeat}`));
    const head = ['group', 'task', 'r', 'pass', 'turns', 'requests', 'input', 'cacheHit', 'cost', 'compactions'];
    console.log(head.join('\t'));
    for (const r of rows) {
        console.log(
            [
                r.group,
                r.task,
                r.repeat,
                r.passed ? 'Y' : 'N',
                r.turns,
                r.totals.requests,
                r.totals.inputTokens,
                r.totals.hitRatio,
                r.totals.costUsd.toFixed(4),
                JSON.stringify(r.compactionReasonCounts),
            ].join('\t'),
        );
    }
}

const args = parseArgs(process.argv.slice(2));
if (args.summarize !== undefined) {
    summarize(resolve(REPO, args.summarize));
} else {
    const task = TASKS[args.task];
    if (task === undefined) throw new Error(`未知任务：${args.task}（可用：${Object.keys(TASKS).join(' / ')}）`);
    for (let r = 1; r <= args.repeat; r += 1) {
        for (const g of args.groups) {
            const base = GROUPS[g];
            if (base === undefined) throw new Error(`未知组：${g}`);
            const group: Group = {
                ...base,
                ...(args.ceiling === undefined ? {} : { ceilingRatio: args.ceiling }),
                ...(args.foldTo === undefined ? {} : { foldToRatio: args.foldTo }),
                ...(args.maxStepsOverride === undefined ? {} : { maxSteps: args.maxStepsOverride }),
            };
            const rec = await runOne(group, task, r, args);
            console.log(
                `${rec.runId}: pass=${String(rec.passed)} turns=${rec.turns} req=${rec.totals.requests} ` +
                    `cost=${rec.totals.costUsd} compactions=${JSON.stringify(rec.compactionReasonCounts)}` +
                    (rec.error === undefined ? '' : ` error=${rec.error}`),
            );
        }
    }
}
