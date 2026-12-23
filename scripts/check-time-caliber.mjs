#!/usr/bin/env node
// scripts/check-time-caliber.mjs —— 时间口径护栏（rule#datetime）：记录类时间一律「本地时区 + 偏移」
//
// 判据：`pkgs.ts/` 与 `apps/` 的生产源码里出现 `Date#toISOString()`（恒 UTC、串里没偏移）
// 即违反 —— 要用 `@diy-agent/time` 的 `localISOString()` / `localDateKey()`。
//   · 注释里提到 `toISOString` 不算（文档/解释是合法的）；字符串字面量里的也不算？
//     —— 不：字符串拼接出 UTC 时间同样是违规，本脚本按**去掉注释后的源码**匹配。
//   · 逃生口：该行（或上一行）写 `// time-caliber-ok: <非空理由>`。
//   · 不扫 tests / 测试夹具（断言里要固定 UTC 串是合法的），不扫 dist / node_modules。
//   · 豁免整文件（accident-free 的少数）：`apps/diy2/server/version.ts` 的 buildStamp 是
//     UTC YYYYMMDDHHmm（semver 预发布号约定），由逃生口注释逐行声明。
//
// 为什么要有（2026-12-21 现场）：同一份 trace 表里「模型请求」行是 `toISOString()`（UTC）、
// span 行是 `+0800`（本地）→ 界面按 `slice(11,19)` 显示，同一张表差 8 小时；慢查询 span 的
// startTime 还用了 `performance.now()` 的单调数 → `FileSpanExporter` 把 `at` 写成 1970，
// 落到 `log/trace/1970-01-01.jsonl` 并被按天清理删掉。
//
// 用法：
//   node scripts/check-time-caliber.mjs           # 判（有违规 exit 1）
//   node scripts/check-time-caliber.mjs --list    # 只列扫描范围与违规
//   node scripts/check-time-caliber.mjs --self-test  # 判据自检（正反例）

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCAN_ROOTS = ['pkgs.ts', 'apps'];
const EXTS = ['.ts', '.tsx', '.mts', '.mjs', '.js'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', '.git', '.vite', 'out']);
const ESCAPE_RE = /time-caliber-ok:\s*\S/;

/** 去掉块注释与行注释（保留换行，行号不偏移）；字符串里的 `//` 不处理（本仓源码极少，宁可漏杀不可错杀） */
export function stripComments(source) {
    let out = source.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
    out = out
        .split('\n')
        .map((line) => {
            // 只看 `//` 之前没在引号里的情形太麻烦：整行去掉 `// …` 会把带 URL 的行吃掉，
            // 但那不影响「找 toISOString」这一件事（它不会出现在 URL 里）。
            const index = line.indexOf('//');
            if (index === -1) return line;
            // 行内已有 `time-caliber-ok` 逃生口 ⇒ 保留（稍后按行判定）
            return ESCAPE_RE.test(line) ? line : line.slice(0, index);
        })
        .join('\n');
    return out;
}

/** 一行里有没有违规的 toISOString 调用 */
export function violationOf(line) {
    if (!line.includes('toISOString(')) return false;
    return true;
}

function* walk(dir) {
    let entries;
    try {
        entries = readdirSync(dir);
    } catch {
        return;
    }
    for (const name of entries) {
        const full = join(dir, name);
        let info;
        try {
            info = statSync(full);
        } catch {
            continue;
        }
        if (info.isDirectory()) {
            if (SKIP_DIRS.has(name)) continue;
            yield* walk(full);
            continue;
        }
        if (!EXTS.some((ext) => name.endsWith(ext))) continue;
        if (name.includes('.test.') || name.includes('.spec.')) continue;
        yield full;
    }
}

export function scanText(relPath, source) {
    const stripped = stripComments(source);
    const rawLines = source.split('\n');
    const lines = stripped.split('\n');
    const hits = [];
    for (let i = 0; i < lines.length; i += 1) {
        if (!violationOf(lines[i])) continue;
        if (ESCAPE_RE.test(rawLines[i] ?? '') || ESCAPE_RE.test(rawLines[i - 1] ?? '')) continue;
        hits.push({ file: relPath, line: i + 1, text: rawLines[i].trim() });
    }
    return hits;
}

function main() {
    const args = new Set(process.argv.slice(2));
    if (args.has('--self-test')) {
        const bad = scanText('x.ts', "const a = new Date().toISOString();\n");
        const escaped = scanText('x.ts', "const a = new Date().toISOString(); // time-caliber-ok: 必须 UTC\n");
        const commented = scanText('x.ts', '// 别用 toISOString()，用 localISOString()\nconst a = localISOString();\n');
        const ok = bad.length === 1 && escaped.length === 0 && commented.length === 0;
        if (!ok) {
            console.error('check-time-caliber --self-test 失败', { bad, escaped, commented });
            process.exit(1);
        }
        console.log('check-time-caliber --self-test ✓');
        return;
    }

    const hits = [];
    let scanned = 0;
    for (const root of SCAN_ROOTS) {
        for (const file of walk(join(ROOT, root))) {
            scanned += 1;
            const rel = relative(ROOT, file);
            const source = readFileSync(file, 'utf-8');
            hits.push(...scanText(rel, source));
        }
    }

    if (args.has('--list')) {
        console.log(`扫描 ${scanned} 个源文件；违规 ${hits.length} 处`);
        for (const hit of hits) console.log(`  ${hit.file}:${hit.line}  ${hit.text}`);
        return;
    }

    if (hits.length > 0) {
        console.error(`时间口径护栏：${hits.length} 处直接用了 toISOString()（UTC、无偏移）—— 改用 @diy-agent/time 的 localISOString()/localDateKey()`);
        for (const hit of hits) console.error(`  ${hit.file}:${hit.line}  ${hit.text}`);
        console.error('确实必须 UTC 的字段：字段名带 utc 后缀 + 注释写明原因，并在该行写 `// time-caliber-ok: <理由>`。');
        process.exit(1);
    }
    console.log(`时间口径护栏 ✓（扫描 ${scanned} 个源文件，无 toISOString 违规）`);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
