#!/usr/bin/env node
// scripts/tools-stats.mjs —— 工具调用频次 / 失败率 / 失败原因**只读**统计（Work #327 u1）。
//
// 为什么要有它：用户「很多工具调用失败率很高，需要专门调研」；此前只有零散 SQL 手查，
// 每次口径不同（全期还是近 7 天、bash 的非零退出算不算失败、错误怎么归类……）。
// 把口径固定成一份可复跑的只读统计 —— 改工具前/后各跑一次，数字能对上。
//
// 数据源（只读打开 ~/.diy/diy.db，**不写库、不拷活库**）：
//   `chat_entries` 里 type='tool' 的条目 —— 每次工具调用一行：
//     item.data.name   工具名
//     status           'done' | 'failed'（= 工具级失败；bash 非零退出也在 failed 里）
//     item.data.error  失败信息（字符串 / { message }；bash 非零退出时可能为空、看 data.exitCode）
//     item.data.exitCode / state / durationMs
//   bash 的口径特别说明：bash 只有在「非零退出**且有错误输出**」时才抛（见 shell/run.ts 头注），
//   所以 bash 的 failed **不等价于模型用错了工具** —— 分类里单列「命令非零退出」。
//
// 用法（人是经 ./sha.sh tools-stats 调的；直接 node 只限临时调试）：
//   ./sha.sh tools-stats                         # 默认：近 7 天窗口 + 全期对照
//   ./sha.sh tools-stats --days 30 --top 20
//   ./sha.sh tools-stats --db /path/to/diy.db    # 指定库（缺省 ./diy.db 或 $DIY_DB 或 ~/.diy/diy.db）
//   ./sha.sh tools-stats --json                  # 机器读（给自动对比用）
//
// 口径：
//   · 「失败」= chat_entries.status = 'failed'（工具级失败；bash 的命令非零退出单列类别）。
//   · 「失败率」= 失败 / 调用；0 次调用不出率。
//   · 「失败原因分类」按 error 文本的关键特征归类（正则见 classifyFailure）——
//     单测只钉分类函数（--self-test），不依赖库里一定有什么样本。

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const DEFAULT_DAYS = 7;
const DEFAULT_TOP = 15;

/** 失败类别（顺序 = 判定优先级：先具体、后笼统） */
export const FAILURE_KINDS = [
    '入参-JSON解析',
    '入参-schema校验',
    '命令非零退出',
    'edit匹配失败',
    '路径/文件不存在',
    'SQL/表列错',
    'API/名字过时',
    '超时/中止',
    '权限/归属/租约',
    '外部(模型/网络)',
    '其他/无错误信息',
];

/**
 * 把一次失败归到一类（纯函数，导出给 --self-test 用）。
 *
 * input.error = 条目里的 error 文本（可能是 '' / null）；input.exitCode = bash 的退出码。
 * 为什么「命令非零退出」排在「入参」之后、其它之前：bash 抛出的错误正文就是自己的
 * 结果头（`---\nok: false\nexit_code: 1…`），必须靠 exitCode / 前缀认出它，不然会被归进「其他」。
 */
export function classifyFailure(input) {
    const error = typeof input.error === 'string' ? input.error : '';
    const exitCode = typeof input.exitCode === 'number' ? input.exitCode : undefined;
    if (error.includes('AI_JSONParseError')) return '入参-JSON解析';
    if (/AI_InvalidToolInputError|AI_TypeValidationError|ZodError/.test(error)) return '入参-schema校验';
    if (/EditError|oldText/.test(error)) return 'edit匹配失败';
    if (exitCode !== undefined && exitCode !== 0) return '命令非零退出';
    if (/^---\nok: false|exit_code:\s*[1-9]/.test(error)) return '命令非零退出';
    if (/ENOENT|没有这个文件|文件不存在|\[读取失败\]|no such file/.test(error)) return '路径/文件不存在';
    if (/no such table|no such column/.test(error)) return 'SQL/表列错';
    if (/is not a function|is not defined|ReferenceError/.test(error)) return 'API/名字过时';
    if (/超过 \d+ms|超时|timed_out|abort|AbortError|\[已中止\]/.test(error)) return '超时/中止';
    if (/租约|fencing|不属于|不是.*持有者|不能新建|不能 revoke|worker 不能|权限/.test(error)) return '权限/归属/租约';
    if (/视觉模型|APICallError|usage limit|ETIMEDOUT|not available in your country|Cannot connect/.test(error)) {
        return '外部(模型/网络)';
    }
    return '其他/无错误信息';
}

