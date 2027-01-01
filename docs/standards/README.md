# 开发规范总纲（docs/standards）

> 状态：定稿 · 本目录是**代码层面**开发规范的真源。
> 想知道「diy 有哪些规范、违反了怎么查、新规范怎么加」—— 只读这一篇就够。

## 这份东西解决什么问题

规范原来散在四类地方，谁也说不清「一共有多少条」：

| 原来在哪 | 覆盖 | 问题 |
|---|---|---|
| 根 `sha.sh` 的 15 条 guard 注释 | 全部机器判据 | 要看 500 行 bash 才知道有哪些规范 |
| 各 `scripts/check-*.mjs` 头注 | 单条判据的实现细节 | 一条一个文件，没有横向视图 |
| 仓根 `DESIGN.md`（2026-12-20 已迁入本目录 [`design.md`](./design.md)） | UI 长什么样 | 只管「长什么样」，不管「怎么判」 |
| `.diy/knowledge/`、`~/SPECS.md` | 跨领域事实与流程 | 索引在家目录 / 讲的是流程，不是代码规范 |

这里把「有哪些规范」变成一张可被机器核对的表（`scripts/check-standards.mjs` 会查这张表和正文、脚本三者是否自洽）。

## 三条元规则

1. **新增规范必须带判据**。写不出「什么算违反」的，不是规范，是感想。
2. **能机器判的不许只靠 review**。如果一条规范只能靠人看，必须在正文里写清**自查动作**（跑哪条命令、看哪个文件），否则它会在三个月内变成一句没人执行的愿望。
3. **存量一律用棘轮基线，不做整文件豁免**。老代码欠的账记在基线里、只许减；新代码没有「存量」可推。整文件豁免等于给那个文件永久免检。

## 判定强度（表里「判定」列只有这三个值）

| 值 | 含义 | 违反时 |
|---|---|---|
| `机器强判` | 有脚本，跑一次就知道 | `./sha.sh check all` 直接红 |
| `棘轮存量` | 有脚本，但存量按文件计数豁免、只许减 | 新代码违反即红；存量数字调小是修好的证据 |
| `靠 review` | 判据无法完全机器化（审美、语义） | 正文里必须写「自查动作」，review 时按它过 |

## 全部规范（正文 = `docs/standards/<文件>.md#<锚点>`）

