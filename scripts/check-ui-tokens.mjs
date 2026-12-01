#!/usr/bin/env node
// scripts/check-ui-tokens.mjs —— 「UI 只用语义变量与 Tailwind 刻度」护栏（##52；接 ./sha.sh check all）
//
// 判据与正反例的**真源**在 `docs/standards/ui-tokens.md#ui-tokens`；这里只放实现。
//
// 判据：组件代码里出现**任意值** `xxx-[…]`（`bg-[#888]` / `text-[13px]` / `h-[38px]` /
// `rounded-[7px]` / `p-[10px]` …）即违反。
//
//   变体选择器不算：`data-[size=default]:` / `min-[900px]:` / `has-[.x]:` 后面跟 `:`，
//   它们是「什么时候生效」，不是「用什么值」—— 用 `(?!:)` 排除。
//
//   · 存量：`scripts/ui-tokens-baseline.txt` **按文件钉数、只许减**（`--by-file` 生成）
//   · 增量：基线之外任何命中 ⇒ ✗（新文件没有「存量」可推）
//   · 逃生口：`// ui-token-ok: <非空理由>`（本行或上一行）—— 理由空着不算数
//
// 白名单（用户 2026-12-01 裁）：`pkgs.ts/ui/shadcn/src/components/ui/**` **整目录不判**。
// 那是上游 shadcn 组件，实测只有 7 处任意值（开关轨道 w-[32px]/h-[14px]、勾选框 rounded-[4px]、
// 箭头 rounded-[2px]、tab 列表 p-[3px]、菜单 min-w-[96px]），全是组件几何细节，改成 token 会失真。
// ⚠️ 这是**唯一的整目录例外**（总纲元规则 3 要求不做整文件豁免）：新增白名单必须过 review，
// 并在 docs/standards/ui-tokens.md 里补一行理由 + 数量。
//
// 扫描范围：`apps/` + `pkgs.ts/ui`（排除 dist / build / node_modules / 测试文件）。
//
// 用法：
//   node scripts/check-ui-tokens.mjs              # 判（超基线即 exit 1）
//   node scripts/check-ui-tokens.mjs --self-test  # 正反例自检
//   node scripts/check-ui-tokens.mjs --list       # 只列不判
//   node scripts/check-ui-tokens.mjs --by-file    # 每文件计数（刷新基线用）

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BASELINE_FILE = join(ROOT, 'scripts/ui-tokens-baseline.txt');
const SCAN_DIRS = [join(ROOT, 'apps'), join(ROOT, 'pkgs.ts/ui')];
/** 唯一的整目录例外（理由见头注） */
const WHITELIST_DIRS = [join(ROOT, 'pkgs.ts/ui/shadcn/src/components/ui')];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.git']);

/**
 * 任意值：`前缀-[内容]`，且后面**不是** `:`（排除 data-[…]: / min-[…]: 这类变体）。
 * `(?<![A-Za-z0-9_-])` 防止 `group-data-[x]` 的尾巴被当成前缀。
 */
const ARBITRARY_RE = /(?<![A-Za-z0-9_-])[a-z][a-z0-9-]*-\[[^\]]+\](?!:)/g;
/** 逃生口：本行或上一行有 `// ui-token-ok: <理由>`（理由必须非空）。 */
const OK_RE = /\/\/\s*ui-token-ok:\s*(\S.*)$/;

