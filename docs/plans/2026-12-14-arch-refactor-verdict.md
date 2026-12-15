# 重构方案评估：Bot 组件化 × diy2 收敛（对 2026-12-14 那份总报告的核对）

> 状态：**草稿**（能推翻；只活在本分支，未进 main）。
> 出处：本任务会话（账本 #1 评估、#2 顺序）。核对基准 `main@ec99f770`，
> 报告自称的代码基准 `25046038`（本仓存在，落后 2 个提交）。
> 用途：把「哪些已做完 / 哪些是误判 / 哪些要先查证」钉下来，别照报告直接开拆。

## 0. 一句话

方向成立（diy2 唯一化、Bot 抽成独立组件、内存模式真无副作用），
但报告的 P0 建立在三处对现状的误判上 —— 它把**两件已经做完的事**列为新任务，
又把自己最大的风险项（Bot ID 与 Task ID 脱钩）写成一句「顺便解耦」。
**先做机械清理与契约归位，别先拆包。**

## 1. 报告说法 × 仓库事实

<!-- numbers-ok: 2026-12-14 本 worktree 实盘；bg = `git ls-files` / `find` / `wc -l` / `rg`，排除 node_modules 与 dist -->
| # | 报告说法 | 仓库事实 | 判定 |
|---|---|---|---|
| 1 | diy-app 约 870 路径条目，必须删除 | 809 个 git 跟踪文件 / 磁盘 24286 文件 390M（含 363M `node_modules`）；**不在根 workspaces**（不参与构建）；`sha.sh:286/507` 已跳过它的 bin 链接与 lint/format —— 2026-11-27 用户裁「只作参考保留、不再启动」 | 数量对得上；「删不删」早裁定过，缺的是收尾 |
| 2 | 阶段 1 要「新建 Memory Store」 | `createMemoryBotStore` 已是 `createBot` 的**缺省**存储（`bot/src/store-memory.ts`，##480）；`session/src/store-memory.ts` 同 | **已做完** |
| 3 | 阶段 1 要「两套 Store 过同一份契约测试」 | `defineBotStoreContract` / `defineSessionStoreContract` 已在 `@diy-agent/store-contract`（##506），`bot/tests/store-parity.test.ts` 在用 | **已做完** |
| 4 | `createBotChat` 缺省仍建文件 Bot Store，`chat.ts` 混职责 | 对：`bot/src/chat.ts:291` 缺省 `createFileBotStore`，文件 954 行混了存储/模型/技能/KB/目录 | **成立**，这是唯一的真缺口 |
| 5 | 阶段 2 从零建 Recovery Bot | 已有 `server/migrate-mode.ts`（只读探库 → 同端口切迁移态 app）、`tests/recovery.test.ts`（只读恢复清单 + 勾选才恢复）、`src/workbench/RecoveryNotice.tsx`、`db-holder.ts` / `resume.ts` / `restart-after.ts` | **误判**：缺的只是「连 sqlite 都不打开」的独立 bootstrap |
| 6 | Flow 删除清单（13 行表格） | 9 条路径全存在；**漏** `src/workbench/{flowStageText,flowStatus,flowSync}.ts` | 成立但不完整 |
| 7 | `pkgs.ts/flow_backup/` 是旧备份实现 | `c6fee768` 老工作流内核改名存档，仍在根 workspaces 与 `tsconfig.all.json` 里 | 成立 |
| 8 | 迁移序列已到 109 | 对；**且 109 就是 `bots-for-flow-runs`** —— Flow 结构还在被加，不是冻结态 | 成立，且是个信号 |
| 9 | `store-contract` 只是契约测试包，不能当 Store Port | 对（AGENTS.md 明写「没有生产代码、不许 runtime import」）；但生产接口 `BotStore` / `SessionStore` 现在住在 `@diy-agent/bot` / `@diy-agent/session` | 部分对：这是**类型归位**，不是新建包 |
| 10 | `entity-runtime` 过大要拆 | 54 文件 24631 行；`db.ts` 单文件 200 处 room 类关键词 | 成立 |
| 11 | （未提）`pkgs.ts/flow`、`pkgs.ts/room` | 只剩**未跟踪的** `dist` + `tsconfig.tsbuildinfo` + `node_modules`，源码早已移除；alias 只映 `flow_backup` | 不是代码债，是磁盘垃圾（本次已清） |

## 2. 需要纠正的地方

1. **重复造**：按报告排期，阶段 1 会花力气「新建 Memory Store + 写契约测试」，
   而这套东西已经在包里跑了一年多；真正的动作是把 `createBotChat` 的存储改成显式注入。
