> 状态：候选 · 2026-12-27 · diy 架构口径（Bot 第一口径）
>
> 结论来源：用户多轮核定 + ChatGPT / 豆包 / 内部任务 agent #239 三方 review（3 轮）+ flow 辩论（3 轮）。
> 用户基本同意；细节（字段名 / 编号 / 迁移 / 核心状态枚举 / UI 呈现…）开发中再确认调整。
>
> 实施：§11 现状映射与改造路线（2026-12-27 用户拍板）。

# diy 架构 · Bot 第一口径（2026-12-27）

## 0. 一句话

**Bot（type: entity | worker）· Work（= 需求 / 共享白板）· Session / Turn；flow 是 Work 的可选外挂（FlowRun）。**

- Bot 是第一实体，有 type（不同类型 = 不同特性 / 能力）。
- Work 是人对人 + 多 agent 的协作事实（共享白板）。
- flow 不占核心：FlowRun 独立实体 + 系统级引擎；Work 只留少数核心状态。

## 1. 原则

- diy 是通用 agent app（类似 WorkBuddy）：用户可能完全不碰 git；不预设目录组织方式。
- git（worktree / PR / Change）、行情源等是扩展，不进核心模型。
- 核心概念保持少：Bot / Work / WorkItem / Session / Turn（+ 可选 FlowRun）。
- Bot 有类型就有不同能力；能力按 capabilities 给（可定制）。
- 没有「Space」独立层：目录、股票、行业…都是领域实体；Space 就是「目录」这种 entity，跟 stock 平等。

## 2. Bot（第一实体）

### 2.1 两种 type

| | `entity` 领域实体 bot | `worker` 打工 bot（= subbot） |
|---|---|---|
| 谁建 | 人：右键目录 → 对话；点股票 → 对话 | bot 自己按需创建 |
| 人对面 | 是（人管理） | 否（人不管，不进人的管理界面） |
| home | 有：`diy_home/bot/spaces/<id>`（目录）/ `diyq_home/quant/stocks/<id>`（股票） | 可选 |
| 寿命 | 长期 | 默认短命（一个 session / 一个子任务）；个别长期没完的 = worker |
| 其他 | entityKind + ref；命名 `<app>/<domain>/<entity>` | 先单级（worker 不再拉 worker） |

- 两者是同一个 Bot 实体：`origin`（entity | worker）+ `parentBotId` 派生 type 语义；长命 worker 不升格 entity。
- 每个 bot 都有：identity（身份）+ capabilities + model（行为 = 这三样，可定制）+ 记忆。
- 记忆归 entity（bot 是代言壳，可重建）。
- 命名：`<app>/<domain>/<entity>` —— 如 `diyq/quant/600519`；`diyq_home` 是 diyq 这个 app 自己的 home。
- entity 失效（目录删 / 退市）→ bot 不删只归档（home 只读）。

## 3. Work（= 需求 / 共享白板）

Work 是唯一对外真相；bot.home 是私有草稿，不进 Work。

### 字段（草案）

- 目标 / title
- **scope**：显式资源引用列表（默认从 owner 的 entity.ref seed，可扩；变更记事件）；**权限检查对象 = scope**（资源）；派 worker / 改 scope 看 capability
- **ownerBotId**：责任归属（不是数据所有权）；一个 Work 一个 owner bot，一个 bot 可挂多个 Work
- participants / 分配字段
- **WorkItem**（验收项 / 子项）
- **评论 / 事件 / 工作记录**
- **关联产物**（PR / 文件 / 链接）
- 状态：**核心状态只留少数**（草案：open / done / cancelled —— 开发时定）
- reviewer：默认人；可显式改派给 bot（改派后才是「bot 可代收」）
- `current_flow_run_id`（可空）

### 谁看哪一块

- 人看目标 / 验收 / 评论；worker 看自己那一块、完成一部分；**bot 看管全部**（自己盯 + 委派 worker 盯）。
- 可见性挂在 WorkItem / 事件上（audience / assignee），各端按同一份过滤。
- 枢纽是 bot。Work 不是 actor。

### 写权限矩阵

