#!/usr/bin/env node
// scripts/check-barrel-closure.mjs —— 包的 `.` barrel 值 import 闭包不许含域包（T2 机检 2）
//
// 为什么要有（审计真事故）：`@diy-agent/chat-tools` 的 barrel（`index.ts`）静态 import
// `./requirements` → 值 import `toolReminder`（`@diy-agent/entity-runtime`）→ 该包 `db.ts` 值 import
// `node:sqlite`。结果：`await import('@diy-agent/chat-tools')` 把域 sqlite 拉进通用工具入口，
// 第三方（quant / agent-demo）没法只拿一个工具而不拖整套域运行时。
// tsc / oxlint 都看不出「经由哪个包拉进来的」，只有遍历 import 图才行。
//
// 判据：
//   · 从每个包的 `exports["."]`（`.` 入口）解析到源码文件，做**值 import 闭包** BFS：
//       - 只跟值引用：`import type` / `export type` / 全部绑定带 `type` 的 `import { type A }` **跳过**
//         （编译期擦除，不进运行时）；字面量动态 `import()` 也不进静态闭包（口径同静态图审计）
//       - 跨包按目标包 package.json 的 exports 解析（子路径也认；dist 路径映射回 src）
//       - 外部包 / node 内置到此为止
//   · 闭包里命中**域包集合**即红（域包清单写死在本文件下方 DOMAIN_PACKAGES —— 加域包要改它）
//   · 域包自身的 barrel 不参与判（它们本来就是域侧，依赖其它域包是本职）
//   · 没有 `exports["."]` / 解析不到源码入口的包（如 apps/*）跳过：无可判的 barrel
//
// 用法：
//   node scripts/check-barrel-closure.mjs               # 判（命中域包即 exit 1）
//   node scripts/check-barrel-closure.mjs --list        # 只列现状（每包入口 / 命中链），exit 0
//   node scripts/check-barrel-closure.mjs --self-test   # 正反例自检（临时 fixture，不碰仓库）

import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    extractModuleRefs,
    loadWorkspacePackages,
    resolveExportSource,
    resolveModuleSpecifier,
} from './lib/pkg-graph.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** 域包集合（唯一真源；加一个域包 = 改这里 + 更新 docs/standards 里的说明） */
export const DOMAIN_PACKAGES = new Set([
    '@diy-agent/entity-runtime',
    '@diy-agent/work',
    '@diy-agent/kb',
    '@diy-agent/orchestrator',
    '@diy-agent/agents-chain',
    // 2026-12-22：diy2 服务端拆包（apps/diy2 → pkgs.ts/app/diy2-*）—— 它们本来就是 app 的域侧服务端库
    // （直接值 import entity-runtime / kb）。登记成域包 = 自身 barrel 不判，且**别的包**的 barrel 不许拉它们。
    '@diy-agent/diy2-runtime',
    '@diy-agent/diy2-storage',
    '@diy-agent/diy2-maintenance',
    '@diy-agent/diy2-observability',
    '@diy-agent/diy2-cli',
    // 2026-12-23：Electron 薄壳 + 统一 diy 命令（可执行发布形态）—— 本来就是 app 的域侧壳（值 import diy2-runtime 的配置/探活）。
    '@diy-agent/diy',
]);

const rel = (root, p) => relative(root, p).split(sep).join('/');

/** 找文件所属的 workspace 包（按目录前缀；跨包相对路径也能认出来）。 */
function ownerOf(file, packages) {
    let owner = null;
    for (const info of packages) {
        if (file === info.dir || file.startsWith(info.dir + sep)) {
            if (!owner || info.dir.length > owner.dir.length) owner = info;
        }
    }
    return owner;
}

/**
 * 从一个包的 `.` 入口做值 import 闭包。
 * 返回 { entry: 入口相对路径|null, visited: 文件数, hits: Map<域包名, chain[]> }。
 */
