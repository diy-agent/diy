#!/usr/bin/env node
// scripts/check-os-boundary.mjs —— OS 边界护栏（平台调用只许住在 @diy-agent/os 策略层）
//
// 规则（见 docs/standards/runtime-boundaries.md#os-boundary）：
//   · 平台/运行环境事实（`process.platform` / `process.arch` / `process.versions.electron` /
//     `node:os` 的 `platform()` / `arch()` / `type()`）只允许出现在 `pkgs.ts/common/os/`
//    （策略层；唯一读 `process.platform` / `process.versions.electron` 的是 os-instance.ts）；
//   · 其余 `pkgs.ts` / `apps` 源码一律走 `os.caps.*` / `os.*` 能力 API（按能力降级，不自己判平台）。
//
// 判据：
//   · 扫 `pkgs.ts/**` + `apps/**` 的源码（.ts/.tsx/.mts/.cts/.js/.mjs/.cjs）；
//   · 跳过：`pkgs.ts/common/os/`（策略层豁免）、测试（`tests/` / `__tests__/` / `*.test.*` / `*.spec.*`）、
//     依赖与产物目录（node_modules / dist / build / coverage）；
//   · 去注释、抹掉字符串**内容**（保留模板 `${}` 里的代码）后在代码上匹配令牌：
//       process.platform · process.arch · process.versions.electron · os.platform() · os.arch() · os.type()
//     （浏览器端 `navigator.platform` 不在本规则内：renderer 没有 OS 策略层，属浏览器特性检测）；
//   · 逃生口：`// os-boundary-ok: <非空理由>`（本行或上一行）。
//
// 用法：
//   ./sha.sh standards os-boundary             # 判（接 ./sha.sh check all；有越界 exit 1）
//   ./sha.sh standards os-boundary --list      # 只列不判
//   ./sha.sh standards os-boundary --self-test # 自检（正反例）

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, relative, dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCAN_ROOTS = ['pkgs.ts', 'apps'];
const ALLOWED_PREFIX = 'pkgs.ts/common/os/';
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', 'tests', '__tests__', '.git']);
const SOURCE_EXT = /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

