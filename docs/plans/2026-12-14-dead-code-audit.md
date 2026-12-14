# 死代码审计：从 diy2 的三个入口往外看（2026-12-14 · #73 批 2.5）

> 状态：**草稿**（只活在本分支）。
> 触发：用户 2026-12-14「flow_backup 需要删除，包括很多不用的目录和组件 lib 都要删除
> ……我觉得你要先从 diy2 web 的引用链开始，清除所有不用的代码」。
> 用途：把「谁是真的没人用」钉下来，并说明哪些是**看着没人用、其实还在用**。

## 1. 方法与它的局限

做法：从 diy2 的三个入口跑 import 可达性 BFS，再对每个候选 `rg` 查引用者。

入口：
- renderer `apps/diy2/src/main.tsx`
- server `apps/diy2/server/index.ts`
- cli `apps/diy2/src/cli/index.ts`（`bin/diy2` 只是把 argv 交给 `build/prod/cli/index.mjs`）

**局限（必须说清，否则会误删）**：BFS 只按文本解析 `import / from / require / import()`，
对两类写法会漏：
- 子路径导入 `@diy-agent/x/子路径` 依赖 `exports` 映射，不一定等于 `src/<子路径>`
- 用变量拼的动态 import

所以脚本只产出**候选**，每一条都要 `rg` 核实。本次实测就抓到了两次误判：
`core/os` 与 `core/dev-paths` 在脚本里都是「0 可达」，实际分别被
`agent/tools/src/shell/guard.ts` 与 `apps/diy2/server/registry.ts` 引用 —— 都是活的。

## 2. 判掉并删掉的（本分支）

| 对象 | 判定依据 |
|---|---|
| `pkgs.ts/core/persistence` | 已在 `7fdd091e`（清 diy-app 时代零引用包）删掉；全仓零 import |
| `pkgs.ts/remote/{link,hub}` | 外部引用只有自身注释 + alias 表 + lock 文件；diy2 用 `rpc/ws` + `rpc/cli` |
| `pkgs.ts/ui/workbench` | 同上；现用的是 `workbench-shell` |
| `core/rpc/src/transport/electron` + `probes/electron-transport-close.ts` | diy2 不用 electron transport；electron 已不在依赖里（tsc 报 `Cannot find module 'electron'`） |

## 3. 看着没用、其实还在用（留着，别再动）

| 对象 | 谁在用 |
|---|---|
| `pkgs.ts/core/os` | `pkgs.ts/agent/tools/src/shell/guard.ts` |
| `pkgs.ts/core/traffic` | `pkgs.ts/model/provider/src/types.ts`、`entity-runtime/src/context-tree.ts` |
| `pkgs.ts/core/facts` | `pkgs.ts/core/kb/src/index.ts`（知识库的写侧） |
| `pkgs.ts/core/dev-paths` | `apps/diy2/server/registry.ts` |
| `pkgs.ts/flow_backup` | 已不在 `pkgs.ts/`（`41c7c3c1` 移进 `archive/pkgs/flow-backup`，退出 workspaces） |

## 4. 待决（都不可逆，等一句话）

1. **`archive/pkgs/` 的 6 个包**：`actor` / `flow-backup` / `serial-queue` /
   `session-store-memory` / `ui-core` / `workbench-ui`。它们**不进 workspaces、不参与构建**，
   `archive/README.md` 的定位是「没有消费者、但留个参考」。要「代码量少一些」可以直接删；
   要留参考就保持现状 —— 两者都不影响 diy2。
2. **`bot` / `session` / `store-jsonl` / `store-contract` 这条线**：diy2 当前**一个都不 import**
   （它们只在彼此之间 + 自己的测试里出现）。但它是「Bot 组件化」那条线的产物 ——
   2026-12-14 的方案文档把「迁移阶段的临时内存 bot」定为它的最小样板（批 2 刚为它做了
   `createBotChat` 缺省内存 + `model-runtime` 拆包）。删 = 那条线归零；留 = 仓库里有一段
   当前无人调用的组件。
3. **两份 lock**：`package-lock.json`（npm，在用）与 `bun.lock`（bun，无人维护，
   还列着已删的包）。bun.lock 可以删，但要确认没有谁的脚本在跑 bun。