/**
 * 只掩注释、**保留字符串** —— Tailwind class 全在字符串里，用 maskNonCode（连字符串一起掩）
 * 会让这条护栏永远零命中。等长替换，行号与偏移不变。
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

/** 一个文件里的任意值命中（行号 + 片段），已扣除逃生口与注释。 */
export function findArbitrary(text) {
    const lines = text.split(/\r?\n/);
    const masked = maskComments(text).split(/\r?\n/);
    const hits = [];
    masked.forEach((line, index) => {
        ARBITRARY_RE.lastIndex = 0;
        let match;
        while ((match = ARBITRARY_RE.exec(line)) !== null) {
            const cur = lines[index] ?? '';
            const prev = lines[index - 1] ?? '';
            if (OK_RE.test(cur) || OK_RE.test(prev)) continue;
            hits.push({ line: index + 1, token: match[0], text: cur.trim().slice(0, 120) });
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
        if (WHITELIST_DIRS.some((white) => full === white || full.startsWith(`${white}${sep}`))) continue;
        const stat = statSync(full);
        if (stat.isDirectory()) walk(full, out);
        else if (/\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name)) out.push(full);
    }
    return out;
}

function scan() {
    const byFile = new Map();
    for (const dir of SCAN_DIRS) {
        for (const file of walk(dir)) {
            const rel = relative(ROOT, file).split(sep).join('/');
            const hits = findArbitrary(readFileSync(file, 'utf8'));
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
        ['const a = "bg-[#888]";', 1, '任意色必须命中'],
        ['const a = "text-[13px]";', 1, '任意字号必须命中'],
        ['const a = "rounded-[7px] p-[10px]";', 2, '任意圆角与内边距必须命中'],
        ['const a = "bg-background text-muted-foreground h-8 rounded-lg";', 0, '语义变量与刻度不算'],
        ['const a = "data-[size=default]:h-8 min-[900px]:w-full";', 0, '变体选择器不算'],
        ['const a = "data-[size=sm]:h-[14px]";', 1, '变体里的任意值仍要命中'],
        ['// 反例：bg-[#888]\nconst a = "bg-background";', 0, '注释里的例子不算'],
        ['const a = "p-[3px]"; // ui-token-ok: tab 列表内衬比 p-1 紧', 0, '逃生口（同行）'],
        ['// ui-token-ok: 视觉稿指定\nconst a = "w-[420px]";', 0, '逃生口（上一行）'],
        ['const a = "w-[420px]"; // ui-token-ok:', 1, '空理由不算逃生口'],
        ['const a = "bg-[url(/x.png)]";', 1, '任意背景图也是任意值'],
    ];
    let bad = 0;
    for (const [src, want, name] of cases) {
        const got = findArbitrary(src).length;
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
            '# UI 任意值存量基线（棘轮：只许减，不许往上调）—— ##52',
            '# 生成：node scripts/check-ui-tokens.mjs --by-file',
            '# 判据与白名单见 docs/standards/ui-tokens.md#ui-tokens',
            ...[...byFile.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([path, hits]) => `${path} ${hits.length}`),
        ];
        writeFileSync(BASELINE_FILE, `${lines.join('\n')}\n`, 'utf8');
        console.log(`✓ 已写基线：${byFile.size} 个文件 / ${total} 处 → scripts/ui-tokens-baseline.txt`);
        process.exit(0);
    }

    if (argv.includes('--list')) {
        for (const [path, hits] of [...byFile.entries()].sort()) {
            for (const hit of hits) console.log(`${path}:${hit.line}  ${hit.token}`);
        }
        console.log(`\n共 ${byFile.size} 个文件 / ${total} 处`);
        process.exit(0);
    }

    const { baseline, missing } = loadBaseline();
    if (missing) {
        console.error('✗ 基线文件不存在：scripts/ui-tokens-baseline.txt —— 先跑 node scripts/check-ui-tokens.mjs --by-file');
        process.exit(1);
    }

    const problems = [];
    const shrunk = [];
    for (const [path, hits] of byFile) {
        const allowed = baseline.get(path);
        if (allowed === undefined) {
            for (const hit of hits) problems.push(`${path}:${hit.line}  ${hit.token}（新文件不许有任意值）`);
        } else if (hits.length > allowed) {
            const extra = hits.slice(allowed);
            for (const hit of extra) problems.push(`${path}:${hit.line}  ${hit.token}（基线 ${allowed}，现有 ${hits.length}）`);
        } else if (hits.length < allowed) {
            shrunk.push(`${path}：${allowed} → ${hits.length}`);
        }
    }
    for (const [path, allowed] of baseline) {
        if (!byFile.has(path) && allowed > 0) shrunk.push(`${path}：${allowed} → 0（文件已无任意值）`);
    }

    if (problems.length > 0) {
        for (const problem of problems) console.error(`✗ ${problem}`);
        console.error(`\n共 ${problems.length} 处超出基线。修法：换成语义变量 / Tailwind 刻度（docs/standards/ui-tokens.md）；`);
        console.error('确实必须是任意值的，加 `// ui-token-ok: <理由>`；**不要往上调基线**。');
        process.exit(1);
    }
    if (shrunk.length > 0) {
        console.log(`基线偏大（改好了就把数字调小：node scripts/check-ui-tokens.mjs --by-file）：`);
        for (const item of shrunk) console.log(`  ${item}`);
    }
    console.log(`✓ UI token 规范通过（${byFile.size} 个文件 / ${total} 处存量，均在基线内）`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
