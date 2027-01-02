// model-path.ts —— 模型配置（`<数据根>/model/config.yaml`）位置的两档解析。
//
// 从 index.ts 拆出来（u241）：go-usage 也要按同一份 env 找目录，而 index 会 re-export
// go-usage —— 留在 index 里就成了环。这里只依赖 node:path，谁都能引。
//
// 2026-12-29 起模型配置迁到 `<数据根>/model/`（docs/plans/2026-12-29-model-sources.md）：
//   <数据根>/model/config.yaml       配置层（模型配置目录 = modelHome）
//   <数据根>/model/sources/*.json    来源（models.dev 格式：内置 models.dev / custom / 导入来源）

import { dirname, join } from 'node:path';

/** 模型配置目录（`<数据根>/model`）里的配置文件名 */
export const MODEL_CONFIG_FILE = 'config.yaml';

/**
 * 模型配置文件的路径（两档，优先级从高到低）：
 *   1. `DIY_MODEL_CONFIG` —— 显式文件（diy 用它把「本实例的数据根」投影进来）；
 *   2. `$DIY_HOME/model/config.yaml` —— 仓库口径：数据根下 `model/` 目录的配置（diy-app 的 AppConfig.diyHome 同一口径）。
 *   3. 都没有 → `undefined`：**不读任何文件**（key 只能从 env 拿）。
 *
 * 为什么必须参数化（##dev-app 构建对齐）：写死 `~/.diy/model/config.yaml` 时，把数据根换成
 * `run/diy-app/lab` 只隔离了 sqlite，配置仍读生产真账号 —— 「隔离」是假的：lab 里的实验
 * 会用生产 key，而任何人以为自己在沙箱里。
 *
 * 为什么删掉「回落 `~/.diy/model.yaml`」这一档（2026-11-23）：后两档（env 缺省 / 数据根缺省）
 * 只要有一档回指生产，隔离就是假的。测试实例应当**完整依赖自己的数据根**：缺配置就报「缺 key」。
 * 开发期由 lab 种子脚本（仓内 `scripts/`，仅开发）把 `~/.diy` 的配置填充进去（准备动作，不是运行时
 * 查找）；**发布产物不依赖它** —— 全新数据根在「设置 → 模型」页里就能配出来。
 */
export function modelConfigPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
    const explicit = env['DIY_MODEL_CONFIG']?.trim();
    if (explicit !== undefined && explicit !== '') return explicit;
    const home = env['DIY_HOME']?.trim();
    if (home !== undefined && home !== '') return join(home, 'model', MODEL_CONFIG_FILE);
    return undefined;
}

/**
 * 模型配置目录（= `config.yaml` 所在目录，`<数据根>/model`）。
 *
 * `@diy-agent/model-catalog` 是按**目录**读的（`<modelHome>/config.yaml` + `<modelHome>/sources/*.json`），
 * 而 diy 的配置入口是「一个文件」（`DIY_MODEL_CONFIG`）。两者的连接点就是 `dirname` ——
 * 所以 `config.yaml` 与 `sources/` 必须落在同一目录（`sha.sh sync` 与迁移后的 `~/.diy/model/` 都是这个布局）。
 */
export function modelHome(env: NodeJS.ProcessEnv = process.env): string | undefined {
    const path = modelConfigPath(env);
    return path === undefined ? undefined : dirname(path);
}
