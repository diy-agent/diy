# workitem 卡片式定案：五字段 + 取消目标层（2026-12-09）

> 状态：**候选**（分支 `73-workitem-card`，未进 main）
> 上游：`docs/plans/2026-12-07-workitem-shape.md`（六字段形状，草稿）——本文把它的四个待裁项定了三个，并改了一处形状（取消父子）。
> 账本：#73 房间「goal重构」#1 目标 + #2~#6 五条需求；对应 #46 房间 #193 系列。
>
> **数字时刻**：下文库表数字来自 2026-12-09 对 `~/.diy2/diy2.db` 的只读查询（库是活的，重跑 SQL 见 §6）。

## 0. 一句话

`task_units` 从「目标 → 需求两层」改成 **平铺的 workitem 列表**：

```
一条工作 = 需求一句话 · 计划 · 状态 · 验收 · owner
```

左栏是**卡片列表**，卡片正面只有 **需求那句话 + 状态**，其余折叠进详情。

## 1. 人拍的三条（2026-12-09）

| # | 问题 | 定案 |
|---|---|---|
| 1 | 取消树之后，「目标」这一层怎么处理 | **彻底平铺，取消目标层**（不做分组标签，不保留两层） |
| 2 | 卡片正面露哪几项 | **需求一句话 + 状态**（其余折叠） |
| 3 | 验收数组字段叫什么 | **`checks`** |

## 1.1 第二轮修订（2026-12-09 晚，人拍）

看完第一版 lab 之后收敛成两组：

```yaml
user: { requirement: 用户需求, checks: 验收项 }
bot:  { plan: 怎么做的 }
```

| 改动 | 内容 |
|---|---|
| 新增 `requirement` | 用户需求**全文**（可多行）；`title` 降为短名（列表 / 指代） |
| 决策与原话引用并进「用户需求」块 | 数据上决策仍是 journal 事件（append-only、带时间、可追加多条），界面不再单列「决策」块 |
| `plan` 再简化 | 只一段文本，不引步骤数组 / 子表；整段覆盖，不留历史负担 |
| 卡片形态 | 状态栏（状态点 + 状态词 + #号 + 验收进度）+ 需求**两行**；点一下**原地展开**，不再调 `openView`、不开右侧新 tab |

## 2. 一条 workitem

```yaml
- id: 46-u194                  # 全局唯一（格式待定，见 §5）
  number: 194                  # 房间内短号，界面显示 #194
  title: 消息带得出房间归属      # ① 需求：做完能被人验收的一句话
  plan: |                      # ② 计划：怎么做（步骤 / 文件 / 命令），可推翻重写
    1. 在 userEnvelope 里加 room 段
    2. 从 transcript 任取一条验证
  status: doing                # ③ 状态：open / doing / done / dropped
  checks:                      # ④ 验收：bot 勾完成 / 人勾验收，两个勾分开
    - { text: 任取一条读得到 room id, botDone: true,  humanDone: false, note: "" }
    - { text: 不靠「当前房间」去猜,   botDone: false, humanDone: false, note: "" }
  owner: 46                    # ⑤ 谁认领（空 = 待认领）
```

### 2.1 每个字段回答什么问题

| 字段 | 回答 | 谁能写 | 空值含义 |
|---|---|---|---|
| `title` | **要成什么**（一句话，可验收） | bot 起草 / 人改 | 不允许空 |
| `plan` | **怎么做**（可推翻） | 只有 bot | 还没想好 |
| `status` | 做到哪了 | bot 推 / 人改 | 默认 `open` |
| `checks` | **怎么算完**（逐条打勾） | bot 勾 botDone / 人勾 humanDone | 没有验收口径 = 未定义，不是「已完成」 |
| `owner` | 谁在干 | bot 认领 / 人改 | 待认领 |

**判据（防止再次退化成记事本）**：

- `title` 里出现第二个句号 / 编号列表 → 该拆或该写进 `plan`。
- `plan` 允许长、允许改、允许推翻；`title` 不允许长。
- **进展不进 workitem**：做完了什么写 journal / 事件流，不写进 `plan`。

### 2.2 为什么是 5 个而不是 6 个

上一版草稿有 6 个（ID·需求·计划·状态·验收·owner）。这次的合并动作只有一个：**原 `body` 改名为 `plan`**，不新增第 6 个格子。

- 原 `body` 描述是「这条需求要解决什么」，语义与 `title` 重叠，实测已变成 plan 的垃圾桶（长 body 带 `##` 标题 / 编号列表）。
- 保留两个自由文本格子（`title` + `body`）正是 #187 诊断的病根（「bot 把需求当记事本，因为没给它做计划的位置」）。
- 所以 `plan` 承接 `body` 的全部存量内容（机械迁移，不丢字），再由 bot / 人清理成步骤。