function scanBarrel(root, info, byName, packages) {
    const entry = resolveExportSource(info.dir, info.pkg, '');
    if (!entry) return { entry: null, visited: 0, hits: new Map() };
    const entryRel = rel(root, entry);
    const visited = new Set();
    const hits = new Map(); // 域包名 → 最短链
    const queue = [{ file: entry, chain: [entryRel] }];
    visited.add(entry);

    while (queue.length > 0) {
        const { file, chain } = queue.shift();
        let src;
        try {
            src = readFileSync(file, 'utf8');
        } catch {
            continue;
        }
        for (const ref of extractModuleRefs(src)) {
            if (ref.typeOnly || ref.kind === 'dynamic') continue;
            const resolved = resolveModuleSpecifier(ref.spec, file, byName);
            if (!resolved) continue;
            // 命中域包（按目标包名或目标文件归属判断）
            const owner = resolved.pkgName ? byName.get(resolved.pkgName) : resolved.file ? ownerOf(resolved.file, packages) : null;
            const targetName = owner?.name ?? resolved.pkgName;
            if (targetName && targetName !== info.name && DOMAIN_PACKAGES.has(targetName)) {
                const nextChain = [...chain, `${targetName}  (from '${ref.spec}')`];
                const prev = hits.get(targetName);
                if (!prev || nextChain.length < prev.length) hits.set(targetName, nextChain);
                continue; // 命中即记，不再往域包内部钻
            }
            if (!resolved.file) continue;
            const nextFile = resolved.file;
            if (visited.has(nextFile)) continue;
            visited.add(nextFile);
            queue.push({ file: nextFile, chain: [...chain, rel(root, nextFile)] });
        }
    }
    return { entry: entryRel, visited: visited.size, hits };
}