function dbPathOf(argv) {
    if (argv.db !== undefined) return resolve(argv.db);
    const env = process.env['DIY_DB'];
    if (typeof env === 'string' && env !== '') return resolve(env);
    return join(homedir(), '.diy', 'diy.db');
}

function parseArgs(raw) {
    const out = { days: DEFAULT_DAYS, top: DEFAULT_TOP, db: undefined, json: false, selfTest: false };
    for (let i = 0; i < raw.length; i++) {
        const arg = raw[i];
        if (arg === '--json') out.json = true;
        else if (arg === '--self-test') out.selfTest = true;
        else if (arg === '--days' || arg === '--top' || arg === '--db') {
            const value = raw[i + 1];
            if (value === undefined) throw new Error(`${arg} 需要参数`);
            i += 1;
            if (arg === '--db') out.db = value;
            else if (arg === '--days') out.days = Number.parseInt(value, 10);
            else out.top = Number.parseInt(value, 10);
        } else if (arg === '-h' || arg === '--help') {
            console.log(
                [
                    '用法：./sha.sh tools-stats [--days N] [--top N] [--db path] [--json]',
                    '  只读统计 ~/.diy/diy.db 的工具调用频次 / 失败率 / 失败原因分类',
                ].join('\n'),
            );
            process.exit(0);
        } else {
            throw new Error(`未知参数：${arg}`);
        }
    }
    if (!Number.isFinite(out.days) || out.days <= 0) throw new Error('--days 必须是正整数');
    if (!Number.isFinite(out.top) || out.top <= 0) throw new Error('--top 必须是正整数');
    return out;
}

/** 读一次库：只取统计要用的列（不把整条 item JSON 拉回来解析，190K 行也能 1~2 秒跑完） */
async function loadRows(path) {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path, { readOnly: true });
    try {
        const rows = db
            .prepare(
                `select at,
                        status,
                        json_extract(item, '$.data.name') as name,
                        json_extract(item, '$.data.error') as error,
                        json_extract(item, '$.data.output.preview.head') as outputHead,
                        json_extract(item, '$.data.exitCode') as exitCode,
                        json_extract(item, '$.data.state') as state
                   from chat_entries
                  where type = 'tool'`,
            )
            .all();
        return rows;
    } finally {
        db.close();
    }
}

/** error 字段可能是字符串、对象 `{ message }` 或 null；wrapper 形式 `{"message":"…"}`（SQLite json_extract 的文本投影）也剥一层 */
function errorTextOf(value) {
    if (typeof value === 'string') {
        if (value.startsWith('{"message":')) {
            try {
                const parsed = JSON.parse(value);
                if (typeof parsed.message === 'string') return parsed.message;
            } catch {
                // 不是 JSON 就当原文用
            }
        }
        return value;
    }
    if (value !== null && typeof value === 'object' && typeof value.message === 'string') return value.message;
    return '';
}