## 3. flat 的迁移口径（本文件最要紧的一节）

实测（2026-12-09）：

| 项 | 数 |
|---|---|
| `task_units` 总行 | **887**（根 402 / 子 485） |
| 根里**无子项** | **257（64%）** |
| 根里**有子项** | 145 |
| └ 有子项且 `accept` 非空 | **58** |
| └ 有子项且 `accept` 为空 | **87** |
| `body` 非空 | **563**（≥800 字 5 条） |

迁移三步，每步可单独上线、单独回滚：

1. **根里 257 个无子项** → 原样成为 workitem（`title` / `accept` / `body` 不动）。
2. **根里 58 个有子项且带 `accept`** → 升为一条普通 workitem（它自己就是一条可验收的工作）；其子项 `parent_id` 置 NULL 提为平级。
3. **根里 87 个有子项但 `accept` 为空** → **纯结构节点**，不生成 workitem；`title` 记进子项的 `origin`（只作文本留档，不上卡片列表）。这样「这几条是一组的」信息不丢，但界面不再有层级。
4. `parent_id` 全部置 NULL 后，按原 `(parent.seq, child.seq)` 重排 `seq`，保证平铺顺序与现在展开树一致。
5. `body` → `plan` 列（机械搬迁），`accept` 字符串 → `checks: [{ text: <原文>, botDone: false, humanDone: false, note: "" }]`。

> 排队次序不丢的依据：现状里 145 个有子项根中，子项数 2~5 的占 112 个 —— 平铺后它们会散落到列表里，`seq` 决定它们是否还挨在一起。

## 4. 卡片形态

```
┌──────────────────────────────────────┐
│ ● 消息带得出房间归属            #194 │   ← 正面：状态点 + title + 号
└──────────────────────────────────────┘
```

- **正面只有**：状态标记 + `title`（两行截断）+ `#number`。
- **详情（点开右侧 view）**：`plan`、`checks`（含两个勾与进度 x/y）、`owner`、来源引用。
- 待定小件：`owner` 为空时在正面挂一个 `待认领` 灰标 —— 这是唯一例外，理由是本轮的关键动作就是「认领」，藏进详情等于藏起入口。**需人确认**。

## 5. 与 `flow_runs` 的对齐

| workitem | `flow_runs` | 说明 |
|---|---|---|
| `title` | `title` + `doc` | `doc` 折进详情 |
| `plan` | `stages` | stages 是结构化计划 |
| `status` | `status` + `current_stage` | 阶段是状态的细分 |
| `checks` | `acceptance` | **同一形状**（`{id,text,botDone,humanDone,note}`） |
| `owner` | `owner_type` + `owner_id` | 认领即独占 |

改完后 `flow_runs` 只留 `workitem` 指针，删 `title` / `doc` / `acceptance`（对应 #46 房间 #199，四期，最重）。

## 6. 复核 SQL

```bash
DB=~/.diy2/diy2.db
# 根的有/无子项
sqlite3 $DB "SELECT CASE WHEN n=0 THEN 'no-child' ELSE 'has-child' END k, COUNT(*) FROM (SELECT u.task_id, u.id, (SELECT COUNT(*) FROM task_units ch WHERE ch.task_id=u.task_id AND ch.parent_id=u.id) n FROM task_units u WHERE u.parent_id IS NULL) GROUP BY k"
# 有子项根的 accept
sqlite3 $DB "SELECT CASE WHEN u.accept='' THEN 'accept-empty' ELSE 'accept-set' END k, COUNT(*) FROM task_units u WHERE u.parent_id IS NULL AND EXISTS (SELECT 1 FROM task_units ch WHERE ch.task_id=u.task_id AND ch.parent_id=u.id) GROUP BY k"
# body 非空
sqlite3 $DB "SELECT COUNT(*) FROM task_units WHERE body<>''"
```

## 7. 还没定的

| # | 问题 | 候选 |
|---|---|---|
| A | `id` 格式 | `<房间号>-u<number>`（人可读）/ ULID（机器友好） |
| B | `owner` 独占还是可多 run | 独占（建议）/ 允许多 run 并挂 |
| C | 87 个纯结构根的 `title` 是并入子项 `origin` 还是整条丢弃 | 并入（建议，不丢字） |
| D | 卡片正面的「待认领」灰标 | 加（建议）/ 不加，只进详情 |
