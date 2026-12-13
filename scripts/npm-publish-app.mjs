#!/usr/bin/env node
// scripts/npm-publish-app.mjs — 把 apps/* 的**运行产物**组装成发行形态并发布（##478）。
//
// 与 scripts/npm-publish.mjs（能力包）的区别：
//   · 能力包发的是 lib/（`tsc` 产物，`exports` 指 `*.js`）；
//   · app 发的是 `build/prod/` 三份 esbuild 产物 + `bin/` 入口，没有 `exports`，
//     `main` 指 `build/main/index.mjs`，`bin` 指 `bin/<app>.mjs`。
// 共同部分（认证 / registry / 内部依赖版本）走 ./npm-publish-common.mjs。
//
// 为什么非要脚本（2026-10-30 事故）：app-chat@0.1.0 是**手工**攒 dist/ 发出去的 ——
// bin/diy-chat.mjs 只存在于某个人的磁盘上，仓库里没有；此后想修发布体验都无从下手。
// 现在「发布形态」由本脚本定义，源码在 apps/<app>/bin/ 里入库。
//
// 用法：
//   node scripts/npm-publish-app.mjs <appDir> [--prepare-only] [--dry-run]
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { publishDir, releaseManifest, workspacePackages } from './npm-publish-common.mjs';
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

const appDirArg = args.find((a) => !a.startsWith('-'));
if (!appDirArg) {
    console.error('用法: node scripts/npm-publish-app.mjs <appDir> [--prepare-only] [--dry-run]');
    process.exit(2);
}

const appDir = path.resolve(appDirArg);
const pkg = JSON.parse(readFileSync(path.join(appDir, 'package.json'), 'utf8'));
const stageDir = path.join(appDir, opt('out', 'dist'));
// 产物根固定 build/prod（变体轴已废：一份产物跑所有实例，见 docs/plans/2026-11-23-build-run-layout.md）
const buildDir = path.join(appDir, 'build', 'prod');

// 两种产物布局，按产物探测（不靠额外配置，少一处漂移）：
//   electron（diy-app 等）  build/prod/{main,preload,renderer}
//   bundle  （diy2）        build/prod/{web,server,cli} —— server/cli 是单文件 ESM，
//                            全部 @diy-agent/* 与第三方依赖已内联（见 apps/diy2/vite.server.config.ts 的 ssr.noExternal）
const isBundle = existsSync(path.join(buildDir, 'server', 'index.mjs'));
const required = isBundle
    ? ['server/index.mjs', 'cli/index.mjs', 'web/index.html']
    : ['main/index.mjs', 'preload/index.cjs', 'renderer/index.html', 'renderer/index.js'];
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
// bundle 布局的入口（bin/diy2）按固定路径 <包根>/build/prod/cli/index.mjs 找产物，
// 所以 stage 里**必须保留 build/prod 这一层**（electron 是 build/main、build/renderer，没有 prod 层）
const stageBuild = isBundle ? path.join(stageDir, 'build', 'prod') : path.join(stageDir, 'build');
mkdirSync(path.dirname(stageBuild), { recursive: true });
cpSync(buildDir, stageBuild, { recursive: true });

// bin 必须可执行：npm 会按 package.json 的 bin 建软链，但 tarball 里丢了 +x 就只能 `node 路径`
for (const entry of Object.values(pkg.bin ?? {})) {
    const file = path.join(stageDir, entry.replace(/^\.\//, ''));
    if (!existsSync(file)) continue;
    chmodSync(file, statSync(file).mode | 0o111);
}

// 同 npm-publish.mjs：仓根用唯一口径 REPO_ROOT，不靠 `../..` 推（##512 两层布局后不可靠）
const versions = workspacePackages(REPO_ROOT);
const manifest = releaseManifest(pkg, versions);
manifest.bin = pkg.bin;
if (isBundle) {
    // bundle 布局的发行物**不能带 dependencies**：仓内这些包是 private、registry 上没有
    // （见 scripts/check-pkg-visibility.mjs），而产物已经把依赖全部内联。留着的话
    // `npm i -g` 会去 registry 找一堆不存在的包 → 404，装了也用不了。
    console.log(`  · bundle 布局：剥除 dependencies（${Object.keys(manifest.dependencies ?? {}).length} 个，产物已内联）`);
    delete manifest.dependencies;
    delete manifest.optionalDependencies;
    delete manifest.peerDependencies;
    manifest.main = `./${String(pkg.main).replace(/^\.\//, '')}`;
    manifest.files = ['bin/', 'build/prod/'];
} else {
    manifest.main = './build/main/index.mjs';
    manifest.files = ['bin/', 'build/'];
}

const outFile = path.join(stageDir, 'package.json');
writeFileSync(outFile, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`✓ 生成发行版 ${path.relative(process.cwd(), stageDir)}/package.json`);
console.log(
    `  name=${manifest.name}@${manifest.version} main=${manifest.main} bin=[${Object.keys(manifest.bin ?? {}).join(', ')}]`,
);
console.log(`  dependencies=[${Object.keys(manifest.dependencies ?? {}).join(', ')}]`);

if (flag('prepare-only')) process.exit(0);
publishDir(stageDir, { dryRun: flag('dry-run') });
