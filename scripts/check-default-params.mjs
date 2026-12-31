#!/usr/bin/env node
// scripts/check-default-params.mjs —— 「危险参数不得有默认」护栏（Work #260 u2；接 ./sha.sh check all）
//
// 判据与正反例的**真源**在 `docs/standards/default-params.md#default-params`；这里只放实现。
// 盘点依据：`docs/plans/2026-12-29-default-params-audit.md`（#260 u1）。
//
// 四条机器判据（任一命中即违规）：
//   R1 prod-home-default   生产数据根缺省：`prodHomeDir()` / `join(homedir(), '.diy')` /
//                          `process.env.HOME … '.diy'` —— 漏传 `--home` 就静默落到生产根。
//   R2 sensitive-default   危险参数带 schema 默认：`home` / `dryRun` / `closed` / `approvalMode` /
//                          `tools` / `keepTurns` / `backupBeforeMigrate` / `autoSettle` / `retention` /
//                          `dbPath` / `modelConfigPath` / `human` / `agentId` / `parentBotId` 的
//                          `.default(…)`；以及任何 `.default('production')`（mode 缺省生产）。
//   R3 library-env-read    库内（`pkgs.ts/` 生产源码）直接读 `process.env` —— env 只许入口一处
//                          读取后显式注入；库内自己读 env 兜底 = 第二套配置真源。
//   R4 default-const       新增 `const DEFAULT_*` 常量（纯展示 UI 目录 `pkgs.ts/ui/**` 除外）——
//                          默认值必须是白名单分类（内部调优 / 只读 limit / 展示），并写明理由。
//
//   · 存量：`scripts/default-params-baseline.txt` **按文件钉数、只许减**（`--by-file` 生成）
//   · 增量：基线之外任何命中 ⇒ ✗（新文件没有「存量」可推）
//   · 逃生口：`// default-params-ok: <非空理由>`（本行或上一行）—— 理由空着不算数
//   · 范围：`pkgs.ts/` + `apps/` 的 .ts/.tsx/.mts 生产源码（排除 tests / dist / build /
//     node_modules / 包内 scripts 目录 / `pkgs.ts/test` 测试包）
//
// 用法（面向人/bot 走 ./sha.sh standards default-params）：
//   node scripts/check-default-params.mjs              # 判（超基线即 exit 1）
//   node scripts/check-default-params.mjs --self-test  # 正反例自检
//   node scripts/check-default-params.mjs --list       # 只列不判
//   node scripts/check-default-params.mjs --by-file    # 每文件计数（刷新基线用）

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BASELINE_FILE = join(ROOT, 'scripts/default-params-baseline.txt');
const SCAN_DIRS = [join(ROOT, 'pkgs.ts'), join(ROOT, 'apps')];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.git']);
/** 纯展示 UI 目录：`DEFAULT_*` 常量（布局 / 列宽 / 文案）不算危险默认（R4 白名单） */
const UI_WHITELIST_PREFIX = 'pkgs.ts/ui/';
/** 测试包（放测试夹具，不是生产库代码） */
const TEST_PACKAGE_PREFIX = 'pkgs.ts/test/';

/** 逃生口：本行或上一行有 `// default-params-ok: <理由>`（理由必须非空）。 */
const OK_RE = /\/\/\s*default-params-ok:\s*(\S.*)$/;

