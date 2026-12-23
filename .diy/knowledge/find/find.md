---
desc: 去哪找（各包的职责与路径）
updated: 2026-12-20
---

## main

`diy/` **主 monorepo**（TypeScript 主线）：`pkgs.ts/`（能力包）+ `apps/`（应用）+ `docs/` + `scripts/`；`pkgs/` 是已归档的 Python 包（不演进）。全仓契约见 `AGENTS.md`。

## app

`apps/diy2/` —— diy2 应用本体（包名 `@diy-agent/app-diy2`）：`server/`（RPC 面与聚合）· `src/`（前端，`workbench/` 等）· `tests/` · `sha.sh`。起 lab：`./sha.sh lab --app diy2`；入口与数据根见 `entry/entry.md`。`apps/agent-demo/` 是演示 app。

## core

`pkgs.ts/core/*`：`facts`（yaml 事实库内核，已退役、仅维护参考）· `kb`（知识库：`scanKb` / `writeIndex` / query）· `rpc`（RPC 协议内核）· `template`（提示词模版引擎）· `time` · `migration` · `os` · `log` · `traffic` · `service` · `dev-paths`

## agent

`pkgs.ts/agent/*`：`agent` · `agent-runtime` · `agent-client` · `agent-protocol` · `protocol` · `context` · `compaction` · `tools` · `chat-tools` · `work` · `jobs` · `orchestrator` · `entity-runtime` · `agents-chain` · `attachment` · `code-runtime` · `skills`

## model

`pkgs.ts/model/*`：`catalog`（模型目录，不含 key）· `provider`（`@diy-agent/llm-provider`）· `runtime` · `models-dev-snapshot`

## ui

`pkgs.ts/ui/*`：`shadcn`（`@diy-agent/ui-shadcn`，组件唯一真源）· `agent-ui` · `agent-ui-shadcn` · `entity-chat` · `chat-core` · `chat-transport-rpc` · `a2ui` · `cost-monitor` · `workbench-shell`；UI 规范见 `docs/standards/design.md` 与 `docs/standards/ui-tokens.md`。

## test

`pkgs.ts/test/llm`（`@diy-agent/test-llm`）：测试用 llm fixture；根 `tests/` 放少量跨包 / 守卫测试。

## kb

知识库：项目 `.diy/knowledge/**/*.md`（读：`vars.docs` 挂载树 + `fd` / `rg` / `read`）· 设备 `~/.diy2/knowledge`（要挂载才进上下文）。yaml 事实库已退役，`facts/` 只作历史档案。

## docs

`docs/standards/`（代码规范真源：`README.md` + `design.md` UI 设计标准）· `docs/plans/`（方案稿，带 `> 状态：`）· `docs/observability/` · `docs/*.md`（toolchain / testing / ui-architecture / task-write-contract …）

## scripts

`scripts/`：`check-*`（`./sha.sh check` 的护栏，清单见 `docs/standards/README.md`）· `gen-*` 生成器 · `check-docs.mjs` / `doc-stats.mjs`。命令入口 = `./sha.sh -h`。

## archived

`pkgs/` **Python 包已归档**（旧 diy1 的 diy-app / diy-cli / diy-clirpc / diy-core / diy-test / diy-ui）：代码保留、能力放弃、不装不测不改；`sha-py.sh` 旧入口废弃。旧 diy1 应用（`apps/diy-app`、`diy` 客户端、`./diy.sh`）代码已删（2026-12）；旧数据根 `~/.diy` 目录可能仍在（历史数据，不再使用）。

## ecosystem

邻仓（`~/git/diy/`）：`cloud/`（diy-cloud）· `dev/`（dev 工具链）· `diy-research/` · `quant/` · `diyq/` · `_dev-testbed/`；总览见 `~/git/AGENTS.md` / `~/git/diy/AGENTS.md`。