- 人 = 全权（含 cancel / accept / reject）
- owner bot = 内容 / 状态推进（到 in_review，如有）/ 派活 / 改 scope；**不含** accept/reject 与 cancel（只能建议 / 请求取消）
- worker = 只对被指派的 WorkItem 读写（deliverable / receipt + 事件）+ Work 只读投影（按 audience 过滤）；不能改状态 / owner / scope / 他人项
- 其他 = 只读

### 状态 / 取消

- Work 上**不要绑定固定 workflow 的处理和状态** —— 像 GitHub issue，核心状态只留少数。
- 人可取消 → cancelled（仅 accepted 前）；owner 只能「请求取消」（记事件）。
- accept / reject 归 Work.reviewer（默认人，可显式改派）；「人必点 vs bot 可代收」分开。
- 无 flow：人 + owner bot 用评论 + WorkItem 推进，手动改核心状态。

## 4. WorkItem

- 轻量验收项 / 子项 checklist：workitem_id、work_id、title、status、assignee、deliverable / receipt、comments。
- 不是原子 step（原子 step 在 bot 内部 plan）。
- **done 必须带证据**；**WorkItem.status 的 done 由 owner / reviewer 凭 receipt 置位，worker 只写 deliverable / receipt**。
- worker 的访问通道 = `WorkItem.assignee`（被指派 → 该条 + 所属 Work 只读投影的读写）。

## 5. Worker = 租约（不是资产）

- 归属键：`(parentBotId, work_id, workitem_id)`。
- 租约：持有者 + 心跳 + 过期回收 + **fencing token**（递增版本号，防旧 worker 覆盖）；所有 WorkItem 写入校验当前 lease。
- worker 死了 → owner 自动回收重派。
- worker 不拥有 Work，也不绑 Work.owner。
- 先单级（worker 不再拉 worker）。

## 6. Session / Turn

- Session 归 bot（+ 发起者）；`session.work_id` 可空（主 Work 关联）。
- Work ↔ Session 多对多（事件带 work_id / workitem_id）；Work timeline = 关联 Session 事件的投影。
- worker 的 Session 1:1 绑 WorkItem。
- Turn = 一次对话 / 一轮执行。

## 7. Flow（可选扩展）：FlowRun + 系统级引擎

用户否了「Work 绑固定状态机」（原「open→in_progress→in_review→accepted/rejected」作废）。三方辩论
（方案 1 Work.flow 扩展字段 / 方案 2 flow 包裹 Work / 方案 3 FlowRun 独立实体）3 轮后收敛：

- **数据模型 = FlowRun 独立实体**：挂 `work_id`；flow 定义 + current stage + 建议 + status；阶段 / 状态机在 FlowRun 自己身上，**不回写 Work 核心状态**。
- Work 上只加可空指针 **`current_flow_run_id`**；**每 Work 至多一个 active FlowRun**（其余 archived；切换由人 / owner 记事件）。
- **flow 只建议**：追加事件 / 建议下一步；改 Work 状态 = 人点击，或经 capability 授权代收。
- **引擎 = 系统级服务**：订阅 Work 事件、按需触发，不常驻，不接管 Work 生命周期。
- **UI**：需要引导时叠一层 flow 包装视图（「包裹」只是 UI / 解释层，不是模型层）。
- 无 flow = GitHub issue。
- 可参考现有 flow 设计（可改）。

### 7.1 Flow 的定位（本质视角，2026-12-27）

- 工作流不必是「代码流程」—— 它时刻存在于日常活动里。口头约定的对话信息里就含有工作规范 / 工作流流转的简单形式（**隐式 flow**）：
  例：让 bot 找其他 agent 对齐，是一种工作方式；让它们辩论，又是另一种（给辩题 → 发对方辩手意见 → 接连几轮 → 拿到辩论结果）。
- 另一种形态是把工作方式固定成实际代码流程（**FlowRun + 引擎**）：引擎可强制插入提示 / 步骤转换 / 错误恢复（**显式 flow**）。
- 所以 flow 是把「本来就存在的工作方式」显式化 / 固化的手段，不是新造的工作类型；隐式与显式同构，flow 化是可选的升级（需要规范化 / 可重复 / 可审计 / 可恢复时才固化）。

## 8. 非核心 / 扩展

