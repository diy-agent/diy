# 阶段执行者（executor）：type + data 判别式联合（2026-12-08）

> 状态：**定稿**（用户 2026-12-08 拍板：「还是沿用系统已有的经验用 type+data 的形式表现子类型形式，区分公共和子类型字段更可读一些，就是有嵌套」）。
> 账本对应：u208（目标）+ u211（executor 形状）+ u212（终态阶段）+ u198 / u210。

## 0. 一句话

把 `FlowStage` 上平铺的 `actor` / `advance` / `instruction` 三个字段，收成一个**判别式联合**：

```yaml
- id: dev
  name: 实现
  executor:
    type: bot
    data:
      use: owner            # 缺省；owner = 复用 room 的 owner bot
      instruction: |
        按需求文档与验收项实现；跑测试验证
```

## 1. 为什么是 type + data

### 1.1 这是仓里已经拍过的板，不是新发明

`pkgs.ts/agent/compaction/src/compaction.ts:99` 的原文：

> 结构约定：与 `mode` 同级 = 所有算法共有（`summary`）；`modeData` 内 = 该 mode **私有**
> （换 mode 就换一整包）。命名用 `<判别键>Data`（非 `data`）以避多判别键撞车。

同一文件里还有两条同源注释：

- `ToolResultPolicySchema` 的 `renderData`：「私有参数收进 renderData —— 与 modeData 同一原则：**归属在结构里**，不靠注释」
- `ClipSpecSchema`：「`type: bot` 时才读 `data`；其余两支 `data` 整个不存在」

仓里 3 处 `discriminatedUnion` 全用这个形状。`stages` 是**唯一还没跟上**的地方。

### 1.2 三种布局的比较（用户问过，结论记在这里）

| 布局 | 写法 | 判定 |
|---|---|---|
| **A. type + data** | `executor: { type, data: {...} }` | **选中** |
| B. common + 平铺 | `executor: { type, common: {...}, human_field }` | 否 |
| C. 全平铺 | `executor: { type, 公共字段, human_field, bot_field }` | 否（最危险） |

**B 为什么否**：`common` 是个假层 —— 字段真是公共的，它就该和 `type` 平级；而 `executor` 外面已经有 `id` / `name` 这一层。在 `executor` 内部再造一个"公共容器"，等于**两层公共，判断归属要看两个地方**。且 YAML 多缩进一层，深文件更吵。仓里 3 处先例无一使用。

**C 为什么否**：`type: human` 时 `bot_field` 也摆在那里，**没有任何东西阻止填它**。schema 能过、YAML 能读、语义是错的 —— 要到运行时才发现「人阶段配了 instruction，永不生效」。这违反仓里的原则「**归属在结构里，不靠注释**」。

**A 的代价**：多一层嵌套。用户明确接受（「就是有嵌套」）。

### 1.3 `data` 为什么不再改名成 `executorData`

仓里的约定是 `<判别键>Data`（`modeData` / `renderData`），但那是**同一对象上有多个判别键**时的防撞车措施。`executor` 只有 `type` 一个判别键，`data` 够用。

> 若将来 executor 出现第三种 `type`（如 `schedule`），届时再改名，是一次性的局部改动。

## 2. 形状定义

```ts
/** 阶段由谁执行 */
export type StageExecutor =
    | { readonly type: 'bot'; readonly data: { readonly use?: 'owner' | 'new'; readonly instruction: string } }
    | { readonly type: 'human' }
    | { readonly type: 'end' };
```

### 2.1 `type: bot`

| 字段 | 必填 | 说明 |
|---|---|---|
| `data.use` | 否，缺省 `owner` | `owner` = 复用 room 的 owner bot（工作流助手），它记得整个 run；`new` = 为这段专建一个 bot，独立 session |
| `data.instruction` | **是** | 这一步做什么。**bot 专属** —— 人阶段没有可指令的东西 |

`instruction` 必填的理由：没有它，bot 不知道干什么，而起跑前校验不出来就是「起跑才发现」（现有 `validateStages` 已有这条判据）。

### 2.2 `type: human`

**没有 `data`。** 人阶段的动作就是审批固定套路：提交（通过）或打回。

用户 2026-12-08 原话：「instruction 是 bot 的字段，人目前就是审批提交或打回固定套路，不需要 instruction」。
（我先前建议把它提到阶段层级、理由是「人阶段也可能需要说明看什么」—— 被否。）

### 2.3 `type: end`

终态阶段是**虚拟节点**：没有 bot，不执行，只是「这条序列走完了」的落点。

用户 2026-12-08 原话：「终态阶段不建 bot，虚拟的，没有 bot，也不需要再配置里指定」。

> **`end` 为什么要显式写 `type: end` 而不是省略 executor**：省略时「漏写」与「终点」分不开，校验管不住。显式写出来，`validateStages` 才能拦住「这一阶段忘了配 executor」。
>
> **待裁（u212）**：也可以考虑终态不算阶段（由 `stages.length` 隐含）。本稿先按显式 `type: end`。

## 3. 删掉的两个旧字段