2. **Recovery 的定位（用户 2026-12-14 澄清）**：它**不是一个恢复产品入口**，而是「数据迁移阶段用 Bot 组件搭的临时内存 bot」——迁移时 app 还没真正启动，业务能力一个都不可用，只能靠一个内存 bot 撑着；它**唯一能依赖的外部存储是 model provider 配置**（身份 / 会话 / 事件全内存，工具由宿主注入）。
   所以这不是「一个入口还是两个入口」的问题，而是 **Bot 被组件化地用在了迁移阶段**：
   迁移页负责跑迁移，临时 bot 负责「迁移中还能问、还能查、还能决定」。两者同处迁移阶段，
   不是同一条失败路径的两个档 —— `migrate-mode` 管的是「库版本旧、要跑迁移」，临时 bot 管的是
   「跑迁移这段时间 agent 能力还在」。
   顺带：这是 Bot 组件化**最近、最便宜的验收场景**（比金融 / 视频近得多）——
   一个页面 + 一个内存 bot 就是最小样板，也正是 `examples/bot-memory` 该长的样子。
   但这句话今天**还办不到**（本次查证）：`modelProviders()` 住在
   `pkgs.ts/agent/entity-runtime/src/providers.ts`，读用户目录的 model home ——
   也就是说「只依赖模型配置」在现有代码里等于「必须依赖 `entity-runtime`」，
   而那正是要被拆、且迁移时最不该拉进来的包（它连带 sqlite store）。
   所以批 2 多了一项：**把 provider 配置的读取提成一个不依赖 DB 的小包**，
   临时 bot 才能真正只带「model 配置 + 内存 store」两样东西。
3. **把 low-risk 机械活排到最后**：删 diy-app 每拖一天，20+ 个脚本里的路径串就多一天机会长出新的假引用。

## 3. 被低估的那一块：Bot ID 脱钩是数据迁移，不是命名清理

报告在「阶段 4：Room 清理」的工作项里写了一条「同时将 Bot ID 与 Task / Project ID 解耦」。
现状是 `bots.id = tasks.id = entity_items.entity_id`，migration 100 就是这个关系的产物，
109 还在围着它加列。脱钩意味着：新 ID 生成规则 + 旧数据回填映射表 + 全量引用改指 + 生产库校验 +
一段时间的双读兼容。

**这件事必须单独立项**，有自己的 migration 号段和回滚方案；混在「改字符串」里做，
会出现「字符串改完了、账合不上」的局面（参考 2026-11-28 那次把三个不同表的数字当事实的事故）。

## 4. 顺序建议（和报告的 P0 不同）

报告的排序是「先组件化 → 再删旧设计 → 最后删 diy-app」。风险在于：**不先清 diy2，
拆出来的 bot 仍然要迁就 diy2 现在那套 protocol / entity-runtime 调用面**，
等于再做一个「离不开 DIY 的 bot」——正好是报告自己警告的事。

| 批 | 内容 | 为什么这个顺序 |
|---|---|---|
| 1 | 零设计决策的机械清理：构建残留、diy-app 引用清点（**本次已做，见 §5/§6**） | 只降复杂度，不引入新 API；做错了只会少删 |
| 2 | Bot 契约归位：`BotStore`/`SessionStore` 类型进 contract 子包；`createBotChat` 的 store 改显式导入（缺省内存，文件版退化为排障开关） | 小、闭合，做完「内存 bot 不碰盘」成为**编译期事实** —— 这是**迁移阶段临时 bot** 的直接前置。同时把硬约束写进契约：**model provider 配置是 Bot 唯一允许的外部输入**（迁移时连库都不存在），身份 / 会话 / 事件一律内存。**2026-12-14 已做，见 §6b** |
| 3 | Flow 删干净（运行时 / UI / 工具 / 测试 + 新增 migration 110+ 删表；历史 migration 一律不动），同时按「谁还在引用」拆 `entity-runtime`，而不是按报告那张理想包图拆 | 先看引用再拆包，才不会拆出 12 个仍然互相认识的包 |
| 4 | 各自单独立项：Bot ID 脱钩（数据迁移）、diy-app 最终删除（含守卫脚本收尾） | 两件都不可逆，都要备份 + 校验 + 人确认 |

## 5. diy-app 引用清点（本次实测）

口径：`rg -n "apps/diy-app"`，排除 `node_modules` / `dist` / `docs/` / diy-app 自身。

| 项 | 数 |
|---|---|
| 命中行（外部） | 254 |
| 其中纯注释 | 63 |
| **import `@diy-agent/app` 的外部代码** | **0**（只有 diy-app 自己的 `package.json` 与 `src/shared/app-version.ts`） |
| 提到它的文档 | 31 篇 |

结论：**删目录不会引起任何 import 断**，它是「路径字符串 + 注释」级的耦合。但有三类必须同批处理：

1. **会静默变空扫描的守卫**（退出码仍 0，守卫假绿）：
   `scripts/check-os-boundary.mjs`（`SCAN_DIR = apps/diy-app/src/main`）、
   `scripts/check-error-code.mjs`（`SCAN_DIR` + 一长串按文件记的基线数）、
   `scripts/check-runtime-closure.mjs`（扫 `apps/diy-app/runtime/node_modules`）。
   → 删之前先决定：跟着删，还是把规则迁到 diy2 的等价目录。