- git（worktree / PR / Change）→ 开发任务扩展
- 行情数据源 → 金融扩展
- 模板 = 可引用能力包（skills + 模型 + 权限预设）
- 不引入：Project/Task bot 类型、独立 Delegation、通用 Workflow 引擎（作为核心）、长期主 Session 当记忆

## 9. 开发中再确认的细节

- Work 核心状态的确切枚举与迁移规则（只留少数）
- 字段名（已定一处：`item_id` → `workitem_id`）、编号规则、迁移方案
- FlowRun schema / flow 定义格式
- UI 呈现 / 权限落地（工具层）
- 其它细枝末节

## 10. 参考

- 讨论与 review 全文：任务 artifacts 目录（`architecture-brainstorm-compare.md`、`arch-review-*.md`、`arch-debate-*.txt`、`arch-one-page.html`）

## 11. 现状映射与改造路线（2026-12-27 拍板）

用户拍板（2026-12-27）：**走「现有表语义改造」**，不新建 space / worker 表。

| 现状（生产库实测） | 新模型 | 怎么改 |
|---|---|---|
| `work_projects`（11）+ project bot | **dir bot**（entity bot） | `origin=entity` · `entityKind=dir` · `ref=目录` |
| `work_tasks`（219）+ 账本 | **Work** | task 即 Work（不新建 Work 表）；`owner_bot_id`（过渡 = 该 task 的 bot） |
| `work_requirements`（2589） | **WorkItem** | requirement 改名 / 并入 WorkItem（**一套**，不并存） |
| task bot（219）+ task room（257,980 条） | 过渡保留 | 暂当 Work 的 owner bot / Session；以后再收敛到 dir bot |
| `work_delegations`（15） | worker 原型 | 子任务 → worker（租约）的最近原型 |

- `entityKind` 取值短名：`dir`（不是 `directory`）。
- 「space」「subbot」不进数据模型：space 并入 entity bot；subbot 已叫 worker。
- **不能硬对**：一个 task 的会话装整个 Work（需求数 1–137），不是 1:1 WorkItem → 不把 task / task session 改叫 WorkItem / worker。

### 11.1 改造阶段（逐条可验收）

1. **文档拍板**：本节合入。
2. **数据层地基**：`agent_bots` 加 `origin` / `entity_kind` / `entity_ref` / `parent_bot_id` 列；11 个 project bot 回填 `origin=entity`、`entity_kind=dir`、`entity_ref=目录`；`work_tasks` 补 `owner_bot_id`（过渡 = 该 task 的 bot）。
3. **requirement → WorkItem**：`work_requirements` → `work_items`（类型 / 工具 / RPC / UI 文案一并改名；不并存两套）。
4. **worker 租约**：worker bot（`origin=worker`、`parentBotId`）+ 租约（`work_id`、`workitem_id`、心跳、fencing token）+ Session 1:1 WorkItem；`work_delegations` 迁到它。
5. **task bot 收敛**：`Work.ownerBotId` 从 task bot 收到 dir bot；task bot / task room 退场（per-task 模型 / 指令降为 Work 级覆盖）。

### 11.2 现状盘点（2026-12-27，生产库）

- `agent_bots` 235：assistant 1 / global 1 / project 11 / task 222（219 活 + 3 已删）；`id` 独立，`domain_id` → task / project（1:1）。
- `work_projects` 11：name + dir（11/11 有）+ `work_spec_id` 全 `dev`。
- `work_tasks` 219：number 1–241；open 24 / closed 195；`dir` 162 有 / 57 空；全部有 `project_id`。
- 账本：`work_requirements` 2589、`work_batches` 764——全部挂 `task_id`（挂 project 上 0 条）。
- `chat_entries` 260,640：task 房 257,980 / project 房 2,128 / page-assistant 545；room id = task.id / project.id。
- `work_delegations` 15（2 个父 task；child 是完整 task，13 closed / 2 open）。
- 会话：`agent_session_state` 214 task bot + 8 project bot + 1 assistant；`agent_turns` 5,018。
- 代码侧：project / task 跑同一套 entity-runtime（差异：task 房才有 requirements 账本工具 / 上下文 + `isTaskDir`）；`=== 'task' / 'project'` 分支约 57 处。
