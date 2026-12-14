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

## 3b. 用 knip 能不能把剩下的扫干净（2026-12-14 实测）

**先纠正一个方法层面的误解：tree-shaking 干不了这件事。** 它是**打包期**的优化
（从入口出发，把不可达的导出从产物里摘掉）—— 它不报告、不持久化，也不会告诉你「哪些源码该删」。
而且 tightened 一下：diy2 的 `vite build` 本来就在做 tree-shaking，所以「产物里没用的东西」已经
被摘了；想删的是**仓库里的源码**，那是静态分析的事。

**knip 能，但直接跑噪音很大。** 实测第一步就踩到：它把 `apps/diy2` 的整条入口链
（`server/index.ts` / `src/cli/index.ts` / 三个 `vite.*.config.ts`）报成「未使用文件」——
因为 `knip.json` 只给 `pkgs.ts/*/*` 与 `scripts/` 配了 entry，**没配 app**。

补上 `apps/diy2` 的 entry（主应用 + 两个 lab 页 + server/dev/migrate-mode + cli + 三个 vite 配置）
后，结果变了：

| 类别 | 数量 | 可信度 |
|---|---|---|
| Unused files | **0**（配 entry 前是 12，全是误报） | 高（配好 entry 后可直接进 CI） |
| Unlisted dependencies | 33（`zod` / `@opentelemetry/core` 等用了但没声明） | 高，属于「补声明」 |
| Unused dependencies | 17 | **混着误报**：`react-markdown`（`Markdown.tsx` 在用）、`class-variance-authority`（`button.tsx` 在用）、`@diy-agent/ui-shadcn`（`AreaHost.tsx` 在用）都被报成 unused |
| Unused devDependencies | 8 | 大半是工具型（`tailwindcss` / `playwright-core` / `oxfmt` / `oxlint`）—— 它们是命令，不是 import |

结论：knip 适合当 **「未使用文件 + 未声明依赖」** 的守卫，不适合当「删导出 / 删依赖」的判据。
后两者仍要 `rg` 核实（与 §1 那段脚本 + rg 的方法一样）。

## 4. 已决并执行（2026-12-14，用户三题全选「删」）

1. **`archive/pkgs/` 6 个包**（actor / flow-backup / serial-queue / session-store-memory /
   ui-core / workbench-ui）→ 全删。它们本来就不进 workspaces、不参与构建。
2. **`bot` / `session` / `store-jsonl` / `store-contract`** → 全删（diy2 一个都不 import）。
   **但有一处依赖必须先搬**：`@diy-agent/llm-provider`（活的）在生产代码里 `import type … from
   '@diy-agent/session'` —— `ChatMessage` / `SessionDelta` / `ChatOptions` / `LlmPort` 这四个
   端口类型搬进了 `provider/src/types.ts`（provider 就是 `LlmPort` 的实现方，端口形状跟着
   实现走）；它的测试也改成直接消费 `LlmPort.chat()` 增量流，不再绕 `createSession`。
3. **`bun.lock`** → 删（与 `package-lock.json` 并存、无人维护、还列着已删的包）。
