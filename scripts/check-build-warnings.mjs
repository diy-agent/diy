#!/usr/bin/env node
// scripts/check-build-warnings.mjs —— 「产物构建不许带告警」护栏（check all 的慢护栏）
//
// ── 为什么需要它（2026-12-22 用户）──
// `./sha.sh build prod` 曾每次吐 56 条 react-compiler 诊断（全部来自 pkgs.ts/*/dist 的 tsc 产物被
// plugin-react 又编译一遍）+ 第三方 direct eval 告警：1350 行输出里真信息被淹、还烧 token。
// 关键是它们**不让 vite 退出非零**（build 照样 exit 0）⇒ 告警悄悄长出来没人发现。
// 这条护栏把「构建带告警 / 构建失败」变成 check 的红：PR 前就能看到，不用等 build 时刷屏。
//
// ── 判据 ──
// 在 apps/diy 跑三次 vite build（web / server / cli）带 `--logLevel warn`，产物写临时 outDir
// （**不碰 build/prod**：与并行的 check-migration-gate e2e 不冲突）；
//   · 退出码非 0 ⇒ 构建失败；
//   · 输出非空（logLevel=warn 下 vite 只会打告警）⇒ 有告警。
// 两条都贴原文开头；全过退出 0。
//
// ── 用法 ──
//   node scripts/check-build-warnings.mjs            # check 护栏；也可单独跑
//   node scripts/check-build-warnings.mjs --force    # 忽略输入指纹缓存，强制重跑三次 build
//
// ── 输入指纹缓存（Work #332 u1）──
// 这条护栏进了 `check fast`（与 `check all` 同一集合）后每跑一次 check 都要 ~7s 三个 vite build。
// 结论完全由「构建输入」决定：apps/diy 源码/配置 + pkgs.ts（工作区包 src/dist）一字节没变，
// 重跑必然同一个结果。所以把输入树的 (路径, size, mtimeMs) 汇总成指纹存 node_modules/.cache，
// 指纹命中就跳过（打印原因）；想强制重跑用 `--force`。判据没放宽（输入变了就重跑）。
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP = path.join(ROOT, 'apps/diy');
const VITE = path.join(ROOT, 'node_modules/vite/bin/vite.js');
const CACHE = path.join(ROOT, 'node_modules/.cache/build-warnings.stamp');
const FORCE = process.argv.includes('--force');

if (!existsSync(VITE)) {
    console.error(`✗ 找不到 vite：${path.relative(ROOT, VITE)}（先 ./sha.sh sync-deps）`);
    process.exit(1);
}

/** 把一棵树的 (相对路径, size, mtimeMs) 汇进 hash（node_modules / build / .git 不算构建输入） */
function treeFingerprint(hash, dir) {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === 'build' || entry.name === '.git') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            treeFingerprint(hash, full);
        } else if (entry.isFile()) {
            const st = statSync(full);
            hash.update(path.relative(ROOT, full));
            hash.update(String(st.size));
            hash.update(String(st.mtimeMs));
        }
    }
}

const digest = createHash('sha256');
for (const dir of [path.join(APP, 'src'), path.join(APP, 'server'), path.join(APP, 'bin'), path.join(ROOT, 'pkgs.ts')]) {
    treeFingerprint(digest, dir);
}
for (const file of [
    'package.json',
    'bun.lock',
    'tsconfig.json',
    'apps/diy/package.json',
    'apps/diy/index.html',
    'apps/diy/vite.config.ts',
    'apps/diy/vite.server.config.ts',
    'apps/diy/vite.cli.config.ts',
]) {
    const full = path.join(ROOT, file);
    if (!existsSync(full)) continue;
    const st = statSync(full);
    digest.update(file);
    digest.update(String(st.size));
    digest.update(String(st.mtimeMs));
}
const want = digest.digest('hex');
if (!FORCE && existsSync(CACHE) && readFileSync(CACHE, 'utf8').trim() === want) {
    console.log('· 构建输入指纹未变，跳过构建告警护栏（想重跑加 --force）');
    process.exit(0);
}

const TARGETS = [
    { name: 'web', args: [] },
    { name: 'server', args: ['--config', 'vite.server.config.ts'] },
    { name: 'cli', args: ['--config', 'vite.cli.config.ts'] },
];

const tmp = mkdtempSync(path.join(tmpdir(), 'diy-build-warn-'));
const failures = [];

for (const target of TARGETS) {
    const res = spawnSync(process.execPath, [VITE, 'build', ...target.args, '--logLevel', 'warn', '--outDir', path.join(tmp, target.name)], {
        cwd: APP,
        encoding: 'utf8',
        env: { ...process.env, NO_COLOR: '1' },
    });
    const output = `${res.stdout ?? ''}${res.stderr ?? ''}`.replace(/\x1b\[[0-9;]*m/g, '').trim();
    if (res.status !== 0 || res.error) {
        failures.push(`${target.name}: 构建失败（exit ${res.status ?? res.error?.message}）\n${output || '(无输出)'}`);
    } else if (output !== '') {
        failures.push(`${target.name}: 有构建告警（logLevel=warn 仍输出）\n${output}`);
    }
}

rmSync(tmp, { recursive: true, force: true });

if (failures.length > 0) {
    // 只贴前 60 行：完整日志会把 check 的输出淹掉
    console.error(`✗ build prod 有告警 / 失败（${failures.length} 个目标）：`);
    for (const failure of failures) {
        const lines = failure.split('\n');
        console.error(lines.slice(0, 60).map((line) => `    ${line}`).join('\n'));
        if (lines.length > 60) console.error(`    …（共 ${lines.length} 行）`);
    }
    process.exit(1);
}

mkdirSync(path.dirname(CACHE), { recursive: true });
writeFileSync(CACHE, `${want}\n`);
console.log('✓ build prod 无告警（web / server / cli）');