function shortLabel(text, max = 72) {
    const oneLine = text.replace(/\s+/g, ' ').trim();
    return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`;
}

function pct(fail, total) {
    return total === 0 ? null : Math.round((fail / total) * 1000) / 10;
}

function formatPct(value) {
    return value === null ? '—' : `${String(value)}%`;
}

function formatTime(ms) {
    if (!ms) return '—';
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 统计主函数：rows = loadRows 的返回；不碰 IO，便于测试 / 复用 */
export function summarize(rows, { days, now = Date.now() }) {
    const since = now - days * 86_400_000;
    const tools = new Map();
    const failures = { all: new Map(), window: new Map() };
    const samples = new Map(); // kind → 第一条样本
    let totalAll = 0;
    let totalWindow = 0;
    let failAll = 0;
    let failWindow = 0;

    const bump = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);
    for (const row of rows) {
        const name = typeof row.name === 'string' && row.name !== '' ? row.name : '(unknown)';
        const at = Number(row.at ?? 0);
        const failed = row.status === 'failed' ? 1 : 0;
        const inWindow = at >= since;
        let entry = tools.get(name);
        if (entry === undefined) {
            entry = { name, all: 0, failAll: 0, win: 0, failWin: 0, lastAt: 0 };
            tools.set(name, entry);
        }
        entry.all += 1;
        entry.failAll += failed;
        entry.lastAt = Math.max(entry.lastAt, at);
        totalAll += 1;
        failAll += failed;
        if (inWindow) {
            entry.win += 1;
            entry.failWin += failed;
            totalWindow += 1;
            failWindow += failed;
        }
        if (failed === 1) {
            // 旧条目 / 入参校验失败时 `data.error` 可能是 null，错误正文在 `output.preview.head` —— 两者都看
            const error = errorTextOf(row.error) || errorTextOf(row.outputHead);
            const kind = classifyFailure({
                error,
                ...(typeof row.exitCode === 'number' ? { exitCode: row.exitCode } : {}),
            });
            bump(failures.all, kind);
            if (!samples.has(kind)) samples.set(kind, shortLabel(error) || '(无错误正文)');
            if (inWindow) {
                bump(failures.window, kind);
                if (!samples.has(`w:${kind}`)) samples.set(`w:${kind}`, shortLabel(error) || '(无错误正文)');
            }
        }
    }

    const list = [...tools.values()].map((entry) => ({
        ...entry,
        failRateAll: pct(entry.failAll, entry.all),
        failRateWin: pct(entry.failWin, entry.win),
    }));
    return {
        days,
        since,
        now,
        totals: {
            all: totalAll,
            failAll,
            failRateAll: pct(failAll, totalAll),
            window: totalWindow,
            failWindow,
            failRateWindow: pct(failWindow, totalWindow),
        },
        tools: list,
        failures: {
            all: Object.fromEntries([...failures.all.entries()].sort((a, b) => b[1] - a[1])),
            window: Object.fromEntries([...failures.window.entries()].sort((a, b) => b[1] - a[1])),
            samples: Object.fromEntries(samples),
        },
    };
}

function printReport(result, { top }) {
    const { tools, totals, failures } = result;
    const windowLabel = `近 ${String(result.days)} 天`;
    console.log(`工具调用统计（只读）· 窗口 = ${windowLabel}（${formatTime(result.since)} 起）· 当前 ${formatTime(result.now)}`);
    console.log(
        `全期：${String(totals.all)} 次调用 / ${String(totals.failAll)} 次失败（${formatPct(totals.failRateAll)}）` +
            `；${windowLabel}：${String(totals.window)} 次 / ${String(totals.failWindow)} 次（${formatPct(totals.failRateWindow)}）`,
    );

    const byWin = [...tools].sort((a, b) => b.win - a.win || b.all - a.all);
    const active = byWin.filter((t) => t.win > 0);
    console.log(`\n## 工具调用（${windowLabel}，按调用数降序，前 ${String(Math.min(top, active.length))} / 共 ${String(active.length)} 个）`);
    console.log('| 工具 | 全期调用 | 全期失败 | 失败率 | 窗口调用 | 窗口失败 | 窗口失败率 | 最近使用 |');
    console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
    for (const t of active.slice(0, top)) {
        console.log(
            `| ${t.name} | ${String(t.all)} | ${String(t.failAll)} | ${formatPct(t.failRateAll)} | ${String(t.win)} | ${String(t.failWin)} | ${formatPct(t.failRateWin)} | ${formatTime(t.lastAt)} |`,
        );
    }

    const zero = byWin.filter((t) => t.win === 0);
    if (zero.length > 0) {
        console.log(`\n## 窗口内零调用（全期有过调用）`);
        console.log('| 工具 | 全期调用 | 全期失败 | 最近使用 |');
        console.log('| --- | ---: | ---: | --- |');
        for (const t of zero) {
            console.log(`| ${t.name} | ${String(t.all)} | ${String(t.failAll)} | ${formatTime(t.lastAt)} |`);
        }
    }

    const lowHits = active
        .filter((t) => t.win < 10)
        .sort((a, b) => a.win - b.win);
    if (lowHits.length > 0) {
        console.log(`\n## 窗口内低频（< 10 次，窗口 = ${windowLabel}）`);
        for (const t of lowHits) console.log(`- ${t.name}：${String(t.win)} 次（全期 ${String(t.all)} 次）`);
    }

    const risk = active
        .filter((t) => t.win >= 10 && t.failWin > 0)
        .sort((a, b) => (b.failRateWin ?? 0) - (a.failRateWin ?? 0));
    if (risk.length > 0) {
        console.log(`\n## 高失败率（窗口内 ≥10 次且失败 > 0，按失败率降序）`);
        console.log('| 工具 | 窗口调用 | 窗口失败 | 失败率 | 全期失败率 |');
        console.log('| --- | ---: | ---: | ---: | ---: |');
        for (const t of risk.slice(0, top)) {
            console.log(
                `| ${t.name} | ${String(t.win)} | ${String(t.failWin)} | ${formatPct(t.failRateWin)} | ${formatPct(t.failRateAll)} |`,
            );
        }
    }

    const printKinds = (label, map, prefix) => {
        const entries = Object.entries(map);
        if (entries.length === 0) return;
        const sum = entries.reduce((acc, [, n]) => acc + n, 0);
        console.log(`\n## 失败原因分类（${label}，共 ${String(sum)} 次）`);
        console.log('| 类别 | 次数 | 占比 | 例 |');
        console.log('| --- | ---: | ---: | --- |');
        for (const [kind, count] of entries) {
            const p = Math.round((count / sum) * 1000) / 10;
            const sample = failures.samples[`${prefix}${kind}`] ?? failures.samples[kind] ?? '';
            console.log(`| ${kind} | ${String(count)} | ${String(p)}% | ${sample.replace(/\|/g, '\\|')} |`);
        }
    };
    printKinds(windowLabel, failures.window, 'w:');
    printKinds('全期', failures.all, '');
}

