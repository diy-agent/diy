#!/usr/bin/env node
// scripts/check-async-await.mjs —— 异步必须 await 护栏（docs/standards/runtime-boundaries.md#await-required）
//
// 判据（三条，类型感知，靠 TypeScript 编译器 API 看类型）：
//   R1 as-cast   ：把「可能返回 Promise」的联合类型（如 `X | Promise<X>`）用 `as` 断言成不含 Promise 的
//                  类型后同步使用 —— `as` 把 Promise 变没了，tsc 与 lint 都看不见（2026-12-25 真事故：
//                  `db.prepare('PRAGMA …').all() as Array<…>`，db 是 DbReader | AsyncDbReader，
//                  `.all()` 返回 Promise → `.some` 抛错被 catch 吞掉 → prefix_verdict 永远被跳过）。
//   R2 sync-use ：对 Promise 类型的值做同步取值/同步操作 —— `.length` / `[i]` / 当作函数调 / spread /
//                  for-of / 模板插值（`then`/`catch`/`finally` 与 `void` 不算）。tsc 对纯 Promise 会报错，
//                  这条拦的是「联合类型 / any 掩盖后漏网」的那种。
//   R3 floating ：表达式语句的结果是 Promise 却既没 `await`、也没 `void` 丢弃、也没 `.catch`/`.finally`/
//                  带拒绝回调的 `.then` 处理 —— 抛出的错会变成 unhandledRejection。
//
// 逃生口：该行或上一行写 `// await-required-ok: <非空理由>`。
// 扫描范围：`pkgs.ts/**` / `apps/**` 下各 `tsconfig*.json` 覆盖的源码（不含 tests / .d.ts / 无 tsconfig 的独立脚本 / node_modules / 产物目录）。
//
// 用法：
//   ./sha.sh standards await-required       # 判（有违规 exit 1）
//   ./sha.sh standards await-required --list      # 只列扫描范围与违规
//   ./sha.sh standards await-required --self-test # 判据自检（正反例）

