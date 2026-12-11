#!/usr/bin/env node
// scripts/check-migration-order.mjs —— 迁移**只能追加**（编号必须连续、顺序必须一致）。
//
// 为什么要有这条（2026-12-11）：迁移的执行顺序 = `index-list.ts` 里的数组顺序，而 `id` 是
// 语义名（`entry-not-logged`），不是序号 —— 于是「在中间插一条」在代码里是合法的，在库上却是
// 灾难：已经跑过后续迁移的库会按数组顺序重排，`schema_migrations` 的 `applied_at` 与实际执行
// 顺序再也对不上，排障时无法还原「这个库当初是按什么顺序变的」。
//
// 判据（全部静态，不碰库）：
//   ① 目录里 `NNN-*.ts` 的编号必须从 001 连续递增（删一条旧迁移 = 跳号 = 红）；
//   ② `index-list.ts` 的导入顺序必须与编号一致（`mNN` 指向 `NNN-…`）；
//   ③ 导入条数 = 目录文件数（新增文件忘了登记 = 红）。
//
// 这三条合起来等价于「新迁移只能加到末尾」：历史编号已占满 1..N，新文件只能是 N+1。
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { MIGRATION_DIR } from './lib/migration-checksums.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = path.join(ROOT, MIGRATION_DIR);

const files = readdirSync(DIR)
    .filter((name) => /^\d{3}-.+\.ts$/.test(name))
    .sort();
const list = readFileSync(path.join(DIR, 'index-list.ts'), 'utf8');
const imports = [...list.matchAll(/import \{ migration as m(\d+) \} from '\.\/(\d{3})-[^']+\.js';/g)].map(
    (match) => ({ varNo: Number(match[1]), fileNo: Number(match[2]) }),
);

const problems = [];

// ① 编号连续
files.forEach((name, index) => {
    const no = Number(name.slice(0, 3));
    if (no !== index + 1) {
        problems.push(
            `目录编号不连续：第 ${String(index + 1)} 个文件是 ${name}（应为 ${String(index + 1).padStart(3, '0')}-…）`,
        );
    }
});

// ② 导入顺序与编号一致
if (imports.length !== files.length) {
    problems.push(`index-list.ts 导入了 ${String(imports.length)} 条，目录里有 ${String(files.length)} 个迁移文件`);
}
imports.forEach((item, index) => {
    if (item.varNo !== index + 1) {
        problems.push(
            `index-list.ts 第 ${String(index + 1)} 个导入是 m${String(item.varNo)}（应为 m${String(index + 1)}）—— 顺序必须与编号一致`,
        );
    }
    if (item.fileNo !== item.varNo) {
        problems.push(
            `m${String(item.varNo)} 指向 ${String(item.fileNo).padStart(3, '0')}-…（变量编号与文件名编号不一致）`,
        );
    }
});

// ③ 数组里出现的顺序也必须一致（防止有人把 import 顺序理好、数组却手写成别的顺序）
const arrayBody = /export const migrations: ReadonlyArray<Migration> = \[([\s\S]*?)\];/.exec(list)?.[1] ?? '';
const arrayOrder = [...arrayBody.matchAll(/\bm(\d+)\b/g)].map((match) => Number(match[1]));
if (arrayOrder.length > 0 && arrayOrder.some((no, index) => no !== index + 1)) {
    problems.push('migrations 数组里的顺序与编号不一致（执行顺序 = 数组顺序，必须按编号递增）');
}

if (problems.length > 0) {
    console.error('✗ 迁移顺序不对（迁移只能追加，新文件编号 = 当前最大 + 1）');
    for (const problem of problems) console.error(`  · ${problem}`);
    process.exit(1);
}

console.log(`✓ 迁移顺序正确（${String(files.length)} 条，001..${String(files.length).padStart(3, '0')} 连续递增）`);
