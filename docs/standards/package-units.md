# 包群边界规范（unit-boundary）

> 状态：定稿
> 主题：把 monorepo 隔离成**包群（独立单元）**——每群内部包 private、每群只露一个公共入口，
> 跨群 import 只能指对方公共入口；后续要能拆成独立 git 仓。
> 方向来源：Work #337（用户 2027-01-01 定多包组独立）。总纲见 [`README.md`](./README.md)。

## unit-boundary：包群边界（跨群 import 只能指对方公共入口）

**判据**：机器判四条（任一命中即违反）；存量按 `scripts/unit-boundary-baseline.txt` 棘轮**只许减**，新代码没有存量可推。

| 规则 | 判什么 | 为什么违反 |
| --- | --- | --- |
| **R1 cross-unit-internal** | 跨群引用对方**内部包**的根入口（如 botsdk 包直接 `import '@diy-agent/time'`） | 跨群只许走对方公共入口；直引内部包 = 拆仓后必须跟着发布 / 依赖关系锁死在内部实现 |
| **R2 cross-unit-deep** | 跨群深引（`@diy-agent/<包>/<子路径>`，如 `@diy-agent/llm-provider/cost`） | 深路径是包内部实现（`.exports` 之外的内部布局），拆仓 / 换实现即断 |
| **R3 relative-cross-package** | 相对路径越过本包目录、指到另一个 workspace 包（同群也不许） | 绕过包名 / `exports` 约束；拆仓即断、打包也解析不到 |
| **R4 entry-subpath** | 公共入口自身被深引（`@diy-agent/<入口>/sub`） | 公共入口只露根入口；子路径等于多开了一个不受控的出口 |

另有两条**配置判据**（不按文件记基线，命中即红）：划分表里的每个 workspace 包恰好归一个群（漏登记 = 未归群）；目录列与真实位置一致（防表漂移）。

**口径**：

- **同群内部**自由：包根 / 子路径都行 —— 一个群将来是一个独立 git 仓单元（群内包仍是独立 workspace 包）。
- **外部包 / node 内置 / 自身包名**：不判。
- **type-only import 也算跨群引用**（`import type` / `export type`）：拆仓后类型解析同样要装对方包。
- **`pending`（待定）群**：无公共入口；与其它群的互引按跨群违规记存量（归属定下来后随之修）。
- **公共入口 ≠ npm 发布可见性**：这里说的「公共入口」是跨群唯一可见的入口包（每群一个）；npm 发布白名单仍由 `pkg-visibility` 管。

### 群与公共入口

每群只露一个公共入口；`—` = 不设公共入口。**现状**：5 个群的入口包都还没建（u3 / u4 / u6 建），所以当前所有跨群 import 都是存量（进基线）。

| 群 | 公共入口 | 说明 |
| --- | --- | --- |
| common | `@diy-agent/common` | 业务无关底座（rpc / sqlite / os / time / log / watch 等）；入口待建（u6） |
| botsdk | `@diy-agent/botsdk` | agent 内核 + 存储 + model 子层 + agent UI；入口待建（u3） |
| workbench | `@diy-agent/workbench` | UI 底板（设计系统 / workbench-shell / 插件·配置·view 机制）；入口待建（u4） |
| core | `@diy-agent/core` | 业务层（entity-runtime / work / migration / kb / facts / template / diy-runtime 等）；入口待建（u6） |
| app | — | 顶层发布形（electron 壳 / diy 命令 / apps/diy）；没有跨群消费者，不设公共入口 |
| pending | — | 待定（未归群）；无公共入口，跨群互引按存量 |

### 包群划分表

划分以当前 `pkgs.ts/` + `apps/` 实测为准（61 个 workspace 包，2027-01-01 盘点）；查不清的进 `pending` 并写明理由。新包必须加一行（本表是护栏的映射真源，**脚本解析本表**，不维护第二张表）。