/** 平台/运行环境事实读取令牌（代码区）：不认同形变量名 / 注释 / 字符串 */
const TOKENS = /\bprocess\.(?:platform|arch)\b|\bprocess\.versions\.electron\b|\bos\.(?:platform|arch|type)\s*\(/g;
/** `import { platform } from 'node:os'` —— 具名引入平台事实也算越界（即使从没调用） */
const NODE_OS_FACT_IMPORT = /import\s*(?:type\s*)?\{[^{}]*\}\s*from\s*['"]node:os['"]/g;
const OS_FACT_NAME = /\b(?:platform|arch|type)\b/;

const ESCAPE = /\/\/\s*os-boundary-ok\s*:\s*(\S.*)$/;

/**
 * 去注释 + 抹掉字符串内容（保留换行与列位；模板字面量 `${}` 里的代码保留）。
 * 返回的字符串与原文逐字符对齐，行号不变。
 */
export function maskNonCode(src, keepStrings = false) {
    const out = [];
    const n = src.length;
    let i = 0;
    /** 'code' 或 'tmpl'（模板字面量正文） */
    const stack = [{ kind: 'code', braceDepth: 0 }];
    const pushSpace = (ch) => out.push(ch === '\n' ? '\n' : ' ');
    /** 字符串内容：不保留时抹成空格（仅用来找 import 时保留，以匹配 `from 'node:os'`） */
    const pushString = (ch) => (keepStrings ? out.push(ch) : pushSpace(ch));
    while (i < n) {
        const ch = src[i];
        const top = stack[stack.length - 1];
        if (top.kind === 'code') {
            if (ch === '/' && src[i + 1] === '/') {
                while (i < n && src[i] !== '\n') {
                    pushSpace(src[i]);
                    i++;
                }
                continue;
            }
            if (ch === '/' && src[i + 1] === '*') {
                pushSpace(src[i]);
                pushSpace(src[i + 1]);
                i += 2;
                while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
                    pushSpace(src[i]);
                    i++;
                }
                if (i < n) {
                    pushSpace(src[i]);
                    pushSpace(src[i + 1]);
                    i += 2;
                }
                continue;
            }
            if (ch === "'" || ch === '"') {
                pushString(ch);
                i++;
                while (i < n && src[i] !== ch) {
                    if (src[i] === '\\') {
                        pushString(src[i]);
                        i++;
                        if (i < n) {
                            pushString(src[i]);
                            i++;
                        }
                        continue;
                    }
                    pushString(src[i]);
                    i++;
                }
                if (i < n) {
                    pushString(ch);
                    i++;
                }
                continue;
            }
            if (ch === '`') {
                pushString(ch);
                i++;
                stack.push({ kind: 'tmpl', braceDepth: 0 });
                continue;
            }
            if (stack.length > 1) {
                if (ch === '{') top.braceDepth++;
                else if (ch === '}') {
                    if (top.braceDepth === 0) {
                        stack.pop();
                        out.push(' ');
                        i++;
                        continue;
                    }
                    top.braceDepth--;
                }
            }
            out.push(ch);
            i++;
            continue;
        }
        // 模板字面量正文：内容抹掉；`${` 进代码、闭合反引号回代码
        if (ch === '\\') {
            pushString(ch);
            i++;
            if (i < n) {
                pushString(src[i]);
                i++;
            }
            continue;
        }
        if (ch === '`') {
            stack.pop();
            pushString(ch);
            i++;
            continue;
        }
        if (ch === '$' && src[i + 1] === '{') {
            pushString(ch);
            pushString('{');
            i += 2;
            stack.push({ kind: 'code', braceDepth: 0 });
            continue;
        }
        pushString(ch);
        i++;
    }
    return out.join('');
}

/** 该路径是否豁免（策略层 / 测试） */
export function isExempt(rel) {
    const posix = rel.split(sep).join('/');
    if (posix.startsWith(ALLOWED_PREFIX)) return true;
    if (TEST_FILE.test(posix)) return true;
    return /(?:^|\/)(?:tests|__tests__)\//.test(posix);
}

/** 单文件扫描（导出给自检；只返回未豁免文件的命中的代码区令牌）。 */
export function scanSource(src, rel) {
    if (isExempt(rel)) return [];
    const code = maskNonCode(src);
    const rawLines = src.split(/\r?\n/);
    const codeLines = code.split(/\r?\n/);
    const hits = [];
    const escapedAt = (i) => {
        const prev = i > 0 ? rawLines[i - 1] : '';
        const cur = rawLines[i] ?? '';
        return ESCAPE.test(prev) || ESCAPE.test(cur);
    };
    codeLines.forEach((line, i) => {
        TOKENS.lastIndex = 0;
        const m = TOKENS.exec(line);
        if (!m) return;
        if (escapedAt(i)) return;
        hits.push({ line: i + 1, token: m[0], snippet: (rawLines[i] ?? '').trim().slice(0, 120) });
    });
    // `import { platform } from 'node:os'`：具名读平台事实（即使没调用也算越界）
    // 字符串保留（否则匹配不到 `from 'node:os'`），注释仍已抹掉
    const codeKeepStrings = maskNonCode(src, true);
    for (const m of codeKeepStrings.matchAll(NODE_OS_FACT_IMPORT)) {
        if (!OS_FACT_NAME.test(m[0])) continue;
        const lineNo = codeKeepStrings.slice(0, m.index ?? 0).split(/\r?\n/).length;
        if (escapedAt(lineNo - 1)) continue;
        hits.push({
            line: lineNo,
            token: 'node:os platform/arch/type',
            snippet: (rawLines[lineNo - 1] ?? '').trim().slice(0, 120),
        });
    }
    return hits;
}

function walk(dir, out) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
            if (SKIP_DIRS.has(entry.name)) continue;
            walk(join(dir, entry.name), out);
        } else if (SOURCE_EXT.test(entry.name) && !TEST_FILE.test(entry.name)) {
            out.push(join(dir, entry.name));
        }
    }
    return out;
}

