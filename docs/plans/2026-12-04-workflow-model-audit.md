# 工作流：数据模型 ↔ 界面显示对齐审计（2026-12-04）

> 状态：草稿（2026-12-04）。方法：把 `workflow_runs` / `step_runs` / `bots` 的每个字段，沿
> 「谁写 → 哪个 RPC 带出 → 哪个界面读」走一遍，列出**显示不到的字段**、**显示不存在的字段**、
> **两处各取一份的字段**。

## 1. 模型 → 显示对照

| 数据 | 写点 | 带出的 RPC | 显示在哪 |
|---|---|---|---|
| `workflow_runs.title` | `start`（必填/截断） | `workflow.list` / `status` | 任务左栏卡片、工作流页进度行、面包屑 |
| `workflow_runs.brief` | `start`（objective + requirements） | `status` / `list`（只算 needs 统计） | 需求清单面板（objective + 每条 title/accept/state/verdict） |
| `workflow_runs.items`（`work_set`） | `start`（units + covers） | `status.items` | 图视图的工件卡片（显示 `covers`） |
| `workflow_runs.step_bots` | `ensureStepBots` | `status.stepBots` / `botProfiles.rows` | 配置抽屉（每步 bot）、对话 bot 条、左栏 Bot |
| `workflow_runs.cursor/round/status` | `tick` / 控制动作 | `status` / `list` | 区域栏状态胶囊、进度行轮次 |
| `step_runs`（unit × node） | `tick` / `submit_step_result` | `status.stepRuns` | 工件卡片状态、详情抽屉、需求 `coveredBy` |
| `step_runs.output.value.verdict` | `submit_step_result` | `status`（快照推导） | 卡片 verdict、需求 met/rejected |
| `brief.requirements[].verdict` | `workflow.accept` | `status`（快照推导） | 需求行「已通过 / 已打回」 |
| `bots.model_key`（实例覆盖） | `botProfiles.setBotModel` | `botProfiles.rows.modelKey` | bot 条、配置抽屉、左栏 Bot |
| `room.data.*` | `updateRoomData` | `rooms.list` | 导航、面包屑、对话面包（**与 `status` 是两份**） |

## 2. 本次修掉的缺陷

1. **实例级模型显示不出来**：bot 条与配置抽屉读 `shell.bots`（profile 派生的快照），
   而 `setBotModel` 写的是 `bots.model_key`。→ 改读 `botProfiles.rows.modelKey`。
2. **需求打回后显示「在做」**：`snapshotOf` 只看工作项状态，没看 `requirements[].verdict`；
   UI 又从 `brief` 里另取一份 verdict。→ verdict 进快照推导（reject 优先），UI 只读快照。
3. **任务左栏卡片只说工作项数**：需求批次模型下该说「需求 1/2」。→ `list` 返回 `needs{met,total}`，
   卡片优先显示需求进度。

## 3. 还没修的口子（已知，未排期）

| 口子 | 影响 | 现有兜底 |
|---|---|---|
| `brief.requirements[].dropped` 无入口 | 字段存在、没人能设；「这条需求不做了」只能改 brief 或重起 run | 无 |
| `room.data.status` 与 `run.status` 双源 | 对话面/导航可能比工作流页慢一拍 | `updateRoomData` 在主要推进点都调了；页面用 `status` |
| 需求 met 有两份判据 | `snapshotOf`（lane≥steps.length）与 `tick`（`unitMetOf`：每节点 completed+pass） | 语义等价，但改一处要记得另一处 |
| 左栏 Bot 的 `state` 是 bot 此刻状态 | run 已 paused/blocked 时 bot 仍可能显示「空闲」 | 工作流页看 run 状态 |
| 老 run 的 `room.data.title` 是「speech 截断 · 模板名」 | 与 `run.title` 不一致（老数据没回填） | 新 run 用 `title` |
| `step_runs` 表名（step）与列 `node_id`（node）词汇未统一 | 读代码要先解释一次 | 已有决策：等重构一起改 |
