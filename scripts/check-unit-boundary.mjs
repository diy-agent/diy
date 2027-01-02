#!/usr/bin/env node
// scripts/check-unit-boundary.mjs —— 包群边界护栏（Work #337 u1；接 ./sha.sh check all）
//
// 判据与正文的**真源**在 `docs/standards/package-units.md#unit-boundary`；这里只放实现。
// 包群划分表也住在那篇（`| 包 | 目录 | 群 | 依据 |` + `| 群 | 公共入口 | 说明 |`）——
// 本脚本**解析它**，不维护第二张映射表（新包不加进表 = 本护栏红）。
//
// 四条机器判据（任一命中即违规）：
//   R1 cross-unit-internal  跨群引用内部包（根入口）：跨群 import 只能指对方群的公共入口
//                           （每群只露一个入口包；不是 npm 发布可见性 —— 那由 pkg-visibility 管）。
//   R2 cross-unit-deep      跨群深引：`@diy-agent/<包>/<子路径>` 进了对方群的内部路径。
//   R3 relative-cross-package 相对路径越过本包目录、指到另一个 workspace 包（同群也不许：
//                           包与包之间必须走包名，否则拆仓 / exports 约束都失效）。
//   R4 entry-subpath        公共入口自身被深引（`@diy-agent/<入口>/sub`）—— 入口只许根。
//
//   · 同群内部：自由（包根 / 子路径都行）—— 一个群将来是一个独立 git 仓单元
//   · 外部包 / node 内置 / 自身包名：不判
//   · `待定`（pending）群：无公共入口，与其它群的互引按跨群违规记存量
//   · 存量：`scripts/unit-boundary-baseline.txt` **按文件钉数、只许减**（`--by-file` 生成）
//   · 增量：基线之外任何命中 ⇒ ✗（新文件没有「存量」可推）
//   · 逃生口：`// unit-boundary-ok: <非空理由>`（本行或上一行）—— 理由空着不算数
//   · 范围：workspace 包目录下的 .ts/.tsx/.mts/.cts/.js/.jsx/.mjs/.cjs 生产源码
//     （跳过 tests / *.test.* / *.spec.* / *.config.* / dist / build / node_modules）
//   · type-only import 也算跨群引用（拆仓后类型解析同样要装对方包）
//
// 用法（面向人/bot 走 ./sha.sh standards unit-boundary）：
//   node scripts/check-unit-boundary.mjs              # 判（超基线即 exit 1）
//   node scripts/check-unit-boundary.mjs --self-test  # 正反例自检
//   node scripts/check-unit-boundary.mjs --list       # 只列不判
//   node scripts/check-unit-boundary.mjs --by-file    # 每文件计数（刷新基线用）

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    extractModuleRefs,
    lineOf,
    loadWorkspacePackages,
    packageNameOf,
    walkSourceFiles,
} from './lib/pkg-graph.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DOC_FILE = join(ROOT, 'docs/standards/package-units.md');
const BASELINE_FILE = join(ROOT, 'scripts/unit-boundary-baseline.txt');

/** 逃生口：本行或上一行有 `// unit-boundary-ok: <理由>`（理由必须非空）。 */
const OK_RE = /\/\/\s*unit-boundary-ok:\s*(\S.*)$/;

/** 包群划分表 / 群表的表头（与 docs/standards/package-units.md 对齐）。 */
const UNIT_TABLE_HEADER = ['群', '公共入口', '说明'];
const PKG_TABLE_HEADER = ['包', '目录', '群', '依据'];

