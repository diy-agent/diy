#!/usr/bin/env node
// scripts/npm-publish.mjs — 把「仓内源码形态」的包组装成「发行形态」并发布到 npm。
//
// 为什么不直接 `npm publish`：仓内 package.json 的 `main`/`exports` 指 `src/*.ts`
// （workspace 内部由 vite 直接吃源码，见 apps/diy-app/vite.pkg-deps.ts 的
// WORKSPACE_TS_DEPS），且带 `private: true` 当防手滑护栏。发行物必须换一份
// package.json：`exports` 指 `dist/*.js` + `*.d.ts`，去掉 `private`，`*` 依赖改成 `^<仓内版本>`。
//
// 流程（两步都走本脚本）：
//   --prepare-only  在 <pkg>/dist/ 生成发行版 package.json（不含 private）
//   默认            先生成，再 `npm publish <pkg>/dist`
//
// 用法：node scripts/npm-publish.mjs <pkgDir> [--prepare-only] [--dry-run] [--out=<dir>] [--tag <t>] [--version <v>]
//   `--version` 只改发行物（dist/package.json），不动仓内 package.json；`--tag` 选 dist-tag（canary / next）。
//   版本覆盖（连同内部依赖重写）也可由 env `DIY_PUBLISH_VERSION_OVERRIDES`（JSON：包名→版本）传入（release canary 用）。
//
// 约定（脚本假设，见各包 tsconfig.build.json）：
//   * `tsc -p tsconfig.build.json` 的 rootDir = src、outDir = dist（2026-11-15 起**所有**包都是
//     dist/，老包曾是 lib/）⇒ 产物目录与 src/ 同构，`./src/a/b.ts` 对应 `./a/b.js`。
//   * 产物目录用 `--out=<dir>` 指定（缺省 dist）。⚠️ 各包 sha.sh 的 `--out=` 必须与
//     tsconfig.build.json 的 outDir 一致 —— 一端 lib 一端 dist 就是「✗ lib 不存在」的假错（##522）。
//
// 认证 / registry / 内部依赖版本都在 ./npm-publish-common.mjs（与 app 发布共用一份）。
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
    loadVersionOverrides,
    overrideVersions,
    publishDir,
    releaseManifest,
    workspacePackages,
} from './npm-publish-common.mjs';
import { REPO_ROOT } from './workspace-dirs.mjs';