function selfTest() {
    const cases = [
        ['入参-schema校验', { error: 'AI_InvalidToolInputError: Invalid input for tool bash' }],
        ['入参-JSON解析', { error: 'AI_InvalidToolInputError: Invalid input ... AI_JSONParseError: JSON parsing failed' }],
        ['入参-schema校验', { error: 'Error: [引擎错误] ZodError: [ { "expected": "string" ...' }],
        ['命令非零退出', { error: '', exitCode: 1 }],
        ['命令非零退出', { error: 'Error: ---\nok: false\nexit_code: 1\nduration_ms: 2\n---\n...' }],
        ['路径/文件不存在', { error: 'Error: ENOENT: no such file or directory' }],
        ['edit匹配失败', { error: 'EditError: edits[0].oldText 在文件中找不到' }],
        ['SQL/表列错', { error: 'RpcError: no such column: role' }],
        ['API/名字过时', { error: 'TypeError: api.projects.list is not a function' }],
        ['超时/中止', { error: '[超时] 代码执行超过 30000ms 未返回' }],
        ['权限/归属/租约', { error: 'Error: WorkItem u1 当前没有 active 租约：fencing 写被拒' }],
        ['外部(模型/网络)', { error: 'Error: 视觉模型没有返回文字结论' }],
        ['其他/无错误信息', { error: '' }],
    ];
    let ok = true;
    for (const [want, input] of cases) {
        const got = classifyFailure(input);
        if (got !== want) {
            ok = false;
            console.error(`self-test ✗ ${JSON.stringify(input)} → ${got}（expected ${want}）`);
        }
    }
    console.log(ok ? `self-test ✓ ${String(cases.length)} 条分类正反例` : 'self-test ✗');
    return ok;
}

async function main() {
    const argv = parseArgs(process.argv.slice(2));
    if (argv.selfTest) process.exit(selfTest() ? 0 : 1);
    const path = dbPathOf(argv);
    if (!existsSync(path)) {
        console.error(`找不到库：${path}（用 --db 指定数据根或 diy.db）`);
        process.exit(1);
    }
    const rows = await loadRows(path);
    const result = summarize(rows, { days: argv.days });
    if (argv.json) {
        console.log(JSON.stringify({ db: path, ...result }, null, 2));
        return;
    }
    console.log(`库：${path}`);
    printReport(result, { top: argv.top });
}

if (process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
    main().catch((error) => {
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
    });
}
