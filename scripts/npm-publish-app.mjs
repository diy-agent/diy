#!/usr/bin/env node
// scripts/npm-publish-app.mjs — 把 apps/* 的**运行产物**组装成发行形态并发布（##478）。
//
// 与 scripts/npm-publish.mjs（能力包）的区别：
//   · 能力包发的是 dist/（`tsc` 产物，`exports` 指 `*.js`）；
//   · app 发的是 `build/prod/{web,server,cli}`（vite 产物，自包含 bundle）+ `bin/` 入口，
//     没有 `exports`，`main` 指 `build/prod/server/index.mjs`，`bin` 指 `bin/diy.mjs`（@diy-agent/diy）（2026-12-22：
//     对齐 diy2 现行产物根；旧 Electron 的 main/preload/renderer 形态已随 diy-app 删除）。
// 共同部分（认证 / registry / 内部依赖版本）走 ./npm-publish-common.mjs。
//
// 为什么非要脚本（2026-10-30 事故）：app-chat@0.1.0 是**手工**攒 dist/ 发出去的 ——
// bin/diy-chat.mjs 只存在于某个人的磁盘上，仓库里没有；此后想修发布体验都无从下手。
// 现在「发布形态」由本脚本定义，源码在 apps/<app>/bin/ 里入库。
//
// 两种 app 形态都走这里：
//   · 服务端 app（apps/diy2）= build/prod/{web,server,cli}；
//   · Electron 薄壳（pkgs.ts/app/diy）= build/prod/{main/index.mjs, electron-bootstrap.mjs}，
//     它的 main 是 vite 单文件 bundle（已内联 @diy-agent/diy2-runtime）→ 发行 manifest 去掉那个内联依赖；
//     运行时靠 bin/ 的 electron-bootstrap 准备 Electron 二进制。
//
// 实验版（dist-tag 隔离，latest 不动）：
//   node scripts/npm-publish-app.mjs <appDir> --version 0.0.2-exp.0 --tag exp
//   `--version` 只改发行物（dist/package.json），**不动仓内 package.json** 的版本。
//
// 用法：
//   node scripts/npm-publish-app.mjs <appDir> [--prepare-only] [--dry-run] [--tag <t>] [--version <v>]
import { chmodSync, cpSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { publishDir, releaseManifest, workspacePackages, loadVersionOverrides, overrideVersions } from './npm-publish-common.mjs';
import { PUBLISH_TARGETS } from './publish-targets.mjs';
import { REPO_ROOT } from './workspace-dirs.mjs';

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
// 取值同时接受 `--x=v` 与 `--x v` 两种写法：只认等号形式时，`--out app` 会被
// 静默当成没传，回落到缺省值（2026-11-10 发布时就是这个「参数传了却不生效」，##522）
const opt = (name, fallback) => {
    const eq = args.find((a) => a.startsWith(`--${name}=`));
    if (eq) return eq.slice(name.length + 3);
    const i = args.indexOf(`--${name}`);
    return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};

const appDirArg = args.find((a, i) => !a.startsWith('-') && !['--out', '--tag', '--version'].includes(args[i - 1] ?? ''));
if (!appDirArg) {
    console.error('用法: node scripts/npm-publish-app.mjs <appDir> [--prepare-only] [--dry-run] [--tag <t>] [--version <v>]');
    process.exit(2);
}

const appDir = path.resolve(appDirArg);
const pkg = JSON.parse(readFileSync(path.join(appDir, 'package.json'), 'utf8'));
const stageDir = path.join(appDir, opt('out', 'dist'));
// 产物根固定 build/prod（变体轴已废：一份产物跑所有实例；设计见归档 ~/.diy2/docs-archive/plans/2026-11-23-build-run-layout.md）
const buildDir = path.join(appDir, 'build', 'prod');

// Electron 薄壳：build/prod 里是 main/index.mjs + electron-bootstrap.mjs（没有 server/web/cli）
const electronShell = existsSync(path.join(buildDir, 'main', 'index.mjs'));
const required = electronShell ? ['main/index.mjs', 'electron-bootstrap.mjs'] : ['server/index.mjs', 'cli/index.mjs', 'web/index.html'];
const missing = required.filter((f) => !existsSync(path.join(buildDir, f)));
if (missing.length) {
    console.error(`✗ build/prod 不完整（缺 ${missing.join(' / ')}）—— 先 ./sha.sh build`);
    process.exit(1);
}
if (!existsSync(path.join(appDir, 'bin'))) {
    console.error('✗ 缺 bin/ 目录（app 的 CLI 入口必须入库，见 ##478）');
    process.exit(1);
}

// ── 组装 ────────────────────────────────────────────────
rmSync(stageDir, { recursive: true, force: true });
cpSync(path.join(appDir, 'bin'), path.join(stageDir, 'bin'), { recursive: true });
cpSync(buildDir, path.join(stageDir, 'build', 'prod'), { recursive: true });

// bin 必须可执行：npm 会按 package.json 的 bin 建软链，但 tarball 里丢了 +x 就只能 `node 路径`
for (const entry of Object.values(pkg.bin ?? {})) {
    const file = path.join(stageDir, entry.replace(/^\.\//, ''));
    if (!existsSync(file)) continue;
    chmodSync(file, statSync(file).mode | 0o111);
}

// 同 npm-publish.mjs：仓根用唯一口径 REPO_ROOT，不靠 `../..` 推（##512 两层布局后不可靠）
const versions = overrideVersions(workspacePackages(REPO_ROOT), loadVersionOverrides());
const manifest = releaseManifest(pkg, versions);
if (electronShell) {
    manifest.main = './build/prod/main/index.mjs';
    // 壳的 main 是 vite 单文件 bundle（@diy-agent/diy2-runtime 已内联）—— 运行时不需要、也不该让 npm 装它
    if (manifest.dependencies) delete manifest.dependencies['@diy-agent/diy2-runtime'];
    // electron 在仓内放 devDependencies（electron-builder 只允许它在那儿）；发行物里必须是运行依赖：
    // bin/diy.mjs 要 resolve('electron') 找版本 + 准备二进制（与旧 app-chat 的 npm 形态同口径）
    const electronRange = pkg.devDependencies?.electron;
    if (typeof electronRange === 'string' && electronRange !== '') {
        manifest.dependencies = { ...(manifest.dependencies ?? {}), electron: electronRange };
    }
} else {
    manifest.main = `./${String(pkg.main ?? 'build/prod/server/index.mjs').replace(/^\.\//, '')}`;
    // app 运行产物是自包含 bundle：内联的工作区包不需要装 —— 只留真有发行物的 @diy-agent/* 依赖
    // （diy2-* 这类内部库没进 publish-targets、不在 npm 上；留着会让 npm i 撞 404）
    const publishable = new Set(
        PUBLISH_TARGETS.map((dir) => JSON.parse(readFileSync(path.join(REPO_ROOT, dir, 'package.json'), 'utf8')).name),
    );
    if (manifest.dependencies) {
        for (const name of Object.keys(manifest.dependencies)) {
            if (name.startsWith('@diy-agent/') && !publishable.has(name)) {
                console.log(`  · 去掉内联的工作区依赖 ${name}（不在 publish-targets）`);
                delete manifest.dependencies[name];
            }
        }
    }
}
manifest.bin = pkg.bin;
manifest.files = ['bin/', 'build/prod/'];
const versionOverride = opt('version', undefined);
if (versionOverride) manifest.version = versionOverride;

const outFile = path.join(stageDir, 'package.json');
writeFileSync(outFile, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`✓ 生成发行版 ${path.relative(process.cwd(), stageDir)}/package.json`);
console.log(
    `  name=${manifest.name}@${manifest.version} main=${manifest.main} bin=[${Object.keys(manifest.bin ?? {}).join(', ')}]`,
);
console.log(`  dependencies=[${Object.keys(manifest.dependencies ?? {}).join(', ')}]`);

if (flag('prepare-only')) process.exit(0);
publishDir(stageDir, { dryRun: flag('dry-run'), tag: opt('tag', undefined) });