2. **人用入口**：`diy.sh` 整个是 diy-app 的 dev 客户端；`sha.sh` 的 `e2e` / `lab` / `preview` / `release` 子命令
   直接 `cd apps/diy-app`（已标注 diy1 冻结）。删目录时这几条要一起删或改成报错。
3. **配置排除项**：`knip.json`、`vitest.config.ts` 的 exclude、`scripts/changed-plan.mjs` 的 app-tests 分支
   —— 留着是无害的空规则，但会让人以为「还有个 app 在跑」。

另有一条隐蔽依赖：`scripts/lib/doc-status.mjs` 的头注释把文档索引的实现指向
`apps/diy-app/src/main/services/docs-index.ts`。**删 diy-app 前必须先确认文档索引已完整迁到 diy2**，
否则「状态三档」的护栏会失去索引来源。

## 6. 本次已执行的机械清理

删掉 `pkgs.ts/flow`（472K）、`pkgs.ts/room`（248K）：两个目录只剩 `dist` + `tsconfig.tsbuildinfo` + `node_modules`，
`git ls-files` 为 0（内容全被 ignore），alias 与 workspaces 都不指向它们，源码早在 `c6fee768` 之前移除。
删后 `pkgs.ts/` 为 `agent core flow_backup model remote test ui vitest.alias.ts`，`git status` 不变（仍只有 3 个未跟踪文档）。

**第二批（同一分支 `96c60ae7`）：删 `apps/diy-app/`（813 个跟踪文件）+ `diy.sh`。**
守卫按对象重新落点：`os-boundary` / `runtime-closure` 随对象退役；`error-code` → `apps/diy2/server`
（基线重算 37 处 / 7 文件）；`sync-io` → 只剩 `diy2/server`；`renderer-boundary` → 入口换成
`apps/diy2/src/main.tsx`；`atomic-write` → 只剩 facts（**diy2/server 三处存量未原子化**：
`config.ts:writePortFile` / `profile-watch.ts` / `spool.ts`，纳入前先处理）；`no-vi-mock` → 扫
`apps` + `pkgs.ts`。六个守卫实跑全绿；**tsc / vitest 没在本 worktree 跑**（没有 node_modules）。

遗留（都不红，但别当已完成）：`scripts/ui-tokens-baseline.txt` 里 41 行 diy-app 条目（现在只报
「→ 0」）、`scripts/ui-smoke/*` 三个只打 diy-app 的死脚本、`scripts/changed-plan.mjs` 里的历史路径正则
（永远不匹配）、`scripts/check-pkg-visibility.mjs` ④ 段（`existsSync` 守卫下恒跳过）。

## 6b. 批 2 已执行（2026-12-14，同一分支）

| 提交 | 内容 | 验证 |
|---|---|---|
| `57750385` | `createBotChat` 缺省不落盘：`botStore` 跟随 `persist`（缺省内存，`persist: true` 才换文件版） | bot 包 13 文件全绿；tsc 0 |
| `9e8e6a3a` | 模型接入拆成独立包 `@diy-agent/model-runtime`（`providers.ts` + `llm-timing.ts` 搬出 entity-runtime） | tsc 0；新包 2 / entity-runtime 115+1 / entity-chat 53 / diy2 68（唯一红是 main 上也红的 `rpc.test > units.list`） |

两条判断（供复核）：

1. **`BotStore` / `SessionStore` 没有搬进 `store-contract`**。那个包是**契约测试**（AGENTS.md：
   没有生产代码、不许 runtime import）；把接口搬进去会让它反过来 `import type` 实现包，
   形成「实现 ← 契约 ← 实现」的类型环。现状（接口在实现包、契约测试 `import type` 取它）
   已经回答了 §1-9 那一条 —— 缺的不是「建包」，是别让实现包变大。
2. **`model-runtime` 是源码包**（main/exports 都指 `src/*.ts`，像 `@diy-agent/protocol`），
   不做 `tsc -p` 构建：它的 `import type … from '@diy-agent/protocol'` 在 NodeNext 下会
   连带编译 protocol 的源码（protocol 的 import 不带 `.js` 后缀，只适合被 bundler 编译）。
   单测那边靠 `workspaceAliases`（`apps/diy2` 的 vitest 本次也接上了）。

## 7. 待查证（动手前必须有答案）

1. `bots.id = tasks.id` 的真实分布 —— 要读生产库副本，不能靠读代码。
2. Flow 专属表在库里是否有活动行 —— 决定 migration 110 是 `DROP TABLE` 还是先清空再留观察期。
3. `entity_items` 是否真的只是投影（报告称是），还是也有只此一份的数据。
4. 文档索引实现是否还有 diy-app 依赖（见 §5 末）。
5. ~~「Recovery 与迁移态合流」是否被用户接受~~ —— **已定（2026-12-14）**：不按「合流 / 分入口」判，
   按「Bot 组件在迁移阶段的一次使用」判。剩下待验的只有:**一个页面 + 一个内存 bot 能不能在不开库的进程里真的跑起来**。