### 3.1 `actor` → `executor.type`

- `bot` → `type: bot`
- `human` / `action` → `type: human`（**`action` 并入 human**）

**`action` 为什么该消失**：代码里 `if (stage.actor !== 'bot')` 把所有非 bot 归为一类（`apps/diy2/server/flow.ts:952`），`action` 与 `human` **走完全相同的分支**，唯一区别是一句提示文案（「等人确认」vs「动作阶段，等人执行」）。而库里唯一的 `action` 阶段 `pr-merge`，那条执行记录是 **failed**：

```
{"error":"阶段「PR & merge」没有对应的 bot（run.bots 里没有 key「pr-merge」）"}
```

既没被执行过，也没带来任何额外能力。

### 3.2 `advance` → 由 `executor.type` 推导

实测全库 41 条阶段快照，只有三种组合、**没有一个反例**：

| 旧 actor | 旧 advance | 条数 |
|---|---|---|
| bot | auto | 23 |
| human | human | 16 |
| action | human | 2 |

**没有 bot + human，也没有 human + auto。**

而 `advance` 在代码里只有两个读点：

- `flow.ts:727` —— 判断要不要给人「下一步」按钮
- `flow.ts:990` —— `afterPass` 里 `stage.advance === 'auto'` 决定自动推进还是等人

两处都是同一个意思：**bot 干完自动推、人等人点**。保留它是第二条真源。

推导规则：`type === 'bot'` → 自动推进；`type === 'human' | 'end'` → 等人点（`end` 是终点，没有"推进"可言）。

## 4. 迁移

### 4.1 存量 spec 文件

`~/.diy2/flow/specs/*/N/spec.yaml` 里有 `actor` / `advance` / `instruction` 三个平铺字段。两条路：

- **A 读时兼容**：`parseStages` 认旧形状（`actor: bot` → `{ type: 'bot', data: { use: 'owner', instruction } }`），不迁文件
- **B 迁移文件**：跑一遍把它们重写成新形状，新版目录

倾向 **A**（读时兼容），理由：spec 文件是用户手改的（u151「spec 能改」），静默重写它们会覆盖人的编辑；而兼容层的判断很便宜。

> 但这与「spec 是多版本目录、天然可对比」有一点冲突：新旧形状并存时，diff 会很大。若用户希望文件整齐，再走 B。

### 4.2 存量 `flow_runs.stages` 快照

run 存的是**快照**（`flow_runs.stages` JSON），不是引用 spec。所以旧 run 的 stages 里永远有 `actor` / `advance`。`parseStages` 的兼容层同时服务它。

### 4.3 存量 bot

<!-- numbers-ok: 统计时刻 2026-12-08 10:40，查法见 §6 的 ④；库是活的，数字会变 -->
`:end` 的 7 个 bot 要软删（用 059 的 `softDeleteBot`），同时从 `room_members` 退出去。

## 5. 实现清单

| # | 改什么 | 文件 |
|---|---|---|
| 1 | `StageExecutor` 类型 + `executorOf(stage)` 归一函数 | `pkgs.ts/agent/entity-runtime/src/flow.ts` |
| 2 | `validateStages` 按 type 分支校验（human 不许有 data / bot 必须有 instruction） | 同上 |
| 3 | `parseStages` 兼容旧形状 | 同上 |
| 4 | `renderSpecYaml` 按新形状渲染 | `pkgs.ts/agent/entity-runtime/src/spec-store.ts:104` |
| 5 | `tick` / `advance` / `afterPass` / `snapshotOf` 改读 `executorOf()` | `apps/diy2/server/flow.ts` |
| 6 | 建 bot 只给「会执行」的阶段建（`type: bot` 且 `use: new`） | `flow.ts` 的 `reconcileStageBots` |
| 7 | 界面（FlowPage / SpecPage）显示与编辑 | `apps/diy2/src/workbench/*.tsx` |
| 8 | 内置 spec（`BUILTIN_FLOWS`）改成新形状 | `apps/diy2/server/flow.ts:109` |
| 9 | 生产目录的 spec.yaml 手工改一份 v4 | `~/.diy2/flow/specs/` |

## 6. 复核方法

```bash
# ① 旧字段只剩兼容层里的读，不再是真源
rg -n "\.actor\b|\.advance\b" apps/diy2/server/flow.ts pkgs.ts/agent/entity-runtime/src/flow.ts

# ② 41 条快照的旧组合，零反例
sqlite3 ~/.diy2/diy2.db "SELECT json_extract(j.value,'\$.actor'), json_extract(j.value,'\$.advance'), COUNT(*) FROM flow_runs r, json_each(r.stages) j GROUP BY 1,2"

# ③ action 从未成功执行过
sqlite3 ~/.diy2/diy2.db "SELECT stage, status, output FROM flow_step_runs WHERE stage IN ('pr','merge','pr-merge')"

# ④ end 从未成为 currentStage
sqlite3 ~/.diy2/diy2.db "SELECT COUNT(*) FROM flow_runs WHERE current_stage='end'"
```