| 包 | 目录 | 群 | 依据 |
| --- | --- | --- | --- |
| `@diy-agent/rpc` | `pkgs.ts/common/rpc` | common | 业务无关底座（用户口径点名 rpc） |
| `@diy-agent/sqlite` | `pkgs.ts/common/sqlite` | common | 业务无关底座（用户口径点名 sqlite） |
| `@diy-agent/os` | `pkgs.ts/common/os` | common | 业务无关底座（用户口径点名 os） |
| `@diy-agent/time` | `pkgs.ts/common/time` | common | 业务无关底座（用户口径点名 time） |
| `@diy-agent/log` | `pkgs.ts/common/log` | common | 业务无关底座（用户口径点名 log） |
| `@diy-agent/watch` | `pkgs.ts/common/watch` | common | 公共巡检引擎，源码头注明「common 包群，业务无关」 |
| `@diy-agent/activity-feed` | `pkgs.ts/common/activity-feed` | common | 实例级活动流推送器，零 @diy-agent 依赖 |
| `@diy-agent/dev-paths` | `pkgs.ts/common/dev-paths` | common | 零依赖路径常量（dev 运行目录真源），业务无关 |
| `@diy-agent/agent` | `pkgs.ts/agent/agent` | botsdk | agent 内核（用户口径点名） |
| `@diy-agent/agent-runtime` | `pkgs.ts/agent/agent-runtime` | botsdk | agent 内核运行层（点名） |
| `@diy-agent/agent-client` | `pkgs.ts/agent/agent-client` | botsdk | agent 客户端接口（点名） |
| `@diy-agent/agent-protocol` | `pkgs.ts/agent/agent-protocol` | botsdk | agent wire 类型（agent 会话契约） |
| `@diy-agent/agent-store` | `pkgs.ts/agent/agent-store` | botsdk | agent 存储（点名「存储」） |
| `@diy-agent/agent-tools-contracts` | `pkgs.ts/agent/agent-tools-contracts` | botsdk | agent 工具契约（agent 内核侧） |
| `@diy-agent/agent-watch` | `pkgs.ts/agent/agent-watch` | botsdk | agent 面巡检规则（2027-01-01 口径：agent 面规则入 botsdk） |
| `@diy-agent/agents-chain` | `pkgs.ts/agent/agents-chain` | botsdk | agent 链（点名） |
| `@diy-agent/agui-compat` | `pkgs.ts/agent/agui-compat` | botsdk | AG-UI 兼容层（点名） |
| `@diy-agent/attachment` | `pkgs.ts/agent/attachment` | botsdk | 附件（agent 会话资源，无 @diy-agent 依赖） |
| `@diy-agent/attention` | `pkgs.ts/agent/attention` | botsdk | agent 面提醒 / 注意力（依赖 agent-tools-contracts） |
| `@diy-agent/chat-tools` | `pkgs.ts/agent/chat-tools` | botsdk | 聊天工具面（agent 工具） |
| `@diy-agent/code-runtime` | `pkgs.ts/agent/code-runtime` | botsdk | 代码执行运行时（点名） |
| `@diy-agent/compaction` | `pkgs.ts/agent/compaction` | botsdk | 上下文压缩（点名） |
| `@diy-agent/context` | `pkgs.ts/agent/context` | botsdk | 上下文机制（点名） |
| `@diy-agent/jobs` | `pkgs.ts/agent/jobs` | botsdk | 后台作业（点名） |
| `@diy-agent/protocol` | `pkgs.ts/agent/protocol` | botsdk | diy 协议 wire 类型（agent / work 共用会话契约） |
| `@diy-agent/skills` | `pkgs.ts/agent/skills` | botsdk | 技能（点名） |
| `@diy-agent/subagent` | `pkgs.ts/agent/subagent` | botsdk | 子 agent（点名） |
| `@diy-agent/subagent-contracts` | `pkgs.ts/agent/subagent-contracts` | botsdk | 子 agent 契约（subagent 配套） |
| `@diy-agent/tools` | `pkgs.ts/agent/tools` | botsdk | 工具面（点名） |
| `@diy-agent/model-catalog` | `pkgs.ts/agent/catalog` | botsdk | model 子层（点名） |
| `@diy-agent/models-dev-snapshot` | `pkgs.ts/agent/models-dev-snapshot` | botsdk | model 子层快照（model 数据） |
| `@diy-agent/llm-provider` | `pkgs.ts/agent/provider` | botsdk | model 子层 provider（点名 model） |
| `@diy-agent/model-runtime` | `pkgs.ts/agent/runtime` | botsdk | model 子层 runtime（点名 model） |
| `@diy-agent/agent-ui` | `pkgs.ts/ui/agent-ui` | botsdk | agent UI（点名） |
| `@diy-agent/agent-ui-shadcn` | `pkgs.ts/ui/agent-ui-shadcn` | botsdk | agent UI（点名） |
| `@diy-agent/a2ui` | `pkgs.ts/ui/a2ui` | botsdk | agent UI / 聊天 A2UI 渲染（点名） |
| `@diy-agent/chat-core` | `pkgs.ts/ui/chat-core` | botsdk | agent UI 会话契约（点名） |
| `@diy-agent/chat-transport-rpc` | `pkgs.ts/ui/chat-transport-rpc` | botsdk | agent UI 会话传输（点名） |
| `@diy-agent/ui-shadcn` | `pkgs.ts/ui/shadcn` | workbench | UI 底板设计系统（用户口径点名 ui-shadcn） |
| `@diy-agent/workbench-shell` | `pkgs.ts/ui/workbench-shell` | workbench | UI 底板壳骨架（用户口径点名） |
| `@diy-agent/entity-runtime` | `pkgs.ts/agent/entity-runtime` | core | 业务层（用户口径点名） |
| `@diy-agent/work` | `pkgs.ts/agent/work` | core | 业务层（用户口径点名） |
| `@diy-agent/work-contracts` | `pkgs.ts/agent/work-contracts` | core | work 域契约（work 配套） |
| `@diy-agent/work-tools` | `pkgs.ts/agent/work-tools` | core | work 域工具（work 配套） |
| `@diy-agent/migration` | `pkgs.ts/core/migration` | core | 业务层（用户口径点名） |
| `@diy-agent/kb` | `pkgs.ts/core/kb` | core | 业务层（用户口径点名） |
| `@diy-agent/facts` | `pkgs.ts/core/facts` | core | 业务层（用户口径点名） |
| `@diy-agent/template` | `pkgs.ts/core/template` | core | 业务层（用户口径点名） |
| `@diy-agent/diy-runtime` | `pkgs.ts/app/diy-runtime` | core | diy 运行底座（用户口径点名） |
| `@diy-agent/diy-storage` | `pkgs.ts/app/diy-storage` | core | diy 存储与查询（diy 业务层服务端库） |
| `@diy-agent/diy-maintenance` | `pkgs.ts/app/diy-maintenance` | core | diy 维护与迁移（diy 业务层服务端库） |
| `@diy-agent/diy-observability` | `pkgs.ts/app/diy-observability` | core | diy 观测与诊断（diy 业务层服务端库） |
| `@diy-agent/app-shell` | `pkgs.ts/app/app-shell` | app | Electron 薄壳主进程装配（发布形） |
| `@diy-agent/diy` | `pkgs.ts/app/diy` | app | 统一 CLI + Electron 壳发布形态（用户口径：发布形） |
| `@diy-agent/diy-cli` | `pkgs.ts/app/diy-cli` | app | diy 命令树（统一 CLI 入口装配） |
| `@diy-agent/app-diy` | `apps/diy` | app | diy web / Electron 应用本体（用户口径点名 apps/diy） |
| `@diy-agent/flow-loop` | `pkgs.ts/agent/flow-loop` | pending | 待定：flow 模块 2026-12-30 已暂停使用，归属等重启时定 |
| `@diy-agent/cost-monitor` | `pkgs.ts/ui/cost-monitor` | pending | 待定：diy 花费视图，属 workbench（view）还是 apps/diy 内嵌待 u4 定 |
| `@diy-agent/entity-chat` | `pkgs.ts/ui/entity-chat` | pending | 待定：实体对话组合 UI（依赖 botsdk UI 与 workbench），归属待 u4 定 |
| `@diy-agent/test-llm` | `pkgs.ts/test/llm` | pending | 待定：测试夹具包（dev / test 用，不是生产单元成员） |
| `@diy-agent/agent-demo` | `apps/agent-demo` | pending | 待定：最小 demo 应用（非 diy 发布形，u4 定 app 边界时归属） |