import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { SyntaxKind as SK } from 'typescript/unstable/ast';
import { API } from 'typescript/unstable/sync';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCAN_ROOTS = ['pkgs.ts', 'apps'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', '.git', '.vite', 'out']);
const ESCAPE_RE = /await-required-ok:\s*\S/;
const ASSIGN_MIN = SK.FirstAssignment;
const ASSIGN_MAX = SK.LastAssignment;

/** 该源文件是否在检查范围（tests / .d.ts / 产物目录跳过） */
function inScopeName(rel) {
    if (rel.endsWith('.d.ts')) return false;
    const parts = rel.split('/');
    if (parts.some((p) => SKIP_DIRS.has(p))) return false;
    if (parts.includes('tests') || parts.includes('__tests__')) return false;
    if (/\.test\.|\.spec\./.test(rel)) return false;
    return /\.(ts|tsx|mts)$/.test(rel);
}

/**
 * 递归找所有 tsconfig*.json（pkgs.ts/** / apps/**，任意深度，跳过 node_modules / 产物目录）。
 *
 * 为什么要连 `tsconfig.build.json` 一起收：有的包只有发布构建配置没有 `tsconfig.json`
 * （如 `pkgs.ts/common/os`）—— 只认 `tsconfig.json` 会把整个包漏出扫描范围（prod.review 2026-12-25 指出）。
 * 同一个文件被两份 config 收录时靠 `seen` 去重。
 * 没有 tsconfig 的独立脚本（`pkgs.ts/common/rpc/probes`、`rpc/examples`）不参与构建链，明确不扫（见规范正文）。
 */
function collectTsconfigs(root) {
    const out = [];
    const walk = (dir) => {
        let names;
        try {
            names = readdirSync(dir);
        } catch {
            return;
        }
        for (const name of names) {
            if (SKIP_DIRS.has(name)) continue;
            const full = join(dir, name);
            let st;
            try {
                st = statSync(full);
            } catch {
                continue;
            }
            if (st.isDirectory()) walk(full);
            else if (/^tsconfig.*\.json$/.test(name)) out.push(full);
        }
    };
    for (const r of SCAN_ROOTS) walk(join(root, r));
    return out.sort();
}

// ---------- 类型判定 ----------

const isPromiseSym = (name) => name === 'Promise' || name === 'PromiseLike';

/** 类型是 Promise（含泛型实参；union 只要有一个成员是 Promise 就算「含 Promise」） */
export function containsPromise(t) {
    if (!t) return false;
    if (typeof t.isUnionType === 'function' && t.isUnionType()) return t.getTypes().some(containsPromise);
    const sym = typeof t.getSymbol === 'function' ? t.getSymbol() : undefined;
    if (isPromiseSym(sym?.name)) return true;
    if ((t.isObjectType?.() || t.isTypeReference?.()) && typeof t.getProperty === 'function' && t.getProperty('then')) {
        return true;
    }
    return false;
}

function isPromiseValue(t) {
    if (!t) return false;
    if (typeof t.isUnionType === 'function' && t.isUnionType()) return false; // union 交给 containsPromise
    return containsPromise(t);
}

function hasEscape(sf, pos) {
    const line = sf.getLineAndCharacterOfPosition(pos).line;
    const text = sf.text.split('\n');
    return ESCAPE_RE.test(text[line] ?? '') || ESCAPE_RE.test(text[line - 1] ?? '');
}

/** TS7 的标识符名在 `.text` 上（escapedText 不存在）；兜底 getText */
function propNameOf(node) {
    const n = node?.name;
    if (!n) return '';
    return String(n.text ?? n.getText?.() ?? '');
}

/** 表达式语句的整条调用链是否已处理 Promise（链上出现 .catch / .finally / .then(ok, err)） */
function isHandled(expr) {
    let cur = expr;
    while (cur && cur.kind === SK.CallExpression) {
        const callee = cur.expression;
        if (!callee || callee.kind !== SK.PropertyAccessExpression) return false;
        const name = propNameOf(callee);
        if (name === 'catch' || name === 'finally') return true;
        if (name === 'then' && cur.arguments && cur.arguments.length >= 2) return true;
        cur = callee.expression; // 往里走一层：p.then(...).catch(...).then(...)
    }
    return false;
}

// ---------- 扫描 ----------

/** 扫一个 source file，返回违规列表（纯函数，便于 --self-test 复用） */
export function scanSourceFile(checker, sf, rel) {
    const hits = [];
    const push = (rule, node, text) => {
        const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart());
        hits.push({ rule, file: rel, line: line + 1, column: character + 1, text: text.replace(/\s+/g, ' ').trim().slice(0, 160) });
    };
    const visit = (n) => {
        try {
            if (n.kind === SK.AsExpression) {
                // R1：联合（含 Promise）被 as 断言成不含 Promise 的类型
                const src = checker.getTypeAtLocation(n.expression);
                if (typeof src?.isUnionType === 'function' && src.isUnionType() && containsPromise(src)) {
                    const dst = checker.getTypeAtLocation(n);
                    if (!containsPromise(dst) && !hasEscape(sf, n.getStart())) push('as-cast', n, n.getText());
                }
            } else if (n.kind === SK.PropertyAccessExpression) {
                // R2：对 Promise 值做属性访问（then/catch/finally 除外）
                const t = checker.getTypeAtLocation(n.expression);
                if (containsPromise(t)) {
                    const name = propNameOf(n);
                    if (!['then', 'catch', 'finally'].includes(name) && !hasEscape(sf, n.getStart())) push('sync-use', n, n.getText());
                }
            } else if (n.kind === SK.ElementAccessExpression) {
                const t = checker.getTypeAtLocation(n.expression);
                if (containsPromise(t) && !hasEscape(sf, n.getStart())) push('sync-use', n, n.getText());
            } else if (n.kind === SK.CallExpression) {
                const t = checker.getTypeAtLocation(n.expression);
                if (isPromiseValue(t) && !hasEscape(sf, n.getStart())) push('sync-use', n, n.getText());
            } else if (n.kind === SK.ExpressionStatement) {
                // R3：浮空 Promise（未 await / 未 void 丢弃 / 未处理拒绝）
                const e = n.expression;
                const isAssignment =
                    e.kind === SK.BinaryExpression && e.operatorToken && e.operatorToken.kind >= ASSIGN_MIN && e.operatorToken.kind <= ASSIGN_MAX;
                if (e.kind !== SK.AwaitExpression && e.kind !== SK.VoidExpression && !isAssignment && !isHandled(e)) {
                    const t = checker.getTypeAtLocation(e);
                    if (containsPromise(t) && !hasEscape(sf, n.getStart())) push('floating', n, n.getText());
                }
            }
        } catch {
            /* 单节点类型查询失败不挡扫描（下次还能查到别的） */
        }
        n.forEachChild(visit);
    };
    visit(sf);
    return hits;
}