function selfTest() {
    const cases = [
        ['平台分支', `if (process.platform === 'win32') x();`, 1],
        ['process.arch', `const a = process.arch;`, 1],
        ['process.versions.electron', `const inElectron = process.versions.electron !== undefined;`, 1],
        ['node:os 具名引入 platform', `import { platform } from 'node:os';\nconst p = platform();`, 1],
        ['node:os type()', `import os from 'node:os';\nos.type();`, 1],
        ['node:os 其它函数不算（homedir/tmpdir）', `import { homedir, tmpdir } from 'node:os';`, 0],
        ['注释里的历史说明', `// 历史说明：以前这里读 process.platform`, 0],
        ['字符串内容不算', `const doc = '不许读 process.platform';`, 0],
        ['模板里的代码仍算', 'const p = `平台=${process.platform}`;', 1],
        ['表达式变量名不算', `const os = { platform: () => 'x' };\nos.platform;`, 0],
        ['逃生口（带理由）', `// os-boundary-ok: 用例夹具\nif (process.platform === 'win32') x();`, 0],
        ['逃生口（理由空着不算）', `// os-boundary-ok:\nif (process.platform === 'win32') x();`, 1],
    ];
    let bad = 0;
    for (const [name, src, want] of cases) {
        const got = scanSource(src, 'pkgs.ts/agent/demo/src/x.ts').length;
        if (got !== want) {
            bad += 1;
            console.error(`✗ self-test ${name}: 期望 ${want}，实得 ${got}`);
        }
    }
    const exemptCases = [
        ['策略层豁免', 'pkgs.ts/common/os/src/posix.ts', 0],
        ['tests 目录豁免', 'pkgs.ts/agent/demo/tests/x.ts', 0],
        ['测试文件豁免', 'pkgs.ts/agent/demo/src/x.test.ts', 0],
    ];
    for (const [name, rel, want] of exemptCases) {
        const got = scanSource(`const p = process.platform;`, rel).length;
        if (got !== want) {
            bad += 1;
            console.error(`✗ self-test ${name}: 期望 ${want}，实得 ${got}`);
        }
    }
    if (bad > 0) process.exit(1);
    console.log(`✓ OS 边界护栏自检通过（${cases.length + exemptCases.length} 例）`);
}

const argv = new Set(process.argv.slice(2));
if (argv.has('--self-test')) {
    selfTest();
    process.exit(0);
}

const violations = [];
for (const root of SCAN_ROOTS) {
    const abs = join(ROOT, root);
    if (!existsSync(abs)) continue;
    for (const file of walk(abs, [])) {
        const rel = relative(ROOT, file).split(sep).join('/');
        for (const hit of scanSource(readFileSync(file, 'utf8'), rel)) violations.push({ file: rel, ...hit });
    }
}

if (argv.has('--list')) {
    for (const v of violations) console.log(`${v.file}:${v.line}\t${v.token}\t${v.snippet}`);
    console.log(`\n共 ${violations.length} 处（仅列不判）`);
    process.exit(0);
}

if (violations.length > 0) {
    console.error(`✗ OS 边界被越过：${violations.length} 处（平台调用只许住在 @diy-agent/os 策略层）\n`);
    for (const v of violations) console.error(`  ${v.file}:${v.line}  ${v.token}  ${v.snippet}`);
    console.error(
        '\n处置：改用 @diy-agent/os 的能力位 / 策略方法（os.caps.* · os.resolveShells() · os.openUrlCommand()…）；' +
            '确需在策略层外特判的写「// os-boundary-ok: <理由>」。',
    );
    process.exit(1);
}
console.log('[check-os-boundary] ✓ 通过：平台调用只存在于 @diy-agent/os 策略层');
