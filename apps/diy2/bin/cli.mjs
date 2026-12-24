#!/usr/bin/env node
// bin/cli.mjs —— 仓内 dev 入口（`apps/diy2/sha.sh` 的 dev / stop / list / port / status 跑它）。
// 对外全局命令是 `diy`（@diy-agent/diy 的 bin，转给同一棵 CLI 命令树）；旧命令名 `diy2` 已退休
// （2026-12-24：本包不再声明 `bin`，`./sha.sh link` 不会再链出全局 `diy2`）。
//
// 只做三件事，一行命令语义都不留在这：
//   1. 找到 **CLI 产物** `build/prod/cli/index.mjs`（固定路径：一个包目录一份产物）；
//   2. 清掉继承来的 `DIY2_*` 环境变量（本进程与它拉起的子进程都看不见）；
//   3. 把 argv 原样交过去 —— 子命令 / 选项 / help / 退出码 / `web` 的拉起与复用全在 TS 侧
//      （`@diy-agent/diy2-cli` + 参数声明在 pkgs.ts/app/diy2-runtime/src/options.ts）。
//
// 为什么这里不再解析参数（##dev-app 构建对齐的后续）：以前 bin 有一份自己的
// `valueOf` / `has` / `command`，还得把「bin 级选项」从 argv 里摘掉再转给 CLI；
// 服务端入口读另一份 `DIY2_*` 环境变量；CLI 侧第三份 zod 声明 —— 三份描述同一组参数，
// 改一处漏两处。现在「产物之前的逻辑」只剩下面这一个 existsSync。
//
// 为什么清环境而不是读环境：环境变量谁都能改、看不见、还会继承 —— 外层 shell / agent 里
// 漏出来的 `DIY2_ENV=production` 会让一次实验去写生产数据根（实测现场）。规矩是
// **参数走 argv，环境变量只出不进**（见 pkgs.ts/app/diy2-runtime/src/config.ts 文件头）。

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const cliEntry = join(pkgRoot, 'build', 'prod', 'cli', 'index.mjs');

for (const key of Object.keys(process.env)) {
    if (key.startsWith('DIY2_')) delete process.env[key];
}
// 只清配置面（`DIY2_*`）。`DIY_AGENT_HOSTED`（`server/agent-hosted.ts`）**不清**：
// 它不是配置，是「调用方是 diy2 实例 / agent 工具」的判据（#119，禁 agent 重启生产）。

if (!existsSync(cliEntry)) {
    let version = '';
    try {
        version = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')).version ?? '';
    } catch {
        /* 包清单读不到就算了，这行只是提示 */
    }
    console.error(`${version === '' ? 'diy2' : `diy2 ${version}`}：缺 CLI 产物\n  ${cliEntry}`);
    console.error(`  仓库里：cd ${pkgRoot} && ./sha.sh build`);
    console.error('  npm 安装的包：重新安装一次（发布产物里应该带 build/prod/）');
    process.exit(78); // EX_CONFIG
}

// CLI 产物顶层自己做 `process.exit(code)`；这里的 exitCode 只是「万一它没退」的兜底
// 不用顶层 await：Node 22 对未 settle 的顶层 await 会打 Warning（diy web --restart 现场）
void import(pathToFileURL(cliEntry).href)
    .then((loaded) => {
        process.exitCode = loaded?.exitCode ?? process.exitCode ?? 0;
    })
    .catch((err) => {
        console.error(err);
        process.exit(1);
    });