### 白名单 / 例外

- **同群内部**：包根 / 子路径自由（群内是一个 git 仓单元）。
- **公共入口根**：跨群唯一放行的写法 = `import '@diy-agent/<对方群入口>'`（只许根，不许子路径）。
- **逃生口**：`// unit-boundary-ok: <非空理由>`（本行或上一行）—— 只用于过渡期 / 工具性例外，理由须写明为什么现在不能走公共入口；理由空着不算数。
- **不参与扫描**：`tests/`、`*.test.*`、`*.spec.*`、`*.config.*`、`dist / build / node_modules`（口径同 `pkg-imports`）。

### 目录分家（u2，2027-01-01）

- **model 并入 agent**：`pkgs.ts/model/{catalog,provider,runtime,models-dev-snapshot}` → `pkgs.ts/agent/*`（包名不变），消掉 `pkgs.ts/agent ↔ pkgs.ts/model` 目录级互引环；model 仍是 botsdk 群的公共 API 子层（u3 入口里作为子层对外）。
- **core 分家**：底座 `rpc / sqlite / os / time / log / dev-paths` → `pkgs.ts/common/*`；`pkgs.ts/core/` 只剩业务包（`migration / kb / facts / template`）。
- 搬目录块的依赖：`tsconfig.json` 的 `extends` 深度不变（仍是 `pkgs.ts/<组>/<包>` 两层）；`tsconfig.build.json` 的 `references` 与 `build/tsconfig.build-all.json` 由 `./sha.sh build`（build-pkgs 起头自动重生成，见 `scripts/gen-tsconfig-build-all.mjs`）生成。

