#!/usr/bin/env node
// scripts/seed-diy2-sample.mts —— 把**示例容器**种进一个 diy2 数据根（开发 / lab 用）。
//
// 为什么不在启动路径里种（2026-11-29 用户裁）：
//   apps/diy2/server/app.ts 的 seed() 原先写死 `proj:diy` / `proj:cops` / `task:t-001` 三个常量，
//   注释说「只在全新数据根里建」，实现却无条件 `saveRoom` 回去 —— 用户删掉的示例房间重启就复活。
//   示例数据是**开发材料**，不该住应用代码：启动路径只认库，要示例就用 `./sha.sh seed`。
//
// 定义与种入逻辑在 `apps/diy2/server/sample-rooms.ts`（测试同一个 fixture 也用它，一份实现）。
// 那个文件**不被启动路径 import**，只是一份给开发侧用的数据。
//
// 用法：
//   npx tsx scripts/seed-diy2-sample.mts --home run/diy2/lab
//   ./sha.sh seed --home run/diy2/lab                # 包一层（apps/diy2/sha.sh）
//   ./sha.sh seed                                    # 缺省 run/diy2/lab
//
// **不要**指向生产数据根（~/.diy2）：那是用户真数据，示例只会是噪音。脚本会拒绝。

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { openStore } from '@diy-agent/entity-runtime';

import { seedSampleRooms } from '../apps/diy2/server/sample-rooms.ts';

function usage(): never {
    console.error('用法：npx tsx scripts/seed-diy2-sample.mts [--home <数据根>] [--force]');
    console.error('  --home   数据根（缺省 run/diy2/lab）；库里没有 diy2.db 时自动建库（会跑一次迁移）');
    console.error('  --force  示例容器已存在时也覆盖它的 data（默认不动）');
    process.exit(2);
}

const argv = process.argv.slice(2);
let home = 'run/diy2/lab';
let force = false;
for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--home') {
        const value = argv[i + 1];
        if (value === undefined) usage();
        home = value;
        i += 1;
    } else if (arg.startsWith('--home=')) {
        home = arg.slice('--home='.length);
    } else if (arg === '--force') {
        force = true;
    } else if (arg === '-h' || arg === '--help') {
        usage();
    } else {
        console.error(`✗ 未知参数：${arg}`);
        usage();
    }
}

const dataRoot = resolve(home.replace(/^~(?=\/|$)/, homedir()));
const prodRoot = join(homedir(), '.diy2');
if (dataRoot === resolve(prodRoot)) {
    console.error(`✗ 拒绝往生产数据根（${prodRoot}）种示例数据：那是用户的真房间。`);
    console.error('  要示例请指向开发数据根，例如 run/diy2/lab。');
    process.exit(2);
}

const dbPath = join(dataRoot, 'diy2.db');
const fresh = !existsSync(dbPath);
if (fresh) {
    // 新 worktree 的 `run/diy2/lab` 里只有 sync 拷来的配置（没有库）：openStore 会建库 + 跑迁移。
    console.log(`库里还没 diy2.db → 新建（会跑一次迁移）：${dbPath}`);
}

const store = openStore(dbPath);
const result = seedSampleRooms(store, { force });

console.log(`数据根：${dataRoot}${fresh ? '（新建）' : ''}`);
for (const name of result.roles) console.log(`  角色：补了 ${name}（该类型原先没有角色）`);
for (const id of result.created) console.log(`  种入：${id}`);
for (const id of result.replaced) console.log(`  覆盖：${id}`);
for (const id of result.kept) console.log(`  跳过：${id}（已存在）`);
console.log(
    `完成：种入 ${result.created.length} 个，覆盖 ${result.replaced.length} 个，跳过 ${result.kept.length} 个。`,
);