| 规范 | 一句话为什么 | 正文 | 判定 | 检查 |
|---|---|---|---|---|
| `sync-io` | 主进程/服务端是单线程事件循环，一次 `*Sync` 把渲染、RPC、流式输出一起按停 | `runtime-boundaries.md#sync-io` | 棘轮存量 | `scripts/check-sync-io.sh` |
| `await-required` | 异步返回 Promise 被当同步值用（漏 await / `as` 抹掉 Promise / 浮空 Promise）→ tsc 看不见、静默吞错 | `runtime-boundaries.md#await-required` | 机器强判 | `scripts/check-async-await.mjs` |
| `os-boundary` | 平台事实散在多处 = 每个平台各分叉一次；只许住在 `@diy-agent/os` 策略层，业务按能力位/策略 API 降级 | `runtime-boundaries.md#os-boundary` | 机器强判 | `scripts/check-os-boundary.mjs` |
| `renderer-boundary` | renderer 的 import 图里出现 node/electron = 生产白屏（真事故） | `runtime-boundaries.md#renderer-boundary` | 机器强判 | `scripts/check-renderer-boundary.mjs` |
| `no-repo-script` | 发布产物不含 `scripts/`，运行时提示与初始化不许依赖仓内脚本 | `runtime-boundaries.md#no-repo-script` | 靠 review | `scripts/check-standards.mjs` |
| `no-emit` | 编译产物落在源码旁会被无扩展名解析优先命中，静默跑旧代码 | `runtime-boundaries.md#no-emit` | 机器强判 | `scripts/check-no-emit.sh` |
| `no-vi-mock` | `--no-isolate` 下 `vi.mock` 改全局模块表会静默失效 | `runtime-boundaries.md#no-vi-mock` | 机器强判 | `scripts/check-no-vi-mock.sh` |
| `local-guard` | 本机服务无鉴权却带着 bash/文件工具面；新端点不过 host/origin 闸、不判路径范围 = 给跨站攻击开新门 | `runtime-boundaries.md#local-guard` | 靠 review | `scripts/check-standards.mjs` |
| `error-code` | 新增异常必须带 code，否则「哪类 unknown 最该被识别」没有数据 | `errors.md#error-code` | 棘轮存量 | `scripts/check-error-code.sh` |
| `error-surface` | 错误的出口是结构化字段，永不靠解析正文 | `errors.md#error-surface` | 靠 review | `scripts/check-standards.mjs` |
| `ui-tokens` | 任意色值/尺寸绕过语义变量，暗色下只剩你记得的那处是对的 | `ui-tokens.md#ui-tokens` | 棘轮存量 | `scripts/check-ui-tokens.mjs` |
| `ui-components` | 手写控件 = 一份要单独维护的焦点管理与 aria | `ui-tokens.md#ui-components` | 靠 review | `scripts/check-standards.mjs` |
| `ui-enter-ime` | 输入框 Enter 提交不判 IME 组合态 = 中文选词的回车把半截话提交了（用户实测 PR #1049） | `ui-tokens.md#ui-enter-ime` | 靠 review | `scripts/check-standards.mjs` |
| `build-config-generated` | tsconfig 的 composite/references 是生成物，手改 = 构建图与真实依赖脱节 | `build-and-deps.md#build-config-generated` | 机器强判 | `scripts/gen-tsconfig-build-all.mjs --check` |
| `dist-fresh` | 30+ 个包运行时读 dist，dist 落后 = 本地跑几周前的产物（真事故） | `build-and-deps.md#dist-fresh` | 机器强判 | `scripts/check-dist-fresh.mjs` |
| `build-warnings` | build 告警不让 vite 退出非零 ⇒ 每次 build 刷千行日志（烧 token）、新告警悄悄长出来没人发现 | `build-and-deps.md#build-warnings` | 机器强判 | `scripts/check-build-warnings.mjs` |
| `pkg-visibility` | 对外只有 rpc/ui；内部包一旦被对外包依赖就等于被迫发布 | `build-and-deps.md#pkg-visibility` | 机器强判 | `scripts/check-pkg-visibility.mjs` |
| `pkg-imports` | 少声明一个依赖，装完 npm 后类型 / 在干净环境里直接炸（tsc 因 hoist 看不出来） | `build-and-deps.md#pkg-imports` | 机器强判 | `scripts/check-pkg-imports.mjs` |
| `barrel-closure` | barrel 值闭包拖进域包（如 `node:sqlite`），通用入口就没法独立使用 | `build-and-deps.md#barrel-closure` | 机器强判 | `scripts/check-barrel-closure.mjs` |
| `no-foreign-link` | node_modules 里的软链只能指向本仓自己；指到别的 worktree ⇒ 那边一删就悬空、tsc/vitest 静默读到另一份代码 | `build-and-deps.md#no-foreign-link` | 机器强判 | `scripts/check-sync.mjs --links-only` |
| `atomic-write` | 整文件覆盖写被打断 = 半份配置，下次启动读不出来 | `build-and-deps.md#atomic-write` | 机器强判 | `scripts/check-atomic-write.sh` |
| `migration-checksums` | 指纹表过期后，「迁移文件被事后改过」就查不出来 | `build-and-deps.md#migration-checksums` | 机器强判 | `scripts/check-migration-checksums.mjs` |
| `migration-order` | 迁移在中间插入/删旧文件 = 库的执行顺序与记账再也对不上（只能追加） | `build-and-deps.md#migration-order` | 机器强判 | `scripts/check-migration-order.mjs` |
| `migration-gate` | 源码态全绿、产物态 spawn 不了 migrate-worker（真事故） | `build-and-deps.md#migration-gate` | 机器强判 | `scripts/check-migration-gate.mjs` |
| `migration-rehearsal` | 合成单测长不出真实库形状：135 改写到同址产物的两种旧写法在 prod 撞 UNIQUE(chat_id,url)（真事故） | `build-and-deps.md#migration-rehearsal` | 机器强判 | `scripts/check-migration-rehearsal.mjs` |
| `startup-nonblocking` | 启动/迁移要人点按钮、报错就退出、靠残存记录判活 → 用户被挡在红字页（c-vn7 0.4.0 真事故） | `build-and-deps.md#startup-nonblocking` | 靠 review | `scripts/check-standards.mjs` |
| `exec-bit` | Windows 提交静默丢可执行位，新 worktree 上 `./sha.sh` 直接 Permission denied | `build-and-deps.md#exec-bit` | 机器强判 | `scripts/check-exec-bit.sh` |
| `git-state` | 坏 hooksPath 让钩子静默全失效；本地 main 漂移别人看不见 | `build-and-deps.md#git-state` | 机器强判 | `scripts/check-git-state.sh` |
| `doc-status` | 草稿自称「唯一口径」把三个错数字当事实（真事故） | `docs.md#doc-status` | 棘轮存量 | `scripts/check-docs.mjs` |
| `doc-numbers` | 手抄库表数字必然过期，且没人知道它是哪一刻的 | `docs.md#doc-numbers` | 棘轮存量 | `scripts/check-docs.mjs` |
| `spec-index` | 同一条规范在两处写法不同，review 时判不出「是不是已经有了」 | `docs.md#spec-index` | 棘轮存量 | `scripts/check-specs.mts` |
| `kb-fresh` | 知识库（`.diy/knowledge`）的 INDEX / 出处 / 命令词会随代码大改漂掉（旧 `diy` CLI 这轮清了一整批） | `docs.md#kb-fresh` | 机器强判 | `scripts/check-kb.mjs` |
| `time-caliber` | 同一张表里 UTC 与本地混着就差 8 小时；单调数当墙钟还会把 span 写成 1970 并被按天清理删掉 | `time.md#time-caliber` | 机器强判 | `scripts/check-time-caliber.mjs` |
| `default-params` | 数据根 / 身份 / 写副作用 / 超时上限的参数一旦有默认，漏传就静默落到生产数据根或默认放权（真事故） | `default-params.md#default-params` | 棘轮存量 | `scripts/check-default-params.mjs` |
| `unit-boundary` | 包群隔离（common / botsdk / workbench / core / app）：跨群 import 只许指对方公共入口；直引内部包或深引 = 拆仓即断 | `package-units.md#unit-boundary` | 棘轮存量 | `scripts/check-unit-boundary.mjs` |
| `interaction-kinds` | 控制入口分散在 UI 与对话两处，状态就必然有两个真源；「bot 能做到」≠「对话指令」 | `interaction.md#判据` | 靠 review | `scripts/check-standards.mjs` |
| `plugin-namespace` | 命名空间就是模块身份（`<origin>.<id>`，origin ∈ npm/git/local）：不规范化就辨认不出来源、带版本就升级即全量失效、重名就说不清是谁的 | `plugin-naming.md#plugin-namespace` | 靠 review | `scripts/check-standards.mjs` |
| `context-section` | section 自己攒 diff / 搬模块级单例 / 把业务 schema 塞回 core，都会让「一份值两个真源」或空壳再装业务 | `context-tree.md#context-section` | 靠 review | `scripts/check-standards.mjs` |
| `context-unit` | 单元 = 增量粒度：map 型不写 split 就「改一行发整节」，`{x,y}` 拆开就「半截值」，每步变的节不标 changelog:false 就淹掉真变化 | `context-tree.md#context-unit` | 靠 review | `scripts/check-standards.mjs` |

