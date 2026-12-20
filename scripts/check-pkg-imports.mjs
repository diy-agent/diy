#!/usr/bin/env node
// scripts/check-pkg-imports.mjs —— 每包「实际 import 的包 ⊆ package.json 声明的依赖」（T2 机检 1）
//
// 为什么要有：包少声明一个依赖，装完 npm 后类型 / 运行时在干净环境里直接炸（审计抓出 4 个：
// `chat-tools` 的 attachment / code-runtime / model-runtime / zod；tsc 因为 hoist 看不出来）。
//
// 判据：
//   · 扫描范围 = workspace 包（根 package.json 的 workspaces）目录下的**生产源码**
//     （.ts/.tsx/.mts/.cts/.js/.jsx/.mjs/.cjs；跳过 node_modules / dist / build / coverage 等目录；
//     跳过 tests/ 目录、*.test.* / *.spec.*、*.config.* —— 测试与构建工具由根 package.json 的
//     devDependencies 提供（vitest / vite 等），不是包自己的依赖）
//   · 引用来源 = 静态 `import … from "x"` / 副作用 `import "x"` / `export … from "x"` /
//     字面量动态 `import("x")`（require 不扫；注释 / 字符串里的不算）
//   · specifier 归到包名：`@diy-agent/x/sub` → `@diy-agent/x`、`pkg/sub` → `pkg`
//   · **口径**：`import type` / `export type` 也算依赖（类型解析同样要装这个包；计划里写的是
//     「import type 算依赖也行」，这里取严口径）
//   · 不算依赖的：node 内置（node:* / bare builtin）、相对路径、绝对路径、`#` 子路径、自身包名
//   · 声明依赖 = dependencies ∪ devDependencies ∪ peerDependencies ∪ optionalDependencies
//   · 只看直接 import，不追传递依赖（传递依赖由那一层自己的 package.json 管）
//
// 用法：
//   node scripts/check-pkg-imports.mjs               # 判（有未声明依赖即 exit 1）
//   node scripts/check-pkg-imports.mjs --list        # 只列现状（每包 + 违规明细），exit 0
//   node scripts/check-pkg-imports.mjs --self-test   # 正反例自检（临时 fixture，不碰仓库）

import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { builtinModules } from 'node:module';
import {
    extractModuleRefs,
    packageNameOf,
    lineOf,
    loadWorkspacePackages,
    walkSourceFiles,
} from './lib/pkg-graph.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BUILTIN = new Set([
    ...builtinModules,
    ...builtinModules.map((m) => `node:${m}`),
    'bun:test',
]);
const DEP_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];

/** package.json 里声明的全部依赖名（四个字段取并集）。 */
function declaredDeps(pkg) {
    const out = new Set();
    for (const field of DEP_FIELDS) {
        const deps = pkg[field];
        if (deps && typeof deps === 'object') for (const name of Object.keys(deps)) out.add(name);
    }
    return out;
}

/** 测试 / 构建配置不进依赖判据（口径见文件头注）。 */
function isSkippedFile(rel) {
    if (/(?:^|\/)(?:tests?|__tests__)\//.test(rel)) return true;
    if (/\.(?:test|spec)\.[^/]+$/.test(rel)) return true;
    if (/\.config\.[^/]+$/.test(rel)) return true;
    return false;
}

/** 扫一个包 → { name, refCount, declaredCount, missing: [{ dep, specs, locs }] }。 */
function scanPackage(root, info) {
    const declared = declaredDeps(info.pkg);
    const used = new Map(); // dep → { specs:Set, locs:[] }
    let refCount = 0;
    for (const file of walkSourceFiles(info.dir)) {
        const rel = relative(root, file).split(sep).join('/');
        if (isSkippedFile(rel)) continue;
        const src = readFileSync(file, 'utf8');
        for (const ref of extractModuleRefs(src)) {
            if (BUILTIN.has(ref.spec) || ref.spec.startsWith('node:') || ref.spec.startsWith('bun:')) continue;
            const dep = packageNameOf(ref.spec);
            if (!dep || dep === info.name || BUILTIN.has(dep)) continue; // 裸内置的带子路径写法（fs/promises → fs）也算内置
            refCount += 1;
            if (!used.has(dep)) used.set(dep, { specs: new Set(), locs: [] });
            const rec = used.get(dep);
            rec.specs.add(ref.spec);
            if (rec.locs.length < 3) {
                const loc = `${rel}:${lineOf(src, ref.index)}`;
                rec.locs.push(ref.typeOnly ? `${loc} (import type)` : loc);
            }
        }
    }
    const missing = [...used.entries()]
        .filter(([dep]) => !declared.has(dep))
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([dep, rec]) => ({ dep, specs: [...rec.specs].sort(), locs: rec.locs }));
    return { name: info.name, rel: info.rel, refCount, declaredCount: declared.size, missing };
}

/** 扫整棵 workspace → { rows, problems }。 */
function analyze(root) {
    const rows = loadWorkspacePackages(root).map((info) => scanPackage(root, info));
    const problems = [];
    for (const row of rows) {
        for (const m of row.missing) {
            problems.push(
                `${row.name}: 未声明的依赖 ${m.dep}（import 于 ${m.locs.join(' / ')}${m.specs.length > 1 ? ` 等 ${m.specs.length} 种写法` : ''}）`,
            );
        }
    }
    return { rows, problems };
}

