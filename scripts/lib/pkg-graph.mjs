// scripts/lib/pkg-graph.mjs —— 包图两条机检（check-pkg-imports / check-barrel-closure）共用底层。
//
// 为什么单独一处（同 source-scan.mjs 的理由）：两条脚本都要「从 TS/JS 源码里抽模块引用」+
// 「发现 workspace 包」。各抄一份解析器就是两份会各自腐坏的判据。实现只此一份。
//
// 口径（两条脚本都按这一份）：
//   · 引用来源 = 静态 `import … from "x"` / 副作用 `import "x"` / `export … from "x"` /
//     字面量动态 `import("x")`（require 不扫：仓内已无 CJS require，需要时在这里补）。
//   · `import type` / `export type` / 全部绑定都带 `type` 的 `import { type A }` 记为**类型引用**
//     （typeOnly=true）；其余记为值引用。两条检查对 type 的口径不同，各自头注写明。
//   · 注释 / 字符串里的「import …」不算：先用 source-scan 的 maskNonCode 掩掉再定位关键字。

import { readFileSync, readdirSync, statSync, globSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { maskNonCode } from './source-scan.mjs';

const IDENT_CHAR = /[A-Za-z0-9_$]/;
const SOURCE_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
// 注意：不跳 `lib` —— `pkgs.ts/ui/shadcn/src/lib`、`apps/diy2/src/lib` 是正经源码目录（不是产物）。
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', '.vite', '.cache', '.turbo']);

const isWordAt = (text, i, word) =>
    text.startsWith(word, i) &&
    !IDENT_CHAR.test(text[i - 1] ?? '') &&
    !IDENT_CHAR.test(text[i + word.length] ?? '');

const skipWs = (text, i) => {
    let j = i;
    while (j < text.length && /\s/.test(text[j])) j += 1;
    return j;
};

/** 读一个引号字符串字面量；返回 { value, end } 或 null。 */
function readQuote(src, i) {
    const q = src[i];
    if (q !== '"' && q !== "'") return null;
    let j = i + 1;
    let value = '';
    while (j < src.length) {
        if (src[j] === '\\') {
            value += src[j + 1] ?? '';
            j += 2;
            continue;
        }
        if (src[j] === q) return { value, end: j + 1 };
        if (src[j] === '\n') return null; // 跨行的引号串不像模块 specifier，放弃
        value += src[j];
        j += 1;
    }
    return null;
}

/** 按顶层逗号切分（`{ type A, B }` 里的花括号 / 尖括号不切）。 */
function splitTopLevelCommas(text) {
    const parts = [];
    let depth = 0;
    let cur = '';
    for (const ch of text) {
        if (ch === '{' || ch === '<' || ch === '(' || ch === '[') depth += 1;
        else if (ch === '}' || ch === '>' || ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
        if (ch === ',' && depth === 0) {
            parts.push(cur);
            cur = '';
        } else cur += ch;
    }
    parts.push(cur);
    return parts.filter((p) => p.trim() !== '');
}

function allBindingsTypeOnly(clause) {
    const m = clause.match(/^\{([\s\S]*)\}$/);
    if (!m) return false;
    const inner = m[1].trim();
    if (inner === '') return true;
    return splitTopLevelCommas(inner).every((b) => /^type\s+\S/.test(b.trim()));
}

function clauseIsTypeOnly(kw, clause) {
    const c = clause.trim();
    if (/^type\s/.test(c)) return true; // import type … / export type … from
    if (c.startsWith('{')) return allBindingsTypeOnly(c);
    if (kw === 'export') return false; // export * from / export * as ns from
    return false; // default / namespace / 混合绑定都是值
}

/** 解析从 kwIndex 开始的一条 import/export 语句；不是模块引用语句时返回 null。 */
function parseStaticStatement(src, masked, kwIndex, kw) {
    // 跳过空白要看**原文**：masked 里字符串被换成空格，idx 会一路跳过引号串
    let i = kwIndex + kw.length;
    i = skipWs(src, i);
    if (kw === 'import') {
        if (masked[i] === '(' || masked[i] === '.') return null; // 动态 import / import.meta
        if (src[i] === '"' || src[i] === "'") {
            const q = readQuote(src, i);
            return q ? { spec: q.value, typeOnly: false, kind: 'import', index: kwIndex } : null;
        }
    } else {
        // export 只看 re-export 语法：export type … from / export { … } from / export * from
        if (!/^(?:type\s+)?(?:\{|\*)/.test(masked.slice(i))) return null;
    }

    let depth = 0;
    let j = i;
    const limit = Math.min(masked.length, i + 4000);
    while (j < limit) {
        const ch = masked[j];
        if (ch === '{') {
            depth += 1;
            j += 1;
            continue;
        }
        if (ch === '}') {
            depth = Math.max(0, depth - 1);
            j += 1;
            continue;
        }
        if (depth === 0) {
            if (ch === ';') return null;
            // 撞到下一条顶层语句（无分号写法兜底）
            if (j > i && (isWordAt(masked, j, 'import') || isWordAt(masked, j, 'export'))) return null;
            if (isWordAt(masked, j, 'from')) {
                const k = skipWs(src, j + 4);
                if (src[k] === '"' || src[k] === "'") {
                    const q = readQuote(src, k);
                    if (q) {
                        const clause = masked.slice(i, j).trim();
                        return {
                            spec: q.value,
                            typeOnly: clauseIsTypeOnly(kw, clause),
                            kind: kw,
                            index: kwIndex,
                        };
                    }
                }
            }
        }
        j += 1;
    }
    return null;
}

/**
 * 抽一份 TS/JS 源码里的全部模块引用。
 * 返回 [{ spec, typeOnly, kind: 'import'|'export'|'dynamic', index }]（index = 关键字在原文的偏移）。
 */
export function extractModuleRefs(src) {
    const masked = maskNonCode(src);
    const refs = [];
    const STATIC_RE = /(?:^|(?<=\n))[ \t]*(import|export)\b/g;
    for (const m of masked.matchAll(STATIC_RE)) {
        const kw = m[1];
        const kwIndex = m.index + m[0].length - kw.length;
        const ref = parseStaticStatement(src, masked, kwIndex, kw);
        if (ref) refs.push(ref);
    }
    // 字面量动态 import('…')（行内 / 任意位置）；注释 / 字符串里的用 masked 原文核对过滤
    const DYN_RE = /\bimport\s*\(\s*(['"])([^'"]+)\1\s*\)/g;
    for (const m of src.matchAll(DYN_RE)) {
        if (masked.slice(m.index, m.index + 6) !== 'import') continue;
        refs.push({ spec: m[2], typeOnly: false, kind: 'dynamic', index: m.index });
    }
    return refs.sort((a, b) => a.index - b.index);
}

/** specifier → 包名；相对路径 / 协议 / 绝对路径返回 null。 */
export function packageNameOf(spec) {
    if (!spec || spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('#') || spec.startsWith('\\')) return null;
    if (spec.includes(':')) return null; // node:fs / data: / https:
    const parts = spec.split('/');
    if (spec.startsWith('@')) return parts.length >= 2 ? parts.slice(0, 2).join('/') : null;
    return parts[0] || null;
}

/** 偏移 → 1-based 行号。 */
export function lineOf(src, index) {
    let line = 1;
    for (let i = 0; i < index && i < src.length; i += 1) if (src[i] === '\n') line += 1;
    return line;
}

/** 按根 package.json 的 workspaces（支持组/包 这类多层通配）发现全部 workspace 包。 */
export function loadWorkspacePackages(root) {
    const rootPkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    const patterns = Array.isArray(rootPkg.workspaces) ? rootPkg.workspaces : [];
    const byDir = new Map();
    for (const pattern of patterns) {
        for (const relPj of globSync(join(pattern, 'package.json'), { cwd: root })) {
            const dir = join(root, dirname(relPj));
            if (byDir.has(dir)) continue;
            let pkg;
            try {
                pkg = JSON.parse(readFileSync(join(root, relPj), 'utf8'));
            } catch {
                continue; // 坏 package.json 不是这两条脚本的事（check-pkg-visibility 会报）
            }
            byDir.set(dir, {
                name: typeof pkg.name === 'string' && pkg.name ? pkg.name : relative(root, dir),
                dir,
                rel: relative(root, dir).split(sep).join('/'),
                pkg,
            });
        }
    }
    return [...byDir.values()].sort((a, b) => a.name.localeCompare(b.name));
}

const isFile = (p) => {
    try {
        return statSync(p).isFile();
    } catch {
        return false;
    }
};

/** 递归列一个包目录下的源码文件（跳过 node_modules / dist / build 等产物与依赖目录）。 */
export function walkSourceFiles(dir) {
    const out = [];
    const stack = [dir];
    while (stack.length > 0) {
        const cur = stack.pop();
        let entries;
        try {
            entries = readdirSync(cur, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries) {
            if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
            const p = join(cur, entry.name);
            if (entry.isDirectory()) stack.push(p);
            else if (entry.isFile()) {
                const dot = entry.name.lastIndexOf('.');
                if (dot >= 0 && SOURCE_EXTS.has(entry.name.slice(dot))) out.push(p);
            }
        }
    }
    return out.sort();
}

function tryFile(base) {
    const candidates = [base];
    for (const ext of ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json']) {
        candidates.push(base + ext);
    }
    for (const seg of ['index.ts', 'index.tsx', 'index.mts', 'index.js', 'index.mjs']) {
        candidates.push(join(base, seg));
    }
    for (const c of candidates) {
        if (isFile(c)) return c;
    }
    // TS ESM：源码里写 './foo.js'，真文件是 './foo.ts'
    if (/\.[cm]?jsx?$/.test(base)) {
        const stem = base.replace(/\.[cm]?jsx?$/, '');
        for (const ext of ['.ts', '.tsx', '.mts', '.cts']) {
            if (isFile(stem + ext)) return stem + ext;
        }
    }
    return null;
}

/** `.dist/…js` / `./lib/…js` 这类产物路径 → 对应的 `./src/…ts`（存在才映射）。 */
function mapArtifactToSource(dir, target) {
    if (typeof target !== 'string') return null;
    const p = resolve(dir, target);
    // 只看**顶层** ./dist/ 或 ./lib/（产物目录）—— ./src/lib/… 是正经源码目录，别误映射
    if (target.startsWith('./dist/') || target.startsWith('./lib/')) {
        const srcPath = p.replace(`${sep}dist${sep}`, `${sep}src${sep}`).replace(`${sep}lib${sep}`, `${sep}src${sep}`);
        const stem = srcPath.replace(/\.[cm]?jsx?$/, '');
        for (const ext of ['.ts', '.tsx', '.mts', '.cts']) if (isFile(stem + ext)) return stem + ext;
        if (isFile(srcPath)) return srcPath;
    }
    return isFile(p) ? p : null;
}

function exportValueCandidates(value) {
    if (typeof value === 'string') return [value];
    if (value && typeof value === 'object') {
        const order = ['types', 'import', 'default', 'require'];
        const out = [];
        for (const key of order) if (typeof value[key] === 'string') out.push(value[key]);
        return out;
    }
    return [];
}

/**
 * 解析包里某个 exports 子路径（`subpath` 为空 = `.`）到**源码文件**。
 * 优先 types（指 src 的那份），其次 default/import 并尝试把 dist 映射回 src。
 */
export function resolveExportSource(pkgDir, pkg, subpath = '') {
    const exportsField = pkg.exports;
    const key = subpath ? `./${subpath}` : '.';
    const targets = [];
    if (typeof exportsField === 'string') {
        if (key === '.') targets.push(exportsField);
    } else if (exportsField && typeof exportsField === 'object') {
        if (Object.hasOwn(exportsField, key)) {
            targets.push(...exportValueCandidates(exportsField[key]));
        } else {
            // 通配子路径（`./*` 这类）
            for (const [pattern, value] of Object.entries(exportsField)) {
                if (!pattern.includes('*')) continue;
                const re = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '(.+)')}$`);
                const m = key.match(re);
                if (!m) continue;
                for (const t of exportValueCandidates(value)) targets.push(t.replace('*', m[1]));
            }
        }
    }
    if (key === '.') {
        if (typeof pkg.types === 'string') targets.push(pkg.types);
        if (typeof pkg.main === 'string') targets.push(pkg.main);
    }
    for (const t of targets) {
        if (typeof t !== 'string' || !t.startsWith('./')) continue;
        const f = mapArtifactToSource(pkgDir, t);
        if (f) return f;
    }
    return null;
}

/**
 * 从 fromFile 解析一条 specifier：
 *   · 相对路径 → { file }
 *   · @diy-agent/<pkg>[/sub] → { file?, pkgName }（包存在但子路径解析不出时 file=null）
 *   · 其它外部包 / node 内置输出 null（图遍历到此为止）
 */
export function resolveModuleSpecifier(spec, fromFile, pkgByName) {
    if (!spec) return null;
    if (spec.startsWith('.')) {
        const f = tryFile(resolve(dirname(fromFile), spec));
        return f ? { file: f } : null;
    }
    const pkgName = packageNameOf(spec);
    if (!pkgName) return null;
    const target = pkgByName.get(pkgName);
    if (!target) return null;
    const sub = spec.startsWith('@')
        ? spec.split('/').slice(2).join('/')
        : spec.split('/').slice(1).join('/');
    const file = resolveExportSource(target.dir, target.pkg, sub);
    return { pkgName, file };
}

