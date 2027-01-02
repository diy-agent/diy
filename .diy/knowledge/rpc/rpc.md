---
desc: diy-rpc：包内定位（cli / core / entry / publish / transport）+ 硬约束（browser / esm-ext / publish-flow）
updated: 2026-12-23
---

## cli

`src/cli/` CLI 桥：`_parser.ts` 在**调用方**进程读 stdin / `*-file` 选项（handler 跑在被调的 app 进程，fd 0 与 cwd 都不是调用方的）

（见 e05fa9c3:pkgs.ts/common/rpc/AGENTS.md:10）

## core

`src/core/` 平台无关核：

- `rpc.ts`（`RpcSchema`：`group` / `unary` / `serverStream` / `clientStream` / `bidi` + `createTypedClient`）
- `meta.ts`（过程元数据 + zod 桥）· `typed-client.ts`
- `server-binding.ts`（`use({prefix,api,handlers})` / `_on`）· `channel-*.ts`（信封绑定）· `mem.ts`（内存传输对）
- `scope.ts`（`mountService` / `createScopedClient` —— 前缀归使用方）· `service.ts`（`HandlersOf` + **兼容层 `defineService`**，已标 deprecated）
- `error.ts` · `types.ts` · `_tree.ts` / `_async-queue.ts` / `_cli-meta.ts`（内部原语）

**`router()` / `createHandler()` / `createClient()` 已不存在**（2026-11 被 `group` + `use` + `createTypedClient` 取代）。

## entry

`src/index.ts` 根入口（副作用加载 `core/_cli-meta` 的 zod 补丁，再全量 re-export `core`）；子路径入口见 `package.json` 的 `exports`：`./http` `./ws` `./ws/browser` `./electron/main` `./electron/renderer` `./cli`

（见 e05fa9c3:pkgs.ts/common/rpc/AGENTS.md:7）

## publish

发布形态：`tsconfig.build.json`（NodeNext + emit 到 `dist/`）· 分发脚本 `scripts/npm-publish.mjs`

（见 e05fa9c3:pkgs.ts/common/rpc/AGENTS.md:11）

## transport

`src/transport/` 传输实现：

| 入口 | 实现 | 浏览器 |
|---|---|---|
| `./http` | `node:http2`（h2c） | ❌（浏览器不支持 h2c） |
| `./ws` | `ws` 包 socket（Node） | — |
| `./ws/browser` | `connectWs` / `wsLikeOf`：浏览器 `WebSocket` → `WsLike` | ✅ |
| `./electron/*` | IPC | — |
| `./cli` | 进程内 | — |

`ws/{types,transport}.ts` **不依赖 Node**，Node 与浏览器共用；浏览器只是多一层形状适配
（`addEventListener → on`、强制 `binaryType='arraybuffer'`）。这条路径被
`tsconfig.browser.json` 覆盖（见 `rpc.rule#browser`）。

## browser

**内核 + ws 传输必须浏览器安全，其余传输层不承诺**：`tsconfig.browser.json`（`./sha.sh check` 里跑）
的 `include` 是 `src/index.ts` + `src/core/**` + `src/transport/ws/{types,transport,browser,index}.ts`；
**Node 特有 API 只准出现在 `src/transport/http|electron|cli`**（`http-client-binding.ts` 的
`node:http2`、electron 的 `ipcMain`），`src/core/**` 与 `src/transport/ws/**` 一律不许。

判据一句话：**新增文件想进浏览器构建，就必须在 `types: [] + DOM` 下编译通过**；进不了就放
Node 专属目录，不要偷偷 import 进 core。

（见 pkgs.ts/common/rpc/tsconfig.browser.json）

## esm-ext

源码内相对 import/export **必须带 `.js` 扩展名**（指向 `.ts`）：发布构建是 `module: NodeNext`，要求显式扩展名；vite/vitest 会把它映回 `.ts`

（见 e05fa9c3:pkgs.ts/common/rpc/AGENTS.md:15）

## publish-flow

发布**只走** `./sha.sh publish`（= `tsc -p tsconfig.build.json` + `scripts/npm-publish.mjs`，后者在 `dist/` 生成发行版 package.json 再 `npm publish dist`）。仓内 `package.json` 的 `main`/`exports` 恒指 `src/*.ts` 且留 `private:true`（防手滑护栏）—— **发行 exports 由仓内 exports 推导**，新增子路径入口自动带上，别在脚本里另写一份清单

（见 e05fa9c3:pkgs.ts/common/rpc/AGENTS.md:17）