## 怎么跑

```bash
./sha.sh check all          # 全量：tsc + lint + 上表所有「机器强判 / 棘轮存量」（CI / 提交前）
./sha.sh check std          # 只跑规范类：上表的判据 + 索引自洽（不跑 tsc / lint）
./sha.sh check fast         # 快速：与 check all 同一护栏集合（历史名保留；不再少跑慢护栏）
./sha.sh standards          # 按规范名分组出报告（与 check std 同源，但输出按规范名分）
./sha.sh standards sync-io  # 只跑一条
./sha.sh standards --list   # 只列规范表，不跑
./sha.sh standards --self-test   # 索引护栏自己的判据自检
```

单独查某条用 `./sha.sh standards <key>`；要看清单 / 自检 / 刷基线，把脚本的 flag 透传过去：`./sha.sh standards ui-tokens --list`（每条支持哪些 flag 见其头注）。

## 新增一条规范

1. 先判断它属哪个主题（现有 10 个文件，不够就新开一个并在上表加分隔）。
2. 正文按固定五段写：**判据**（什么算违反）/ **为什么**（挂事故号或原理）/ **正例** / **反例** / **怎么查**（命令或 review 动作）。
3. 能机器判的，写脚本（拿现有的当模板：`--list`、`--self-test`、存量用基线文件）；面向人的入口走 `./sha.sh standards <新key>`（正文不教人直接跑脚本）。
4. 在上表加一行，`检查` 列指向真存在的脚本（索引页自洽由 `check-standards.mjs` 兜底）。
5. 跑 `./sha.sh check all`；`./sha.sh standards <新key>` 能单独查。

## 与其它文档的分工（别写成第三份口径）

| 文档 | 管什么 | 与这里的关系 |
|---|---|---|
| [`design.md`](./design.md) | UI **该长什么样**（色彩角色、字号、圆角、控件高度、Do&Don't） | 本目录 `ui-tokens.md` 只写**判据与自查**，具体取值以 `design.md` 为准 |
| `docs/ui-inputs.md` | 输入框的键盘提交经验与全仓盘点（Enter / Esc / IME 组合态、公共 hook 用法） | 判据在 `ui-tokens.md#ui-enter-ime`，这里只留操作手册与盘点表 |
| `.diy/knowledge/`、`AGENTS.md` 链 | 流程与跨领域事实（开工前取哪份、会话怎么开、提交怎么签） | 本目录不重复流程，只留代码规范 |
| `~/SPECS.md` | 跨领域规范的**索引视图**（人 review 用，住家目录） | 那份是「有哪些规范散在链上」；本目录是「仓内、可被机器查的规范性」。两者不互相复制 |
| `docs/plans/` | 一次任务的方案与结论（开篇 `> 状态：草稿|候选|定稿`，会过期） | 2026-12-16 迁出过 → `~/.diy/docs-archive/plans/`，之后新方案又写回本目录（2026-12-20 时点 9 篇）；`check-docs` 判据照常生效；规范定稿才进本目录 |