### 存量棘轮（u1 基线说明）

- 基线文件 `scripts/unit-boundary-baseline.txt`：`path count` 按文件钉数（2027-01-01 u1 盘点：270 个文件 / 614 处；u2 搬目录后重扫 268 个文件 / 612 处 —— 路径随移，另 2 处是 main 上后续删文件消的）。
- **只许减，不许往上调**：新文件跨群直引直接红；老文件新增一处（超出钉数）红；改好一处就 `--by-file` 把数字调小。
- 清零路线（后续 WorkItem）：（u2 消环与分家已做）→ u3 建 botsdk 入口 → u4 workbench / app 边界 → u6 core / common 公共入口与公共机制落位；入口建好后把对应 import 改成入口，基线随之下降。
- 待定群（`pending`）的互引也记在存量里；归属定下来（u4 / u6）后按所在群的入口修。

**为什么**：长在同一个 monorepo 里不等于能独立成仓。现在跨群 import 几乎都是直指内部包根 / 子路径（盘点 270 个文件 / 614 处，`botsdk → workbench`、`core → botsdk`、`app → core` 等），一拆仓就是成百上千处断链；更糟的是「哪条依赖是跨群的」没有机器数据，每拆一次都要重新盘一遍。包群 + 公共入口 + 存量棘轮把「现在长什么样」和「以后什么样」同时钉住：新增溢出立刻红，存量只能减。

**正例**：

```ts
// 同群内部：自由
import { createAgent } from '@diy-agent/agent-runtime';
import { costOf } from '@diy-agent/llm-provider/cost';

// 跨群：只走对方群的公共入口（根）
import { createRpcServer } from '@diy-agent/common';      // common 入口（u6 建）
import { createAgent } from '@diy-agent/botsdk';          // botsdk 入口（u3 建）
import { Workbench } from '@diy-agent/workbench';         // workbench 入口（u4 建）
import { openStore } from '@diy-agent/core';              // core 入口（u6 建）

// 外部包 / node 内置：不判
import { readFileSync } from 'node:fs';
```

**反例**：

```ts
// ✗ R1 跨群直引内部包根
import { localISOString } from '@diy-agent/time';          // core/botsdk 包 → common 内部包
// ✗ R2 跨群深引内部路径
import { costOf } from '@diy-agent/llm-provider/cost';     // 进 app 群里的 botsdk 内部子路径
// ✗ R3 相对路径跨包
import { x } from '../../../agent-client/src/a';
// ✗ R4 公共入口子路径
import { x } from '@diy-agent/botsdk/internal';            // 入口只许根
```

**怎么查**：`./sha.sh standards unit-boundary`（`--list` 列全部命中、`--self-test` 判据正反例自检、`--by-file` 改完后刷新基线；已挂 `./sha.sh check all` 护栏区）。实现见 `scripts/check-unit-boundary.mjs`；映射真源 = 本文件的群表 + 包群划分表（脚本直接解析，新包漏登记即红）；基线在 `scripts/unit-boundary-baseline.txt`（按文件钉数、只许减，**不许往上调**）。review 自查动作：新增跨群 import 时确认写的是对方群的公共入口根（不是内部包 / 子路径）；新增 workspace 包时它已在划分表里有一行；改包目录时顺手改表里的目录列。
