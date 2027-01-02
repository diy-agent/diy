---
desc: 总入口：什么信息去哪里查（问路）+ 各包定位（pkg-*）
updated: 2026-12-31
---

## agent

「谁在跑 / 跟别的 agent 说话 / 中止别人」→ `run_code` 里 `api.chat.list({})`（看 `running`）· `api.chat.send({ chatId, text })`（以你自己 bot 的身份发；作者 / 来源由 RPC 上下文自动带）· `api.chat.history({ id, limit })` · `api.chat.cancel({ id, botId? })`。**别找 CLI**：`diy` 客户端已删（#73），`bin` 里的 `diy` 是悬空软链。

## cmd

「这命令怎么用 / 有什么能力」→ `apiHelp()`（`run_code` 里后台 RPC 的全量签名，唯一真源）· 运维命令行看 `diy --help`（list / stop / port / home / web / docs / runs / usage / sessions / traces / ops / service）。

## code

「这功能在哪 / 怎么实现」→ `read .diy/knowledge/where/where.md`（`pkg-*` 各包定位）+ `rg`/`fd`（排 `.venv` `node_modules` `dist`）；扫前先 `du -d 1 -h` 看体量。

## config

「X 怎么配」三处：模型/价格 `$DIY_HOME/model/config.yaml` + `model/sources/*.json`（读值走 `api.models.list({})` / `api.models.config({})`）· 人物 `$DIY_HOME/personas.yaml` · 上下文组装 `$DIY_HOME/context.yaml`。代码内缺省值走 `where#code`。

## data

「工具调用频次 / 失败率 / 失败原因分类」→ `./sha.sh tools-stats`（只读统计 `~/.diy/diy.db`；口径与结论见 `docs/tool-governance.md`）。

「某个任务的账本 / 某段时间的用量 / 事件表长什么样」→ 首选 `run_code` 里的 `api.*`（`apiHelp()` 一次列全，如 `api.workItems.list({ id })`）—— 返回值是对象，不用解析、不用拷库。**任意形状**的聚合 / join 走 SQL：首选 `run_code` 里的 `api.db.query({ sql, params?, limit? })`（只读查库口，不依赖机器上有 sqlite3；单条 SELECT/WITH/EXPLAIN/PRAGMA，缺省 200 行 / 64KB，超出标 `truncated:true`）；shell 里才有 `sqlite3 -readonly $DIY_HOME/diy.db "…"` 或 `new DatabaseSync(path, { readOnly: true })`。**只读直连就行**，别 `cp` 活库 —— WAL 下 `cp` 到的是撕裂快照，会报 `database disk image is malformed`，那不是只读的错。只有「要一份稳定快照做重活」（迁移演练 / 备份）才 `sqlite3 … ".backup out.db"`。

## doc

「设计稿 / 方案 / 计划」→ 任务自己的会话目录（`dirs.home`）或 `docs/plans/`（开篇 `> 状态：草稿|候选|定稿`，`scripts/check-docs.mjs` 查）；2026-12-16 迁出的旧稿在 `~/.diy/docs-archive/plans/`。`docs/standards/` 是代码规范真源、`docs/standards/design.md` 是 UI 设计标准；信封的 `docs` 单元 = 挂载目录树（挂载根目录 key = 从家目录算的路径如 `git/diy/diy/docs` → 相对路径 → `{ size, desc? }`，没写 desc 就不输出该字段；默认只挂项目 `docs`，`.diy/mounts.yaml` 的 `mounts: [path...]` 可加挂载目录），正文 `read <路径>`；**按项目路径求仓库根** —— 项目不在仓库内则整节缺席（lab 的 sample-project 就是这样）；任务自己的产出在 `$DIY_HOME/<taskUri>/gen/`。

## fact

「X 现在是什么 / 有没有约定」→ `rg <词> .diy/knowledge`（多词=与）→ `fd .diy/knowledge/<主题> -e md` → `read <路径>`；`vars.docs` 里每条带 `size` + frontmatter `desc`。**先查库，再 rg**。

## history

「当时为什么这么定 / 做过什么」→ `api.history.overview` → `api.history.search` → `api.history.get` · `api.history.timeline({ id })`（两档预算找回：主时间线 + 更早 user 发言，压缩后先调它）· `api.history.messages({ id, turns })`（最近几轮原文）· `api.journal.list({ id })`（append-only 事件流）。

## job

「那条后台长活跑完了吗 / 停了没」→ `api.jobs.list({})` · `api.jobs.tail({ id })` · `api.jobs.kill({ id })`（只管 background；前台命令不登记）

## locate-first

问题里的名词不认识 / 「X 在哪」→ 先看本文件的 `where#*`（信息地图）**定类**，再用 `rg <词> .diy/knowledge` 确认它指什么；不许先 rg 猜词乱翻。