/** 测试 / 构建配置不进边界判据（口径同 check-pkg-imports：测试与构建工具不是包的生产消费面）。 */
function isSkippedFile(rel) {
    if (/(?:^|\/)(?:tests?|__tests__)\//.test(rel)) return true;
    if (/\.(?:test|spec)\.[^/]+$/.test(rel)) return true;
    if (/\.config\.[^/]+$/.test(rel)) return true;
    return false;
}

const stripTicks = (cell) => cell.replace(/`/g, '').trim();

/** 拆一行 markdown 表格（`| a | b |` → ['a','b']）。 */
function splitRow(line) {
    return line.trim().split('|').slice(1, -1).map(stripTicks);
}

/**
 * 抠出某个表头的表格行（从表头下一行起连续 `|` 行，跳过分隔行）。
 * 返回 { rows } 或 null（找不到表头）。
 */
export function parseTableAfter(text, headerCells) {
    const lines = text.split(/\r?\n/);
    const start = lines.findIndex((line) => {
        if (!/^\s*\|/.test(line)) return false;
        const cells = splitRow(line);
        return cells.length === headerCells.length && cells.every((cell, i) => cell === headerCells[i]);
    });
    if (start === -1) return null;
    const rows = [];
    for (let i = start + 1; i < lines.length; i += 1) {
        const line = lines[i].trim();
        if (!line.startsWith('|')) break;
        if (/^\|[\s:|-]+\|$/.test(line)) continue;
        const cells = splitRow(line);
        if (cells.length !== headerCells.length) continue; // 坏行由配置校验兜底
        rows.push(cells);
    }
    return { rows };
}

/**
 * 解析 docs/standards/package-units.md 的两张表（纯函数，便于自检）。
 * 返回 { units: Map<unit, {entry, note}>, pkgUnit: Map<pkg, unit>, pkgDir: Map<pkg, dir>, errors }。
 */
export function parseUnitDoc(docText) {
    const errors = [];
    const unitTable = parseTableAfter(docText, UNIT_TABLE_HEADER);
    const pkgTable = parseTableAfter(docText, PKG_TABLE_HEADER);
    if (unitTable === null) {
        errors.push(`docs/standards/package-units.md 找不到群表（表头：| ${UNIT_TABLE_HEADER.join(' | ')} |）`);
    }
    if (pkgTable === null) {
        errors.push(`docs/standards/package-units.md 找不到包群划分表（表头：| ${PKG_TABLE_HEADER.join(' | ')} |）`);
    }
    const units = new Map();
    const pkgUnit = new Map();
    const pkgDir = new Map();
    if (errors.length > 0) return { units, pkgUnit, pkgDir, errors };

    for (const [unitRaw, entryRaw, note] of unitTable.rows) {
        const unit = unitRaw.trim();
        if (unit === '') continue;
        if (units.has(unit)) errors.push(`群表重复的群：${unit}`);
        const entryCell = entryRaw.trim();
        const entry = entryCell === '—' || entryCell === '-' || entryCell === '' ? null : entryCell;
        if (entry !== null && !/^@diy-agent\/[a-z0-9-]+$/.test(entry)) {
            errors.push(`群「${unit}」的公共入口不合规格（应为 @diy-agent/<小写英文>）：${entry}`);
        }
        units.set(unit, { entry, note });
    }
    if (!units.has('pending')) errors.push('群表缺 `pending`（待定）行');

    for (const [pkgRaw, dirRaw, unitRaw, basis] of pkgTable.rows) {
        const pkg = pkgRaw.trim();
        if (pkg === '') continue;
        const dir = dirRaw.trim();
        const unit = unitRaw.trim();
        if (!/^@diy-agent\/[a-z0-9-]+$/.test(pkg)) errors.push(`划分表包名不合规格：${pkg}`);
        if (pkgUnit.has(pkg)) errors.push(`划分表重复的包：${pkg}`);
        if (!units.has(unit)) errors.push(`「${pkg}」的群「${unit}」不在群表里`);
        if (dir === '' || basis === '') errors.push(`「${pkg}」的目录 / 依据列不能空`);
        pkgUnit.set(pkg, unit);
        pkgDir.set(pkg, dir);
    }

    // 公共入口若已存在为当前 workspace 包，它必须归本群（不能入口指向别人群的包）
    for (const [unit, info] of units) {
        if (info.entry === null) continue;
        const entryUnit = pkgUnit.get(info.entry);
        if (entryUnit !== undefined && entryUnit !== unit) {
            errors.push(`公共入口 ${info.entry} 归群 ${entryUnit}，与群表里的 ${unit} 不一致`);
        }
    }
    return { units, pkgUnit, pkgDir, errors };
}

/** 读文档 + 对照真实 workspace 包，产出判据环境（纯函数部分只依赖传入的 packages）。 */
export function buildEnv(root, docText, workspacePackages = loadWorkspacePackages(root)) {
    const parsed = parseUnitDoc(docText);
    const errors = [...parsed.errors];
    const byName = new Map();
    const packages = [];
    for (const info of workspacePackages) {
        const unit = parsed.pkgUnit.get(info.name);
        if (unit === undefined) {
            errors.push(`未归群：${info.name}（${info.rel}）—— docs/standards/package-units.md 划分表缺这一行`);
            continue;
        }
        const docDir = parsed.pkgDir.get(info.name);
        if (docDir !== undefined && docDir !== info.rel) {
            errors.push(`目录漂移：${info.name} 表里写 ${docDir}，实际在 ${info.rel}`);
        }
        const entry = { name: info.name, rel: info.rel, dir: info.dir, unit };
        packages.push(entry);
        byName.set(info.name, entry);
    }
    for (const [pkg, dir] of parsed.pkgDir) {
        if (!byName.has(pkg) && !workspacePackages.some((info) => info.name === pkg)) {
            errors.push(`划分表里的包不是 workspace 包：${pkg}（表里目录 ${dir}）`);
        }
    }
    const entries = new Map();
    for (const [unit, info] of parsed.units) {
        entries.set(unit, info.entry);
        if (info.entry !== null && byName.has(info.entry)) {
            const entryPkg = byName.get(info.entry);
            if (entryPkg.unit !== unit) {
                errors.push(`公共入口包 ${info.entry} 归群 ${entryPkg.unit}，与群表里的 ${unit} 不一致`);
            }
        }
    }
    return { units: parsed.units, entries, pkgUnit: parsed.pkgUnit, packages, byName, errors };
}

/** 找仓相对路径所属的 workspace 包（最长前缀；跨包相对路径也认得出目标）。 */
function ownerOfRel(rel, packages) {
    let owner = null;
    for (const pkg of packages) {
        if (rel === pkg.rel || rel.startsWith(`${pkg.rel}/`)) {
            if (owner === null || pkg.rel.length > owner.rel.length) owner = pkg;
        }
    }
    return owner;
}

/**
 * 一个文件里的全部边界命中（已扣注释、逃生口），每条 { rule, line, spec, detail }。
 * env = { entries: Map<unit, entry|null>, packages: [{name, rel, unit}], byName: Map<name, pkg> }
 */
export function findHits(rel, src, env) {
    const owner = ownerOfRel(rel, env.packages);
    if (owner === null) return [];
    const lines = src.split(/\r?\n/);
    const escaped = (line) => OK_RE.test(lines[line - 1] ?? '') || OK_RE.test(lines[line - 2] ?? '');
    const hits = [];
    for (const ref of extractModuleRefs(src)) {
        const line = lineOf(src, ref.index);
        if (escaped(line)) continue;
        const spec = ref.spec;

        // R3 相对路径跨包（同群也不许：包与包之间走包名）
        if (spec.startsWith('.')) {
            const targetRel = posix.normalize(posix.join(posix.dirname(rel), spec));
            const target = ownerOfRel(targetRel, env.packages);
            if (target !== null && target.name !== owner.name) {
                hits.push({
                    rule: 'R3 relative-cross-package',
                    line,
                    spec,
                    detail: `${owner.name} → ${target.name}（相对路径跨包）`,
                });
            }
            continue;
        }

        const pkgName = packageNameOf(spec);
        if (pkgName === null || pkgName === owner.name) continue; // 外部包 / 内置 / 自身
        const target = env.byName.get(pkgName);
        if (target === undefined) continue;
        if (target.unit === owner.unit) continue; // 同群自由

        const entry = env.entries.get(target.unit) ?? null;
        if (entry !== null && pkgName === entry) {
            if (spec === entry) continue; // 走对方公共入口（根）—— 唯一正例
            hits.push({
                rule: 'R4 entry-subpath',
                line,
                spec,
                detail: `${owner.unit} → ${target.unit} 公共入口只许根入口（${entry}）`,
            });
            continue;
        }
        const sub = spec.startsWith('@') ? spec.split('/').slice(2).join('/') : spec.split('/').slice(1).join('/');
        if (sub !== '') {
            hits.push({
                rule: 'R2 cross-unit-deep',
                line,
                spec,
                detail: `${owner.unit} → ${target.unit}（${target.name} 的内部路径）`,
            });
        } else {
            hits.push({
                rule: 'R1 cross-unit-internal',
                line,
                spec,
                detail: `${owner.unit} → ${target.unit}（应走对方公共入口，没走 ${target.name} 内部包）`,
            });
        }
    }
    return hits;
}

function scan(root, env) {
    const byFile = new Map();
    for (const pkg of env.packages) {
        for (const file of walkSourceFiles(join(root, pkg.rel))) {
            const rel = relative(root, file).split(sep).join('/');
            if (isSkippedFile(rel)) continue;
            const hits = findHits(rel, readFileSync(file, 'utf8'), env);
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

function selfTest() {
    const fixture = {
        entries: new Map([
            ['common', '@diy-agent/common'],
            ['botsdk', '@diy-agent/botsdk'],
            ['workbench', null],
            ['pending', null],
        ]),
        packages: [
            { name: '@diy-agent/common', rel: 'pkgs.ts/common/common', unit: 'common' },
            { name: '@diy-agent/os', rel: 'pkgs.ts/common/os', unit: 'common' },
            { name: '@diy-agent/time', rel: 'pkgs.ts/common/time', unit: 'common' },
            { name: '@diy-agent/botsdk', rel: 'pkgs.ts/agent/botsdk', unit: 'botsdk' },
            { name: '@diy-agent/agent', rel: 'pkgs.ts/agent/agent', unit: 'botsdk' },
            { name: '@diy-agent/agent-client', rel: 'pkgs.ts/agent/agent-client', unit: 'botsdk' },
            { name: '@diy-agent/ui-shadcn', rel: 'pkgs.ts/ui/shadcn', unit: 'workbench' },
            { name: '@diy-agent/flow-loop', rel: 'pkgs.ts/agent/flow-loop', unit: 'pending' },
        ],
        byName: new Map(),
    };
    fixture.byName = new Map(fixture.packages.map((pkg) => [pkg.name, pkg]));

    const from = 'pkgs.ts/agent/agent/src/a.ts';
    const cases = [
        // 同群
        ["import { x } from '@diy-agent/agent-client';", 0, '同群根引用放行'],
        ["import { y } from '@diy-agent/agent-client/sub';", 0, '同群子路径放行'],
        // R1 跨群根引用内部包
        ["import { time } from '@diy-agent/time';", 1, 'R1：跨群引内部包根必须命中'],
        ["import type { T } from '@diy-agent/time';", 1, 'R1：type-only 也计数'],
        ["export { x } from '@diy-agent/time';", 1, 'R1：re-export 也计数'],
        ["const m = await import('@diy-agent/time');", 1, 'R1：字面量动态 import 也计数'],
        ["// import { x } from '@diy-agent/time';", 0, 'R1：注释里的 import 不算'],
        // R2 跨群深引
        ["import { x } from '@diy-agent/time/local';", 1, 'R2：跨群深引内部包必须命中'],
        // R4 公共入口子路径
        ["import { x } from '@diy-agent/common/x';", 1, 'R4：公共入口子路径仍算深引'],
        ["import { x } from '@diy-agent/common';", 0, '走对方公共入口根放行'],
        // 待定（无入口）
        ["import { x } from '@diy-agent/flow-loop';", 1, 'pending 根引用记跨群'],
        // workbench（无入口，非 pending）
        ["import { b } from '@diy-agent/ui-shadcn';", 1, 'R1：有群无入口时内部包根引用命中'],
        // R3 相对路径跨包
        ["import { x } from '../../agent-client/src/a';", 1, 'R3：相对路径跨包必须命中'],
        ["import { x } from './b';", 0, 'R3：包内相对路径放行'],
        // 外部 / 内置
        ["import React from 'react';", 0, '外部包放行'],
        ["import { readFileSync } from 'node:fs';", 0, 'node 内置放行'],
        // 逃生口
        ["import { time } from '@diy-agent/time'; // unit-boundary-ok: 过渡期临时", 0, 'R1：逃生口'],
        ["import { time } from '@diy-agent/time'; // unit-boundary-ok:", 1, 'R1：空理由不算逃生口'],
    ];
    let bad = 0;
    for (const [src, want, name] of cases) {
        const got = findHits(from, src, fixture).length;
        if (got !== want) {
            bad += 1;
            console.error(`✗ 自检失败：${name}（期望 ${want} 命中，实得 ${got}）`);
        }
    }
    // 文档表解析：正例 / 缺表
    const goodDoc = [
        '| 群 | 公共入口 | 说明 |',
        '| --- | --- | --- |',
        '| common | `@diy-agent/common` | 底座 |',
        '| pending | — | 待定 |',
        '',
        '| 包 | 目录 | 群 | 依据 |',
        '| --- | --- | --- | --- |',
        '| `@diy-agent/os` | `pkgs.ts/common/os` | common | 底座 |',
    ].join('\n');
    const parsed = parseUnitDoc(goodDoc);
    if (parsed.errors.length !== 0) {
        bad += 1;
        console.error(`✗ 自检失败：文档表解析正例（期望 0 error，实得 ${parsed.errors.length}）`);
    }
    if (parsed.units.get('common')?.entry !== '@diy-agent/common' || parsed.pkgUnit.get('@diy-agent/os') !== 'common') {
        bad += 1;
        console.error('✗ 自检失败：文档表解析结果不对（入口 / 归群未取到）');
    }
    if (parseUnitDoc('# 空文档').errors.length === 0) {
        bad += 1;
        console.error('✗ 自检失败：缺表的文档必须报错');
    }
    if (bad === 0) console.log(`✓ 自检通过（${cases.length} 个正反例 + 文档表解析）`);
    return bad === 0;
}

function loadEnv() {
    if (!existsSync(DOC_FILE)) {
        console.error('✗ 找不到 docs/standards/package-units.md（包群划分表真源）');
        process.exit(1);
    }
    const env = buildEnv(ROOT, readFileSync(DOC_FILE, 'utf8'));
    if (env.errors.length > 0) {
        for (const error of env.errors) console.error(`✗ ${error}`);
        console.error('\n修法：改 docs/standards/package-units.md 的群表 / 划分表，让每个 workspace 包恰好归一个群。');
        process.exit(1);
    }
    return env;
}

function main() {
    const argv = process.argv.slice(2);
    if (argv.includes('--self-test')) process.exit(selfTest() ? 0 : 1);

    const env = loadEnv();
    const byFile = scan(ROOT, env);
    const total = [...byFile.values()].reduce((sum, hits) => sum + hits.length, 0);

    if (argv.includes('--by-file')) {
        const lines = [
            '# 包群边界存量基线（棘轮：只许减，不许往上调）—— Work #337 u1',
            '# 生成：./sha.sh standards unit-boundary --by-file',
            '# 判据与包群划分表见 docs/standards/package-units.md#unit-boundary',
            ...[...byFile.entries()]
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([path, hits]) => `${path} ${hits.length}`),
        ];
        writeFileSync(BASELINE_FILE, `${lines.join('\n')}\n`, 'utf8');
        console.log(`✓ 已写基线：${byFile.size} 个文件 / ${total} 处 → scripts/unit-boundary-baseline.txt`);
        process.exit(0);
    }

    if (argv.includes('--list')) {
        for (const [path, hits] of [...byFile.entries()].sort()) {
            for (const hit of hits) console.log(`${path}:${hit.line}  [${hit.rule}] ${hit.spec}（${hit.detail}）`);
        }
        console.log(`\n共 ${byFile.size} 个文件 / ${total} 处`);
        process.exit(0);
    }

    if (!existsSync(BASELINE_FILE)) {
        console.error('✗ 基线文件不存在：scripts/unit-boundary-baseline.txt —— 先生成基线');
        process.exit(1);
    }
    const baseline = parseBaseline(readFileSync(BASELINE_FILE, 'utf8'));

    const problems = [];
    const shrunk = [];
    for (const [path, hits] of byFile) {
        const allowed = baseline.get(path);
        if (allowed === undefined) {
            for (const hit of hits) {
                problems.push(`${path}:${hit.line}  [${hit.rule}] ${hit.spec}（${hit.detail}；新文件不许跨群直引）`);
            }
        } else if (hits.length > allowed) {
            for (const hit of hits.slice(allowed)) {
                problems.push(
                    `${path}:${hit.line}  [${hit.rule}] ${hit.spec}（${hit.detail}；基线 ${allowed}，现有 ${hits.length}）`,
                );
            }
        } else if (hits.length < allowed) {
            shrunk.push(`${path}：${allowed} → ${hits.length}`);
        }
    }
    for (const [path, allowed] of baseline) {
        if (!byFile.has(path) && allowed > 0) shrunk.push(`${path}：${allowed} → 0（文件已无跨群违规）`);
    }

    if (problems.length > 0) {
        for (const problem of problems) console.error(`✗ ${problem}`);
        console.error(`\n共 ${problems.length} 处超出基线。修法：跨群 import 走对方群的公共入口（docs/standards/package-units.md）；`);
        console.error('确属例外的，加 `// unit-boundary-ok: <理由>`；**不要往上调基线**。');
        process.exit(1);
    }
    if (shrunk.length > 0) {
        console.log('基线偏大（改好了就把数字调小：./sha.sh standards unit-boundary --by-file）：');
        for (const item of shrunk) console.log(`  ${item}`);
    }
    console.log(`✓ 包群边界规范通过（${byFile.size} 个文件 / ${total} 处存量，均在基线内）`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
