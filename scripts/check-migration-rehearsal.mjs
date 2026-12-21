#!/usr/bin/env node
// scripts/check-migration-rehearsal.mjs —— 改了迁移面就必须先在 prod 副本上演练过（护栏）。
//
// 判据：
//   ① 本分支（相对 origin/main + 工作区）没动迁移面（pkgs.ts/core/migration/src/**、
//      entity-runtime/src/db.ts）→ 跳过；
//   ② 动了 → 必须存在演练戳 node_modules/.cache/migration-rehearsal.json，且
//      · ok === true；
//      · codeFingerprint === 当前迁移面指纹（演练之后又改过文件 = 戳过期）；
//      · executed >= 1（演练里真跑了至少一条迁移；对已迁到最新的库跑 = 一点没测到你的改动）。
// 怎么过：npx tsx scripts/verify-migration-prod.mts
//         （prod 已跑过这条迁移时，用迁移前的备份副本：--db ~/.diy2/migration/run/<批次>/diy2.db）
// 规范正文：docs/standards/build-and-deps.md#migration-rehearsal
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { STAMP_FILE, changedMigrationSurface, migrationCodeFingerprint, stampPath } from './lib/migration-rehearsal.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const changed = changedMigrationSurface(ROOT);
if (changed === null) {
    console.log('· 判不了相对 main 的差异（不在 git 仓 / 没有 origin/main）→ 跳过迁移演练护栏');
    process.exit(0);
}
if (changed.length === 0) {
    console.log('✓ 本分支没改迁移面，跳过迁移演练护栏');
    process.exit(0);
}

const stampFile = stampPath(ROOT);
const current = migrationCodeFingerprint(ROOT);
const list = [...new Set(changed)].slice(0, 6).join('、') + (changed.length > 6 ? ` 等 ${String(changed.length)} 个文件` : '');

if (!existsSync(stampFile)) {
    console.error(`✗ 本分支改了迁移面（${list}），但没有在 prod 副本上演练过`);
    console.error('  跑：npx tsx scripts/verify-migration-prod.mts');
    console.error('  （prod 已跑过该迁移时用迁移前备份：npx tsx scripts/verify-migration-prod.mts --db ~/.diy2/migration/run/<批次>/diy2.db）');
    console.error(`  成功后脚本会写 ${STAMP_FILE}；判据见 docs/standards/build-and-deps.md#migration-rehearsal`);
    process.exit(1);
}

let stamp;
try {
    stamp = JSON.parse(readFileSync(stampFile, 'utf8'));
} catch {
    stamp = null;
}
if (stamp === null || typeof stamp !== 'object' || stamp.ok !== true) {
    console.error(`✗ 演练戳缺失或不是成功状态：${STAMP_FILE}（删掉重跑 npx tsx scripts/verify-migration-prod.mts）`);
    process.exit(1);
}
if (stamp.codeFingerprint !== current) {
    console.error(`✗ 迁移面在演练之后又改过（戳 ${String(stamp.codeFingerprint)} ≠ 当前 ${current}）→ 重跑演练`);
    console.error('  npx tsx scripts/verify-migration-prod.mts');
    process.exit(1);
}
if (!(Number(stamp.executed) >= 1)) {
    console.error('✗ 上次演练一条迁移都没跑到（库已是最新）—— 没测到你的改动');
    console.error('  用迁移前的备份副本跑：npx tsx scripts/verify-migration-prod.mts --db ~/.diy2/migration/run/<批次>/diy2.db');
    process.exit(1);
}

console.log(
    `✓ 迁移面改动已用 prod 副本演练过（${String(stamp.executed)} 条迁移，${String(stamp.at ?? '')}，源 ${String(stamp.source ?? '?')}）`,
);