/** 扫整棵 workspace 的 `.` barrel → rows + problems。 */
function analyze(root) {
    const packages = loadWorkspacePackages(root);
    const byName = new Map(packages.map((info) => [info.name, info]));
    const rows = [];
    const problems = [];
    for (const info of packages) {
        if (DOMAIN_PACKAGES.has(info.name)) {
            rows.push({ name: info.name, skipped: 'domain', entry: null, visited: 0, hits: new Map() });
            continue;
        }
        const result = scanBarrel(root, info, byName, packages);
        rows.push({ name: info.name, skipped: null, ...result });
        for (const [domainName, chain] of [...result.hits.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
            problems.push({
                pkg: info.name,
                domain: domainName,
                entry: result.entry,
                chain,
            });
        }
    }
    return { rows, problems };
}

function printList(rows) {
    const judged = rows.filter((r) => !r.skipped && r.entry);
    const offending = judged.filter((r) => r.hits.size > 0);
    console.log(`barrel 闭包现状（${rows.length} 个包；判 ${judged.length} 个，${offending.length} 个命中域包）：`);
    for (const row of rows.sort((a, b) => a.name.localeCompare(b.name))) {
        if (row.skipped) {
            console.log(`  ${row.name.padEnd(32)} 域包自身（跳过）`);
        } else if (!row.entry) {
            console.log(`  ${row.name.padEnd(32)} 无 . 源码入口（跳过）`);
        } else if (row.hits.size === 0) {
            console.log(`  ${row.name.padEnd(32)} ✓ 闭包 ${String(row.visited).padStart(3)} 文件 · 不含域包`);
        } else {
            console.log(
                `  ${row.name.padEnd(32)} ✗ 闭包 ${String(row.visited).padStart(3)} 文件 · 命中 ${[...row.hits.keys()].join(', ')}`,
            );
        }
    }
    if (offending.length > 0) {
        console.log('\n命中链（从 barrel 到域包）：');
        for (const row of offending) {
            for (const [domainName, chain] of [...row.hits.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
                console.log(`  ${row.name} → ${domainName}  （入口 ${row.entry}）`);
                for (let i = 0; i < chain.length; i += 1) console.log(`    ${i === 0 ? '·' : '→'} ${chain[i]}`);
            }
        }
    }
}

/** 正反例自检：临时 fixture 注入「相对链 / export * / 跨包 / 仅 import type / 非 . 子路径」五种形态。 */
function selfTest() {
    const tmp = mkdtempSync(join(tmpdir(), 'check-barrel-closure-'));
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
    const put = (relPath, content) => {
        const p = join(tmp, relPath);
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, content, 'utf8');
    };
    const pkgJson = (name, exports = { '.': { types: './src/index.ts', default: './src/index.ts' } }) =>
        JSON.stringify({ name, type: 'module', exports });
    try {
        put('package.json', JSON.stringify({ private: true, workspaces: ['pkgs.ts/*/*'] }));

        // 域包（自身跳过）
        put('pkgs.ts/agent/entity-runtime/package.json', pkgJson('@diy-agent/entity-runtime'));
        put('pkgs.ts/agent/entity-runtime/src/index.ts', "import 'node:sqlite';\nexport const sqlite = 1;\n");

        // 泄漏：barrel → export * → 相对文件 → 值 import 域包
        put('pkgs.ts/agent/demo-leaky/package.json', pkgJson('@diy-agent/demo-leaky'));
        put('pkgs.ts/agent/demo-leaky/src/index.ts', "export * from './inner';\nexport type { X } from '@diy-agent/entity-runtime';\n");
        put('pkgs.ts/agent/demo-leaky/src/inner.ts', "import { sqlite } from '@diy-agent/entity-runtime';\nexport const x = sqlite;\n");

        // 中间包 + 跨包转发都能被追到
        put('pkgs.ts/agent/demo-mid/package.json', pkgJson('@diy-agent/demo-mid'));
        put('pkgs.ts/agent/demo-mid/src/index.ts', "import { sqlite } from '@diy-agent/entity-runtime';\nexport const m = sqlite;\n");
        put('pkgs.ts/agent/demo-via/package.json', pkgJson('@diy-agent/demo-via'));
        put('pkgs.ts/agent/demo-via/src/index.ts', "export { m } from '@diy-agent/demo-mid';\n");

        // 干净：仅 import type + export type 进域包
        put('pkgs.ts/agent/demo-clean/package.json', pkgJson('@diy-agent/demo-clean'));
        put('pkgs.ts/agent/demo-clean/src/index.ts', "export { f } from './f';\nimport type { T } from '@diy-agent/entity-runtime';\nexport type { X } from '@diy-agent/entity-runtime';\n");
        put('pkgs.ts/agent/demo-clean/src/f.ts', 'export const f = 1;\n');

        // 干净：域包只在非 `.` 子路径里被 import（barrel 不碰）
        put(
            'pkgs.ts/agent/demo-subpath/package.json',
            pkgJson('@diy-agent/demo-subpath', {
                '.': { types: './src/index.ts', default: './src/index.ts' },
                './ask': { types: './src/ask.ts', default: './src/ask.ts' },
            }),
        );
        put('pkgs.ts/agent/demo-subpath/src/index.ts', 'export const pure = 1;\n');
        put('pkgs.ts/agent/demo-subpath/src/ask.ts', "import { sqlite } from '@diy-agent/entity-runtime';\nexport const ask = sqlite;\n");

        const { rows, problems } = analyze(tmp);
        expect(
            '命中域包的包恰好是 leaky / mid / via（域包自身与干净包不报）',
            problems.map((p) => `${p.pkg}→${p.domain}`),
            ['@diy-agent/demo-leaky→@diy-agent/entity-runtime', '@diy-agent/demo-mid→@diy-agent/entity-runtime', '@diy-agent/demo-via→@diy-agent/entity-runtime'],
        );
        const leaky = problems.find((p) => p.pkg === '@diy-agent/demo-leaky');
        expect('leaky 命中链带出 export * 与 inner.ts', leaky.chain.some((c) => c.endsWith('demo-leaky/src/inner.ts')), true);
        const clean = rows.find((r) => r.name === '@diy-agent/demo-clean');
        expect('仅 import type / export type 不进门禁', clean.hits.size, 0);
        const sub = rows.find((r) => r.name === '@diy-agent/demo-subpath');
        expect('非 . 子路径不在 barrel 闭包里', sub.hits.size, 0);
        const dom = rows.find((r) => r.name === '@diy-agent/entity-runtime');
        expect('域包自身跳过', dom.skipped, 'domain');
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
    if (failed > 0) {
        console.error(`✗ check-barrel-closure self-test：${failed} 项失败`);
        return false;
    }
    console.log('✓ check-barrel-closure self-test 通过');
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
    console.error(`✗ barrel 值闭包含域包：${problems.length} 处（${new Set(problems.map((p) => p.pkg)).size} 个包）`);
    for (const p of problems) {
        console.error(`  · ${p.pkg} → ${p.domain}  （入口 ${p.entry}）`);
        console.error('    ' + p.chain.join('\n    → '));
    }
    console.error(
        `\n域包集合（写死在 scripts/check-barrel-closure.mjs 的 DOMAIN_PACKAGES）：${[...DOMAIN_PACKAGES].join(' / ')}`,
    );
    console.error('修法：把域侧值依赖从 barrel 可达的文件里拆走（域工具搬到独立包），或改走子路径 exports。');
    console.error('看全量现状：node scripts/check-barrel-closure.mjs --list');
    process.exit(1);
}

console.log('✓ barrel 值闭包不含域包（全部 . 入口）');