function runScan(root) {
    const tsconfigs = collectTsconfigs(root);
    const api = new API({ cwd: root });
    try {
        const snap = api.updateSnapshot({ openProjects: tsconfigs });
        const seen = new Set();
        const hits = [];
        let files = 0;
        for (const p of snap.getProjects()) {
            for (const name of p.program.getSourceFileNames()) {
                if (seen.has(name) || !name.startsWith(root + '/')) continue;
                const rel = relative(root, name);
                if (!inScopeName(rel)) continue;
                seen.add(name);
                const sf = p.program.getSourceFile(name);
                if (!sf) continue;
                files += 1;
                hits.push(...scanSourceFile(p.checker, sf, rel));
            }
        }
        return { files, hits };
    } finally {
        api.close();
    }
}

// ---------- 自检 ----------

function selfTest() {
    const dir = mkdtempSync(join(tmpdir(), 'check-async-await-'));
    try {
        writeFileSync(
            join(dir, 'tsconfig.json'),
            JSON.stringify({
                compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true, noEmit: true, skipLibCheck: true, types: [] },
                include: ['fixture.ts'],
            }),
        );
        writeFileSync(
            join(dir, 'fixture.ts'),
            [
                'declare const db: { prepare(s: string): { all(): unknown[] } } | { prepare(s: string): { all(): Promise<unknown[]> } };',
                'declare function a(): Promise<void>;',
                'declare function b(): void;',
                'declare function p(v: unknown): Promise<number>;',
                'const bad1 = db.prepare("x").all() as unknown[];', // as-cast
                'const bad2 = p(1).toString();', // sync-use
                'a();', // floating
                'void a();', // ok：显式丢弃
                'await a();', // ok：await（顶层 await 需要 module ESNext → 允许）
                'a().catch(() => {});', // ok：处理了拒绝
                'b();', // ok：同步
                'const good = await db.prepare("x").all() as unknown[];', // ok：先 await 再断言（await 的结果不再是 Promise）
                'export { bad1, bad2, good };',
            ].join('\n'),
        );
        const api = new API({ cwd: dir });
        try {
            const snap = api.updateSnapshot({ openProjects: [join(dir, 'tsconfig.json')] });
            const p = snap.getProjects()[0];
            const sf = p.program.getSourceFile(join(dir, 'fixture.ts'));
            const hits = scanSourceFile(p.checker, sf, 'fixture.ts').map((h) => `${h.line}:${h.rule}`);
            const want = ['5:as-cast', '6:sync-use', '7:floating'];
            const ok = want.every((w) => hits.includes(w)) && hits.length === want.length;
            if (!ok) {
                console.error('check-async-await --self-test 失败', { got: hits, want });
                process.exit(1);
            }
            console.log('check-async-await --self-test ✓');
        } finally {
            api.close();
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

// ---------- 入口 ----------

if (import.meta.url === `file://${process.argv[1]}`) {
    const args = new Set(process.argv.slice(2));
    if (args.has('--self-test')) {
        selfTest();
    } else {
        const { files, hits } = runScan(ROOT);
        if (args.has('--list')) {
            console.log(`扫描 ${files} 个源文件；违规 ${hits.length} 处`);
            for (const h of hits) console.log(`  ${h.file}:${h.line}  [${h.rule}]  ${h.text}`);
        } else if (hits.length > 0) {
            console.error(`异步 await 护栏：${hits.length} 处违规（扫描 ${files} 个源文件）`);
            for (const h of hits) console.error(`  ${h.file}:${h.line}  [${h.rule}]  ${h.text}`);
            console.error('修正：该 await 就 await；明确不等待的写 `void …`；确实要 as 的说明理由写 `// await-required-ok: <理由>`。');
            process.exit(1);
        } else {
            console.log(`异步 await 护栏 ✓（扫描 ${files} 个源文件，无违规）`);
        }
    }
}

