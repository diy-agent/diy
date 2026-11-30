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

import { defaultModelKeyOf, modelProviders, openStore } from '@diy-agent/entity-runtime';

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

/**
 * 从**这个数据根**的 model.yaml 里挑一个可用模型给新角色。
 *
 * 为什么必须有：补出来的角色原先写死 `modelKey: null`，于是 seed 出来的 lab 里
 * 「默认模型」一栏是空的 —— 看起来像「没配模型」，而 model.yaml 其实就在那儿，
 * 只是没人引用它。挑法：`model.yaml` 写了 `defaultModel` 就用它；没写则取第一个
 * 「有账号 + 有启用模型」的 provider 的第一个模型（seed 是开发材料，猜是合理的，且会打印出来）。
 */
function pickModelKey(dataRoot: string): string | undefined {
    const env = { ...process.env, DIY_HOME: dataRoot } as NodeJS.ProcessEnv;
    const declared = defaultModelKeyOf(env);
    if (declared !== undefined && declared !== '') return declared;
    const provider = modelProviders(env).find(
        (candidate) => candidate.accounts.length > 0 && candidate.models.some((model) => model.enabled),
    );
    if (provider === undefined) return undefined;
    const account = provider.accounts[0]?.name;
    const model = provider.models.find((candidate) => candidate.enabled);
    if (account === undefined || model === undefined) return undefined;
    return `${account}@${provider.id}/${model.id}`;
}

const store = openStore(dbPath);
const modelKey = pickModelKey(dataRoot);
const result = seedSampleRooms(store, { force, modelKey });

console.log(`数据根：${dataRoot}${fresh ? '（新建）' : ''}`);
for (const name of result.roles) console.log(`  角色：补了 ${name}（该类型原先没有角色）`);
if (result.roles.length > 0) {
    console.log(
        modelKey === undefined
            ? '  ⚠ 角色模型：没从 model.yaml 挑到可用模型（先填配置，或去 UI 里选）'
            : `  角色模型：${modelKey}`,
    );
}
for (const id of result.created) console.log(`  种入：${id}`);
for (const id of result.replaced) console.log(`  覆盖：${id}`);
for (const id of result.kept) console.log(`  跳过：${id}（已存在）`);
console.log(
    `完成：种入 ${result.created.length} 个，覆盖 ${result.replaced.length} 个，跳过 ${result.kept.length} 个。`,
);