const args = process.argv.slice(2);
/** 取值（同时认 `--x v` 与 `--x=v`：只认等号会把值静默当缺省） */
const opt = (name, fallback) => {
    const eq = args.find((a) => a.startsWith(`--${name}=`));
    if (eq) return eq.slice(name.length + 3);
    const i = args.indexOf(`--${name}`);
    return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
const VALUE_OPTS = new Set(['--out', '--tag', '--version']);
const outName = opt('out', 'dist');
const flags = new Set(args.filter((a) => a.startsWith('-')));
const pkgDirArg = args.find((a, i) => !a.startsWith('-') && !VALUE_OPTS.has(args[i - 1] ?? ''));
if (!pkgDirArg) {
    console.error('用法: node scripts/npm-publish.mjs <pkgDir> [--prepare-only] [--dry-run] [--out=<dir>] [--tag <t>] [--version <v>]');
    process.exit(2);
}

const pkgDir = path.resolve(pkgDirArg);
const pkg = JSON.parse(readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
const distDir = path.join(pkgDir, outName);

if (!existsSync(distDir)) {
    console.error(`✗ ${path.relative(process.cwd(), distDir)} 不存在 —— 先 build（./sha.sh build）`);
    process.exit(1);
}

/** `./src/index.ts`（或 `./dist/index.js`）→ `./index.js`；目录型条目同样成立 */
const toDistPath = (spec, ext) => {
    const rel = spec.replace(/^\.\//, '');
    const m = rel.match(/^(?:src|dist)\/(.+)$/);
    if (!m) {
        throw new Error(`exports 条目不在 src/ 或 dist/ 下，无法推导产物路径：${spec}`);
    }
    return `./${m[1].replace(/\.(ts|js)$/, ext)}`;
};

if (!pkg.exports || typeof pkg.exports !== 'object') {
    console.error('✗ 仓内 package.json 缺 exports（发行映射的唯一依据）');
    process.exit(1);
}

const distExports = {};
/** 需要拷进 dist 的非 TS 资源（CSS 等）：输出路径（相对 dist）→ 源文件绝对路径 */
const assetCopies = new Map();
for (const [key, value] of Object.entries(pkg.exports)) {
    // 兼容两种仓内形态：老的字符串形式（`./src/index.ts`）与新的条件对象（`{types, default}`）
    const spec = typeof value === 'string' ? value : value?.default;
    if (typeof spec !== 'string') {
        throw new Error(`exports["${key}"] 取不到出口路径（当前：${JSON.stringify(value)}）`);
    }
    // 非 TS/JS 出口（CSS 等，如 `./styles.css` → `./src/styles.css`）：发行物里同路径原样出口，
    // 文件从 src 拷进 dist（tsc 不搬非 TS 文件）。
    if (!/\.(ts|tsx|js|mjs|cjs)$/.test(spec)) {
        const rel = spec.replace(/^\.\//, '').replace(/^(?:src|dist)\//, '');
        distExports[key] = `./${rel}`;
        if (spec.startsWith('./src/')) assetCopies.set(rel, path.join(pkgDir, spec));
        continue;
    }
    distExports[key] = {
        types: toDistPath(spec, '.d.ts'),
        import: toDistPath(spec, '.js'),
        default: toDistPath(spec, '.js'),
    };
}
for (const [rel, src] of assetCopies) {
    const dest = path.join(distDir, rel);
    mkdirSync(path.dirname(dest), { recursive: true });
    cpSync(src, dest);
}
// 包自带的非 TS 资源目录（如 @diy-agent/skills 的 skills/）：跟 dist 一起分发（摊平后包根/skills）。
const skillsDir = path.join(pkgDir, 'skills');
if (existsSync(skillsDir)) {
    rmSync(path.join(distDir, 'skills'), { recursive: true, force: true });
    cpSync(skillsDir, path.join(distDir, 'skills'), { recursive: true });
}

// 仓根**不能**用 `path.resolve(pkgDir, '../..')` 推：##512 把包布局改成 pkgs.ts/<组>/<包>（两层）后，
// 那个表达式对 pkgs.ts/agent/session 得到的是 pkgs.ts —— 于是 versions 为空，任何 `@diy-agent/*`
// 依赖都报「在仓内找不到对应 workspace 包」（2026-11-10 发布就倒在这里）。用唯一口径 REPO_ROOT。
const versions = overrideVersions(workspacePackages(REPO_ROOT), loadVersionOverrides());
const out = releaseManifest(pkg, versions);
const versionOverride = opt('version', undefined);
if (versionOverride) out.version = versionOverride;
const rootEntry = distExports['.'];
out.main = rootEntry.default;
out.types = rootEntry.types;
out.exports = distExports;

const outFile = path.join(distDir, 'package.json');
const nextText = `${JSON.stringify(out, null, 2)}\n`;
// **内容相同就不写**（幂等写）：每次 `build-pkgs` 都会跑这 4 个包的 --prepare-only，
// 无条件 writeFileSync 会把 dist/package.json 的 mtime 刷成当前时间 → tsc -b 把「输出被外部
// 改过」当回事，判依赖它的项目过期（实测每轮多报 code-runtime / remote/link / ui/workbench
// 三个包「dist 落后」，而 vite 只是同一份内容）→ check 恒红、只能 tsc -b --force 收场。
if (!existsSync(outFile) || readFileSync(outFile, 'utf8') !== nextText) {
    writeFileSync(outFile, nextText);
    console.log(`✓ 生成发行版 package.json: ${path.relative(process.cwd(), outFile)}`);
    console.log(`  name=${out.name}@${out.version} exports=[${Object.keys(distExports).join(', ')}]`);
}

if (flags.has('--prepare-only')) process.exit(0);
publishDir(distDir, { dryRun: flags.has('--dry-run'), tag: opt('tag', undefined) });