/** R1：生产数据根缺省 */
const PROD_HOME_PATTERNS = [
    { re: /prodHomeDir\s*\(/g, skip: (line) => /function\s+prodHomeDir\s*\(/.test(line) },
    { re: /homedir\s*\(\s*\)\s*,\s*['"]\.diy['"]/g },
    { re: /process\.env(?:\.HOME\b|\[['"]HOME['"]\]).{0,120}?['"]\.diy['"]/g },
];

/** R2：不得带 schema 默认的危险参数名 */
export const SENSITIVE_DEFAULT_KEYS = new Set([
    'home',
    'dryRun',
    'closed',
    'approvalMode',
    'tools',
    'keepTurns',
    'backupBeforeMigrate',
    'autoSettle',
    'autoSettleHomeMigration',
    'retention',
    'dbPath',
    'modelConfigPath',
    'human',
    'agentId',
    'parentBotId',
]);

/** R2：任何字段的 `.default('production')` 都是「漏传即生产」 */
const PRODUCTION_DEFAULT_RE = /\.default\(\s*['"]production['"]\s*\)/g;

/** R3：库内直接读 process.env */
const ENV_READ_RE = /process\.env\b/g;

/** R4：`const DEFAULT_*` 常量声明 */
const DEFAULT_CONST_RE = /^\s*(?:export\s+)?const\s+DEFAULT_[A-Z0-9_]+\s*[:=]/;

/**
 * 只掩注释、**保留字符串** —— 判据既看代码（`process.env`）也看字符串字面量（`'.diy'`）。
 * 等长替换，行号与偏移不变。
 */
export function maskComments(src) {
    let out = '';
    let quote = null;
    let i = 0;
    while (i < src.length) {
        const ch = src[i];
        const next = src[i + 1];
        if (quote !== null) {
            if (ch === '\\') {
                out += ch + (src[i + 1] ?? '');
                i += 2;
                continue;
            }
            if (ch === quote) quote = null;
            out += ch;
            i++;
            continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') {
            quote = ch;
            out += ch;
            i++;
            continue;
        }
        if (ch === '/' && next === '/') {
            while (i < src.length && src[i] !== '\n') {
                out += ' ';
                i++;
            }
            continue;
        }
        if (ch === '/' && next === '*') {
            while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
                out += src[i] === '\n' ? '\n' : ' ';
                i++;
            }
            out += '  ';
            i += 2;
            continue;
        }
        out += ch;
        i++;
    }
    return out;
}

/** 找到某个 `.default(` 命中归属的属性名：同行的最后一个 `key:`，或向上最近的属性起始行 */
function owningKey(maskedLines, lineIndex, offsetInLine) {
    const before = maskedLines[lineIndex].slice(0, offsetInLine);
    const sameLine = [...before.matchAll(/([A-Za-z_$][\w$]*)\s*:/g)];
    if (sameLine.length > 0) return sameLine[sameLine.length - 1][1];
    for (let j = lineIndex - 1; j >= Math.max(0, lineIndex - 10); j--) {
        const line = maskedLines[j];
        if (/^\s*[}\])]/.test(line)) break;
        const match = /^\s*([A-Za-z_$][\w$]*)\s*:/.exec(line);
        if (match !== null) return match[1];
        // 属性表达式链：`mode: z` / 下一行 `.enum(...)` —— 其余非链式行直接停
        if (!/^\s*[.\w]/.test(line) && line.trim() !== '') break;
    }
    return null;
}

/** 一个文件里的全部命中（已扣除注释与逃生口），每条 { rule, line, detail } */
export function findHits(rel, text) {
    const lines = text.split(/\r?\n/);
    const masked = maskComments(text).split(/\r?\n/);
    const hits = [];
    const escaped = (index) => OK_RE.test(lines[index] ?? '') || OK_RE.test(lines[index - 1] ?? '');

    masked.forEach((line, index) => {
        // R1 生产数据根缺省
        for (const { re, skip } of PROD_HOME_PATTERNS) {
            re.lastIndex = 0;
            let match;
            while ((match = re.exec(line)) !== null) {
                if (skip !== undefined && skip(lines[index] ?? '')) continue;
                if (escaped(index)) continue;
                hits.push({ rule: 'R1 prod-home-default', line: index + 1, detail: match[0].trim().slice(0, 80) });
            }
        }
        // R2 危险参数 schema 默认
        for (const re of [PRODUCTION_DEFAULT_RE]) {
            re.lastIndex = 0;
            let match;
            while ((match = re.exec(line)) !== null) {
                if (escaped(index)) continue;
                hits.push({ rule: 'R2 sensitive-default', line: index + 1, detail: `mode 缺省 production：${match[0]}` });
            }
        }
        const defaultRe = /\.default\s*\(/g;
        let defaultMatch;
        while ((defaultMatch = defaultRe.exec(line)) !== null) {
            const key = owningKey(masked, index, defaultMatch.index);
            if (key === null || !SENSITIVE_DEFAULT_KEYS.has(key)) continue;
            if (escaped(index)) continue;
            hits.push({
                rule: 'R2 sensitive-default',
                line: index + 1,
                detail: `${key} 带 .default(...)`,
            });
        }
        // R3 库内读 process.env（只在 pkgs.ts/ 生产库代码）
        if (rel.startsWith('pkgs.ts/')) {
            ENV_READ_RE.lastIndex = 0;
            let match;
            while ((match = ENV_READ_RE.exec(line)) !== null) {
                if (escaped(index)) continue;
                hits.push({ rule: 'R3 library-env-read', line: index + 1, detail: 'process.env' });
            }
        }
        // R4 新增 DEFAULT_* 常量（UI 纯展示目录白名单除外）
        if (!rel.startsWith(UI_WHITELIST_PREFIX) && DEFAULT_CONST_RE.test(line)) {
            if (!escaped(index)) {
                const decl = /const\s+(DEFAULT_[A-Z0-9_]+)/.exec(line);
                hits.push({
                    rule: 'R4 default-const',
                    line: index + 1,
                    detail: decl === null ? 'DEFAULT_* 常量' : `${decl[1]} 常量`,
                });
            }
        }
    });
    return hits;
}

function walk(dir, out = []) {
    let names;
    try {
        names = readdirSync(dir);
    } catch {
        return out;
    }
    for (const name of names) {
        const full = join(dir, name);
        if (SKIP_DIRS.has(name)) continue;
        const stat = statSync(full);
        if (stat.isDirectory()) {
            walk(full, out);
        } else if (/\.(ts|tsx|mts)$/.test(name) && !/\.(test|spec)\.(ts|tsx|mts)$/.test(name)) {
            out.push(full);
        }
    }
    return out;
}

function scan() {
    const byFile = new Map();
    for (const dir of SCAN_DIRS) {
        for (const file of walk(dir)) {
            const rel = relative(ROOT, file).split(sep).join('/');
            if (rel.includes('/tests/') || rel.startsWith('tests/')) continue;
            if (rel.startsWith(TEST_PACKAGE_PREFIX)) continue;
            if (rel.includes('/scripts/')) continue; // 包内开发脚本不是生产源码
            const hits = findHits(rel, readFileSync(file, 'utf8'));
            if (hits.length > 0) byFile.set(rel, hits);
        }
    }
    return byFile;
}

/** 基线：`path count` 一行一条，`#` 开头是注释。 */
export function parseBaseline(text) {
    const baseline = new Map();
    for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (trimmed === '' || trimmed.startsWith('#')) continue;
        const [path, count] = trimmed.split(/\s+/);
        if (path !== undefined && count !== undefined) baseline.set(path, Number(count));
    }
    return baseline;
}

function loadBaseline() {
    if (!existsSync(BASELINE_FILE)) return { baseline: new Map(), missing: true };
    return { baseline: parseBaseline(readFileSync(BASELINE_FILE, 'utf8')), missing: false };
}

function selfTest() {
    const cases = [
        // R1
        ['const home = input.home ?? prodHomeDir();', 'a.ts', 1, 'R1：?? prodHomeDir() 必须命中'],
        ['function prodHomeDir(): string { return x; }', 'a.ts', 0, 'R1：定义行本身不算'],
        ["const home = input.home ?? join(homedir(), '.diy');", 'a.ts', 1, "R1：homedir/.diy 兜底必须命中"],
        ["const h = join(process.env['HOME'] ?? '.', '.diy');", 'a.ts', 1, 'R1：$HOME 拼 .diy 必须命中'],
        ["// prodHomeDir()\nconst x = 1;", 'a.ts', 0, 'R1：注释里的例子不算'],
        ["const home = input.home ?? prodHomeDir(); // default-params-ok: 迁移工具显式目标", 'a.ts', 0, 'R1：逃生口'],
        // R2
        ["closed: z.boolean().default(true).describe('x'),", 'a.ts', 1, 'R2：closed 带 default 必须命中'],
        ["  mode: z\n    .enum(ENV_VALUES)\n    .default('production'),", 'a.ts', 1, "R2：mode .default('production') 必须命中"],
        ["mode: z.enum(ENV_VALUES).default('development'),", 'a.ts', 0, 'R2：development 缺省（安全方向）放行'],
        ['const dryRun = z.boolean().default(false);', 'a.ts', 0, 'R2：非 key: 属性的 default 不误报（无属性名）'],
        ["dryRun: z.boolean().default(false).cliOption({ desc })", 'a.ts', 1, 'R2：dryRun 默认 false 必须命中'],
        ['limit: z.number().default(20),', 'a.ts', 0, 'R2：只读 limit 可留默认（不在敏感名单）'],
        // R3
        ['const x = process.env.DIY_HOME;', 'pkgs.ts/app/x.ts', 1, 'R3：库内读 env 必须命中'],
        ['const x = process.env.DIY_HOME;', 'apps/diy/server/x.ts', 0, 'R3：apps 入口层读 env 放行'],
        ['const x = process.env.DIY_HOME; // default-params-ok: 入口读取后注入', 'pkgs.ts/app/x.ts', 0, 'R3：逃生口'],
        // R4
        ['export const DEFAULT_STALL = { firstMs: 1 };', 'pkgs.ts/agent/a.ts', 1, 'R4：新增 DEFAULT_* 必须命中'],
        ['export const DEFAULT_LAYOUT = { cols: 3 };', 'pkgs.ts/ui/entity-chat/a.ts', 0, 'R4：纯展示 UI 目录白名单放行'],
        ['// default-params-ok: 日志截断（纯内部调优）\nexport const DEFAULT_MAX_CHARS = 4000;', 'pkgs.ts/agent/a.ts', 0, 'R4：白名单分类 + 逃生口'],
        ['export const DEFAULT_X = 1; // default-params-ok:', 'pkgs.ts/agent/a.ts', 1, 'R4：空理由不算逃生口'],
    ];
    let bad = 0;
    for (const [src, rel, want, name] of cases) {
        const got = findHits(rel, src).length;
        if (got !== want) {
            bad += 1;
            console.error(`✗ 自检失败：${name}（期望 ${want} 命中，实得 ${got}）`);
        }
    }
    if (bad === 0) console.log(`✓ 自检通过（${cases.length} 个正反例）`);
    return bad === 0;
}

function main() {
    const argv = process.argv.slice(2);
    if (argv.includes('--self-test')) process.exit(selfTest() ? 0 : 1);

    const byFile = scan();
    const total = [...byFile.values()].reduce((sum, hits) => sum + hits.length, 0);

    if (argv.includes('--by-file')) {
        const lines = [
            '# 默认参数治理存量基线（棘轮：只许减，不许往上调）—— Work #260 u2',
            '# 生成：./sha.sh standards default-params --by-file',
            '# 判据与白名单见 docs/standards/default-params.md#default-params',
            ...[...byFile.entries()]
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([path, hits]) => `${path} ${hits.length}`),
        ];
        writeFileSync(BASELINE_FILE, `${lines.join('\n')}\n`, 'utf8');
        console.log(`✓ 已写基线：${byFile.size} 个文件 / ${total} 处 → scripts/default-params-baseline.txt`);
        process.exit(0);
    }

    if (argv.includes('--list')) {
        for (const [path, hits] of [...byFile.entries()].sort()) {
            for (const hit of hits) console.log(`${path}:${hit.line}  [${hit.rule}] ${hit.detail}`);
        }
        console.log(`\n共 ${byFile.size} 个文件 / ${total} 处`);
        process.exit(0);
    }

    const { baseline, missing } = loadBaseline();
    if (missing) {
        console.error('✗ 基线文件不存在：scripts/default-params-baseline.txt —— 先生成基线');
        process.exit(1);
    }

    const problems = [];
    const shrunk = [];
    for (const [path, hits] of byFile) {
        const allowed = baseline.get(path);
        if (allowed === undefined) {
            for (const hit of hits) problems.push(`${path}:${hit.line}  [${hit.rule}] ${hit.detail}（新文件不许有危险默认）`);
        } else if (hits.length > allowed) {
            const extra = hits.slice(allowed);
            for (const hit of extra) {
                problems.push(`${path}:${hit.line}  [${hit.rule}] ${hit.detail}（基线 ${allowed}，现有 ${hits.length}）`);
            }
        } else if (hits.length < allowed) {
            shrunk.push(`${path}：${allowed} → ${hits.length}`);
        }
    }
    for (const [path, allowed] of baseline) {
        if (!byFile.has(path) && allowed > 0) shrunk.push(`${path}：${allowed} → 0（文件已无危险默认）`);
    }

    if (problems.length > 0) {
        for (const problem of problems) console.error(`✗ ${problem}`);
        console.error(`\n共 ${problems.length} 处超出基线。修法：改成必传 / 入口注入 / 显式配置（docs/standards/default-params.md）；`);
        console.error('确属白名单分类的，加 `// default-params-ok: <理由>`；**不要往上调基线**。');
        process.exit(1);
    }
    if (shrunk.length > 0) {
        console.log('基线偏大（改好了就把数字调小：./sha.sh standards default-params --by-file）：');
        for (const item of shrunk) console.log(`  ${item}`);
    }
    console.log(`✓ 默认参数规范通过（${byFile.size} 个文件 / ${total} 处存量，均在基线内）`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
