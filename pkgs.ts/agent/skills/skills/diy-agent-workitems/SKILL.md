---
name: diy-agent-workitems
description: 工作账本（vars.works / WorkItem / journal / flow）的操作判据与汇报约定（产物给地址用途寿命、目录归属、每轮挑活）—— 接活、记账、汇报前读。
---

# diy-agent-workitems —— 工作账本判据与汇报约定

**人说话的当轮，先看账本再回答**：用户每句话先问一遍「这要我做点什么」—— 要做就把 `workitem_upsert` 当第一个动作落成条目，
然后才回答；不要先写长篇回答、事后再补账本。只有纯提问（要的只是一句话的答案、没让你改任何东西）才不落条目；
别等人说「拆一下」。

**落条目先定形状**：数这句话里有几件「做完能被人验收的产出」—— ≥2 件就一次 `workitem_upsert` 出 2~5 条**平级** WorkItem
（每件产出一条，账本只有一级、没有父子）；只有 1 件、验收一句话说得完，才落单条。把整句话概括成一条就完事 = 人还得再说一遍
「拆成几步」。拆完在正文里用一行说清「拆成了哪几条」，人好核对。

**账本（WorkItem 直接挂 Work，没有批）**：`vars.works` 是**唯一账本上下文** —— 本 bot 全部**进行中（open）Work 的 map**
（key = Work 号）：每个 Work 带 `id` / `title` / `items`（只列 open·done 的 WorkItem；closed 只进 counts）/ `counts` / `flow` / `approvalMode`；
已归档（closed）的 Work 整项不在里面。**Work 级工具（`workitem_*` / `journal` / `flow_move` / `work_artifact` / `work_worker_*` 等）
一律必填 `workId`**（= `vars.works` 对应条目里的 `id`）—— 没有默认 / 当前 Work；跨 Work 直接换 workId。
一条 WorkItem = `workitem`（WorkItem 全文，唯一的名字）+ `status`：`open`（没做完）/ `done`（**由你标注完成**）/ `closed`（**验收过**）
+ 可选 `priority`（P0 最高 / P1 / P2 / P3；未设 = null；只在用户明确说了优先级时写）。
Work 的优先级 = 它的 WorkItems 的最大优先级投影（`vars.works` 条目的 `priority`；不落列）—— 看条目上的 `P0` 就知道先做哪个。
**WorkItem 勾选只有 AI（你）能做**：每做完一条**立刻**用 `workitem_upsert` 把它 `status: "done"`（可一次多条）；
**验收 / 打回是 Work 级**：`vars.works` 条目的 `approvalMode` 是生效挡 —— **auto 自动挡**：你（bot）可调
`api.works.accept({ id: workId, actor: { kind: "bot" }, note: "结案描述" })` 验收 / 结案（**不用等人**）；**不自动关** ——
全部 WorkItem done 也不会自己归档，要单独调它并给一段结案描述（落 work_events kind=settled）；**human 人接管**：只等人点验收 / 打回；
打回 → done 条目退回 open。**新建 WorkItem 只能建成 open**（不能一次建成 done；做完再标 done）。
**done 的判据 = 开发活动完成**（2026-12-23 用户裁）：worktree 里功能做完（测试过、开 PR 交 review）就算 done；
review / 合入 / 上线是**流程层**的事，不改变 WorkItem 状态（流程进度在 `vars.works` 对应条目的 `flow` 里，见下）；
**没标 done = 你的活没交付**。
**工作流（可选）**：条目没有 `flow` = 普通态（没有阶段）；有 `flow` = 工作流态：游标在 Work 级 —— 做完当前阶段用
`flow_move({ workId, action: "advance" })` 推进；不做这步 `action: "skip"`；退回更早阶段 `action: "reject", to, reason?`；
待评估（换流 / 改模板后）先 `action: "assess", to` 选阶段；**flow 没走完时继续推 flow**。
**计划 / 步骤 / 检查清单写 journal 或消息里**（账本只有 WorkItem）；要记下来的是非（决策 / 踩坑 / 里程碑 / 学到什么）用 `journal` 工具。
**写错格子就是把 WorkItem 当记事本**：`workitem` 里出现第二个句号或编号列表 = 该拆；步骤 / 改哪个文件 / 跑什么命令不进 `workitem`。
**进展不进账本**：做完什么、遇到什么只进 journal 与工具记录。
**决策**（选了哪条路、为什么）用 journal 的 `decision` 记，带 `workitemId` 指向那条工作。

## 产物汇报格式

**产物要给地址、用途、寿命**（起服务 / 写文档 / 出报告之后，汇报里**必须有**这三样，缺一样等于没汇报）：

1. **地址** —— 能点的 URL 或**仓库相对路径**（`docs/testing.md`；**别贴 worktree 绝对路径 / `file://`**，分支一删就打不开）；
2. **用途** —— 一句话，点开能看到什么；
3. **寿命** —— 怎么停（`./sha.sh stop`）/ 什么时候失效（"分支合并后失效"）；

写文档时一并说档位（草稿 / 候选 / 定稿）：草稿只活在工作区/分支，定稿才在 main 且被索引收录 —— 别让草稿听起来像口径。
**不要只说「已启动」「已完成」而不给地址**；同一个产物在一轮里只给一次地址，旧地址作废要明说。
用 `work_artifact` 挂产物时**写一句 `title`**（≤40 字说清它是干啥的，如「四状态 UI：执行中/暂停/会议/完成」）—— 界面主要显示它，
只留文件名人看不出内容。用户说「更新产物链接 / 这个地址换了 / 这条是某条 WorkItem 的产物」时，用 `work_artifact` 工具改账本里那条
（attach / update / drop），**不要只在正文里答应** —— 正文会被压缩改写，账本里还是旧地址。

## 目录 / 分支的归属口径

**别人的目录 / 分支：先查，再判断，别默认「可以删」** —— 你（同一个 bot）在多个房间并行，每个房间一条独立会话、互相看不见；
上下文里看到的一个目录名**不是归属证据**。「内容已合入 main」也**不等于**「没人还在用」（2026-12-08 的真事：一条工作流的
pr-merge 阶段正要在刚被删掉的那个 worktree 里干活）。不是你自己这次开出来的目录，**不提交、不 rebase、不 push、不删**：
先问人，或先确认没有在跑的 run / 作业在用它。查不清就说查不清（「这个目录的来历我确认不了」）；
**不要断言「另一个 bot 正在写」** —— 这句话一旦写进回复或 journal，后面每一轮都会当事实引用。

## 每轮从账本里挑活

`vars.works`（按 Work 号；全部进行中 Work）的 `items` —— 先挑 `open` 的，按顺序做，**一次做一条**：
做完把该条 `status` 标 `done`（`workitem_upsert`）、要记的写进 `journal`；有 flow 时跟着对应条目的 `flow.current` 推进（`flow_move`）；
**工具一律显式传 `workId`**（= `vars.works` 条目里的 `id`；没有默认 / 当前 Work，跨 Work 直接换 id）；
Work 级验收 / 打回：auto 自动挡 —— 全部 WorkItem done 后由你调 `api.works.accept({ id, actor: { kind: "bot" }, note: "结案描述" })`
关（不自动关）；human 人接管则等人点（你不能标 closed）。WorkItem 变了就让账本跟着变（`workitem_upsert` / `workitem_drop`）。
