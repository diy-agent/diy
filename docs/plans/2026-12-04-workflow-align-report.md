# 工作流：执行记录 ↔ 聊天消息 对齐审计（2026-12-04）

> 状态：草稿（2026-12-04）。对象：lab 库 `wf-mx8g31fzsiox`（room `01a23f2b…`，143 条消息）。

## 1. 结论先说

| 问题 | 答案 |
|---|---|
| 执行记录能不能定位到聊天消息 | **能**，但修复前只到「启动指令」；修复后到 bot 的真实回复 |
| 修复前覆盖率 | stepRun 2/2 都有消息（3 条系统消息带 stepRunId） |
| 缺的是什么 | bot 自己产出的 131 条消息**没有** workflow meta → 点了落不到回复 |
| 已修 | `room.say → RoomEntry.workflow → QueueItem → Session.turnMeta → emitItem` 全链贯通 |
| 老数据 | 修复前的 bot 消息仍无 meta；界面按「先 stepRunId，找不到退 (unitId,nodeId)」兜底 |

## 2. 现场数据（修复前）

```
message 作者分布
  bot-…-dev      79
  bot-…-review   52
  workflow       11   ← 系统身份（工作流指令 / 控制动作）
  human:我        1

带 workflow meta    14
带 stepRunId         3   （dev 2、review 1 —— 作者全是 workflow）
step_runs            2   （completed 1、failed 1）
```

读法：每个 stepRun 至少有一条「启动指令」消息（3 条里覆盖 2 个 stepRun），
但 bot 的那 131 条回复一条都没带归属 —— 点「dev 的记录」只能滚到「@dev 目标：…」这句指令。

## 3. 修复链路

```
workflow 启动/重试
  └─ sayAsBot(): actor.say({ workflow: { stepRunId, unitId, nodeId } })
        ├─ item.workflow 落库（原本就有）
        └─ RoomEntry.workflow 落公共日志（本次新增）
              └─ Session.post → QueueItem.workflow
                    └─ runTurnBody: this.turnMeta = items 里第一条带 workflow 的
                          └─ emitItem(): 本轮产出（assistant / notice / error）全部附上
```

**一处入口**：所有 item 经 `Session.emitItem()` 发出，漏不掉某条路径（projector、
工具回填、收尾都在这里汇合）。

## 4. 界面侧

- 左栏「执行记录」点击 → 先按 `stepRunId` 找 `item.workflow.stepRunId` 最新一条；
  找不到（老消息）退回 `(unitId, nodeId)` 最新一条 → 交给 `ShadcnSurface` 的 `locate` 滚动 + 高亮。
- 系统身份的消息（`author.role = 'system'`）改成系统卡片，附「源代码」看原始 JSON。

## 5. 仍然存在的缺口

| 缺口 | 影响 | 兜底 |
|---|---|---|
| 修复前的 bot 消息无 meta | 老 run 点记录会落到指令而不是回复 | 退 (unitId, nodeId) 方案；要吃满就重跑一次该 run |
| 一轮里多个 stepRun（打回重跑） | 现在按最新 stepRun 的记录找；要区分「第几次」需看卡片上的时间 | 记录行显示了每次的时间与用时 |
| `unitId` 为空的 run 级执行（plan/agg） | 没有工作项，左栏不列；消息 meta 有 nodeId | 走图视图 |