function printList(rows) {
    const offending = rows.filter((r) => r.missing.length > 0);
    console.log(`包依赖现状（${rows.length} 个包，${offending.length} 个有未声明依赖）：`);
    for (const row of rows.sort((a, b) => a.name.localeCompare(b.name))) {
        const flag = row.missing.length > 0 ? `✗ 缺 ${row.missing.map((m) => m.dep).join(', ')}` : '✓';
        console.log(
            `  ${row.name.padEnd(32)} import ${String(row.refCount).padStart(4)} · 声明 ${String(row.declaredCount).padStart(3)} · ${flag}`,
        );
    }
    if (offending.length > 0) {
        console.log('\n未声明依赖明细：');
        for (const row of offending) {
            console.log(`  ${row.name}  (${row.rel})`);
            for (const m of row.missing) {
                console.log(`    · ${m.dep}  ←  ${m.locs.join(' / ')}`);
            }
        }
    }
}

/** 正反例自检：临时 fixture 里注入「已声明 / 未声明 / type-only / 注释 / 字符串 / 内置 / 相对 / 子路径」。 */
function selfTest() {
    const tmp = mkdtempSync(join(tmpdir(), 'check-pkg-imports-'));
    let failed = 0;
    const expect = (name, actual, want) => {
        const a = JSON.stringify(actual);
        const w = JSON.stringify(want);
        if (a === w) {
            console.log(`  ✓ ${name}`);
        } else {
            failed += 1;
            console.error(`  ✗ ${name}: 期望 ${w}，实得 ${a}`);
        }
    };
    const put = (rel, content) => {
        const p = join(tmp, rel);
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, content, 'utf8');
    };
    try {
        put('package.json', JSON.stringify({ private: true, workspaces: ['pkgs.ts/*/*'] }));
        put(
            'pkgs.ts/agent/demo-a/package.json',
            JSON.stringify({
                name: '@diy-agent/demo-a',
                dependencies: { '@diy-agent/demo-b': '*', zod: '^4.0.0' },
            }),
        );
        put(
            'pkgs.ts/agent/demo-a/src/index.ts',
            [
                "import { thing } from '@diy-agent/demo-b';",
                "import type { T } from 'never-declared-types';",
                "import { sub } from '@diy-agent/demo-b/sub';",
                "// import { nope } from 'commented-out';",
                "import { readFileSync } from 'node:fs';",
                "import fsPromises from 'fs/promises';",
                "import { local } from './local';",
                "import { self } from '@diy-agent/demo-a';",
                "import 'side-effect-missing';",
                "const s = \"import x from 'in-string'\";",
                "export async function go() { return import('@scope/pkg/tool'); }",
            ].join('\n'),
        );
        put(
            'pkgs.ts/agent/demo-a/tests/a.test.ts',
            "import { describe } from 'vitest';\nimport { thing } from '@diy-agent/demo-b';\n",
        );
        put('pkgs.ts/agent/demo-a/vitest.config.ts', "import { defineConfig } from 'vitest/config';\n");
        put('pkgs.ts/agent/demo-b/package.json', JSON.stringify({ name: '@diy-agent/demo-b' }));
        put('pkgs.ts/agent/demo-b/src/index.ts', 'export const thing = 1;\n');

        const { rows, problems } = analyze(tmp);
        const demoA = rows.find((r) => r.name === '@diy-agent/demo-a');
        expect(
            '抓到未声明依赖（type-only / 动态 / 副作用都算；tests / config 不扫）',
            demoA.missing.map((m) => m.dep),
            ['@scope/pkg', 'never-declared-types', 'side-effect-missing'],
        );
        expect('已声明（含 /sub 子路径归一）不误报', demoA.missing.some((m) => m.dep === '@diy-agent/demo-b'), false);
        expect('zod 声明了但没 import 不报', demoA.missing.some((m) => m.dep === 'zod'), false);
        expect('整棵图只有 1 个违规包', problems.length === 3 && problems.every((p) => p.includes('@diy-agent/demo-a')), true);
        expect('demo-b 无违规', rows.find((r) => r.name === '@diy-agent/demo-b').missing.length, 0);

        const inlineOnlyType = extractModuleRefs("import { type A, type B } from 'only-types';");
        expect('{ type A, type B } 记为 typeOnly', inlineOnlyType.map((r) => r.typeOnly), [true]);
        const mixed = extractModuleRefs("import { type A, b } from 'mixed';");
        expect('{ type A, b } 记为值引用', mixed.map((r) => r.typeOnly), [false]);
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
    if (failed > 0) {
        console.error(`✗ check-pkg-imports self-test：${failed} 项失败`);
        return false;
    }
    console.log('✓ check-pkg-imports self-test 通过');
    return true;
}

const argv = process.argv.slice(2);
if (argv.includes('--self-test')) process.exit(selfTest() ? 0 : 1);

const { rows, problems } = analyze(ROOT);
if (argv.includes('--list')) {
    printList(rows);
    process.exit(0);
}

if (problems.length > 0) {
    console.error(`✗ 包依赖 declarations：${problems.length} 处未声明依赖`);
    for (const p of problems) console.error(`  · ${p}`);
    console.error('\n修法：把缺的包补进对应 package.json 的 dependencies（或 devDependencies），别靠 npm hoist。');
    console.error('看全量现状：node scripts/check-pkg-imports.mjs --list');
    process.exit(1);
}

console.log(`✓ 包依赖 declarations 通过（${rows.length} 个包，实际 import 都在声明内）`);