## rule

只写「去哪查」，不写值；一行一条通道（通道才变，故不腐坏）。判据：再过一轮，这行还成立吗？

## runtime

运行时值（端口 / 数据根 / 环境）：本信封 `system.*` · `runtime.*` · `runtimeDiff.*`；值不进库，别去 rg。

## task

「谁在做什么 / 任务树 / 某任务目标」→ `api.chat.list({})`（编号 / 标题 / 状态 / running；任务 id = 房间 id）· 改体走 `api.works.update`；body 只留结论，过程走 `where#history`。

## traffic

真发出去的请求（含消息体）：`runtime.reqlog.file`（按天 jsonl）；UI 流量页 / 「该步实际请求」。

## pkg-main

`diy/` **主 monorepo**（TypeScript 主线）：`pkgs.ts/`（能力包）+ `apps/`（应用）+ `docs/` + `scripts/`；`pkgs/` 是已归档的 Python 包（不演进）。全仓契约见 `AGENTS.md`。

## pkg-app

`apps/diy/` —— diy 应用本体（包名 `@diy-agent/app-diy`）：`server/`（RPC 面与聚合）· `src/`（前端，`workbench/` 等）· `tests/` · `sha.sh`。起 lab：`./sha.sh lab --app diy`；入口与数据根见 `entry/entry.md`。`apps/agent-demo/` 是演示 app。

## pkg-common

`pkgs.ts/common/*`（业务无关底座，包群见 `docs/standards/package-units.md`）：`rpc`（RPC 协议内核）· `sqlite` · `os`（平台策略层）· `time` · `log` · `dev-paths`（dev 运行目录真源）· `watch`（公共巡检引擎）· `activity-feed`

## pkg-core

`pkgs.ts/core/*`（业务层）：`facts`（yaml 事实库内核，已退役、仅维护参考）· `kb`（知识库：`scanKb` / `writeIndex` / query）· `template`（提示词模版引擎）· `migration`（数据迁移）

## pkg-agent

`pkgs.ts/agent/*`：`agent` · `agent-runtime` · `agent-client` · `agent-protocol` · `protocol` · `context` · `compaction` · `tools` · `chat-tools` · `work` · `jobs` · `orchestrator` · `entity-runtime` · `agents-chain` · `attachment` · `code-runtime` · `skills`

model 子层（2027-01-01 u2 起物理并入 `pkgs.ts/agent/`，对外是公共 API 子层，见 `docs/standards/package-units.md`）：`catalog`（模型目录，不含 key，`@diy-agent/model-catalog`）· `provider`（`@diy-agent/llm-provider`）· `runtime`（`@diy-agent/model-runtime`）· `models-dev-snapshot`

## pkg-ui

`pkgs.ts/ui/*`：`shadcn`（`@diy-agent/ui-shadcn`，组件唯一真源）· `agent-ui` · `agent-ui-shadcn` · `entity-chat` · `chat-core` · `chat-transport-rpc` · `a2ui` · `cost-monitor` · `workbench-shell`；UI 规范见 `docs/standards/design.md` 与 `docs/standards/ui-tokens.md`。

## pkg-test

`pkgs.ts/test/llm`（`@diy-agent/test-llm`）：测试用 llm fixture；根 `tests/` 放少量跨包 / 守卫测试。

## pkg-kb

知识库：项目 `.diy/knowledge/**/*.md`（读：`vars.docs` 挂载树 + `fd` / `rg` / `read`）· 设备 `~/.diy/knowledge`（要挂载才进上下文）。yaml 事实库已退役，`facts/` 只作历史档案。

## pkg-docs

`docs/standards/`（代码规范真源：`README.md` + `design.md` UI 设计标准）· `docs/plans/`（方案稿，带 `> 状态：`）· `docs/observability/` · `docs/*.md`（toolchain / testing / ui-architecture / task-write-contract …）

## pkg-scripts

`scripts/`：`check-*`（`./sha.sh check` 的护栏，清单见 `docs/standards/README.md`）· `gen-*` 生成器 · `check-docs.mjs` / `doc-stats.mjs`。命令入口 = `./sha.sh -h`。

## pkg-archived

`pkgs/` **Python 包已归档**（旧 diy1 的 diy-app / diy-cli / diy-clirpc / diy-core / diy-test / diy-ui）：代码保留、能力放弃、不装不测不改；`sha-py.sh` 旧入口废弃。旧 diy1 应用（`apps/diy-app`、`diy` 客户端、`./diy.sh`）代码已删（2026-12）；旧数据根 `~/.diy` 目录可能仍在（历史数据，不再使用）。

## pkg-ecosystem

同工作区的其他仓库按需在外部管理，不在本仓文档里列举。
