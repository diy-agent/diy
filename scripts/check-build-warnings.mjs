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
// 在 apps/diy2 跑三次 vite build（web / server / cli）带 `--logLevel warn`，产物写临时 outDir
// （**不碰 build/prod**：与并行的 check-migration-gate e2e 不冲突）；
//   · 退出码非 0 ⇒ 构建失败；
//   · 输出非空（logLevel=warn 下 vite 只会打告警）⇒ 有告警。
// 两条都贴原文开头；全过退出 0。
//
// ── 用法 ──
//   node scripts/check-build-warnings.mjs      # check all 护栏；也可单独跑
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP = path.join(ROOT, 'apps/diy2');
const VITE = path.join(ROOT, 'node_modules/vite/bin/vite.js');

if (!existsSync(VITE)) {
    console.error(`✗ 找不到 vite：${path.relative(ROOT, VITE)}（先 ./sha.sh sync-deps）`);
    process.exit(1);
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

console.log('✓ build prod 无告警（web / server / cli）');
