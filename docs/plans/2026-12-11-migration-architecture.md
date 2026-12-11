# 迁移架构梳理与优化（2026-12-11）

> 状态：草稿（分支 `81-mig-arch`，未合入 main）
> 触发：迁移页每次启动都「像进不去」（dsh 调查：321MB 库上等 10–14s），且页面每次都列全部 86 项

## 一、结论

1. **版本与增量概念是有的，而且做得正规**（Flyway 式 `schema_migrations` + 指纹 + 基线），
   只是它**只活在数据层**：启动闸门执行时用它，**启动前的状态计算与页面展示却退回「全量体检」**。
2. 慢与噪音是同一个根因：`migrationPlan()` 无条件对**全部 86 条**迁移算 `rows/detail/done`，
   而页面真正需要的只有「还差哪几条」（版本差集）。全量体检的成本 ≈ `库体积 × 历史迁移数`，
   只会随年份线性恶化。
3. 需要三件事：**闸门不算计划**（只读版本表）、**计划只算缺的**（且不算 `done`）、
   **页面表达版本差集**（86 → 86，本次 4 项），而不是把 86 条历史平铺。

## 二、现状：四层结构

| 层 | 位置 | 做什么 |
|---|---|---|
| 定义 | `pkgs.ts/core/migration/src/NNN-*.ts` | 一条迁移 = `{ id(语义名), title, plan{from,to,note,rows?,detail?}, done(), converge?, up() }`；顺序由 `index-list.ts` 数组决定 |
| 记账 | `schema_migrations`（`run.ts:13`） | `id / title / applied_at / baseline / checksum`；**「迁没迁」的唯一真源** |
| 闸门 | `apps/diy2/server/index.ts:150-181` | 只读探测（`probeMigration`）→ 有待迁移就装「迁移态 app」（同一端口，只服务迁移页） |
| 界面 | `MigrationScreen.tsx` | 展示 `version`（applied/total）+ `plan`（86 项）+ `steps`（86 条 title） |

版本表已经解决的问题（`run.ts` 文件头自述）：
- 已记账的非 `converge` 迁移不重跑，可以写非幂等迁移；
- 老库靠 `done()` 做一次基线（本库 **18 条 baseline**），不重放；
- 迁过之后文件被改 → checksum 比对告警（本库 11 条 drift）；
- 库跑过别的分支的迁移 → `unknown` 单独报，不混进版本号。

## 三、概念盘点：有什么、缺什么

| 概念 | 现在 | 缺什么 |
|---|---|---|
| 版本 | `migrationVersion()` = 已记账**计数** / 总数（`plan.ts:37`） | 没有「版本 = 到哪一条」的表达；页面显示「82/86」而不是「82 → 86」 |
| 增量 | `missingMigrations()`（`plan.ts:60`），`applyMigrations` 只跑差集 | **闸门之前的 stateOf、页面计划都没用它**，用的是全量 `migrationPlan` |
| 基线 | `baseline=1` 记账（`run.ts:97-108`） | — |
| 指纹 | `checksumDrift()`（`checksums.ts`） | 生成器有死角（见 §五.7） |
| 不变量 | `converge`（仅 009 一条） | 缺：`converge` 每次启动同步跑在 `openStore` 里（当前 31ms 自检 + 009 一条便宜查询，暂不是瓶颈） |

一句话：**版本/增量是「执行时用」，不是「展示与启动前计算时用」** —— 这就是为什么人看起来像「没有版本概念」。

## 四、实测（只读，脚本 `/tmp/verify-mig.ts`、`/tmp/verify-verify.ts`）

| 库 | 状态 | 全量 `migrationPlan` | rows / detail / done |
|---|---|---|---|
| 生产 `~/.diy2/diy2.db`（321MB） | 已 86/86 | **3.35s** | 1.64s / 0.55s / 1.50s |
| 备份 `diy2.db.before-flow-cleanup-20261208`（248MB） | 25 条 pending | **7.28s** | 0.46s / 2.62s / 2.77s |
| dsh 在未迁库上测的接口 | 4 条 pending | **12.66s** | 084 单条 8.9s（detail 4.4 + done 4.5，**同一条 SQL 跑两遍**） |

补充实测：`verifyDatabase()`（迁移后自检）31ms，**不是**启动慢的原因；
`stateOf()` 每条 `/api/migrate/state` 现算一次（`migrate-mode.ts:269-278`），且 `node:sqlite` 是同步 API ⇒
这几秒里事件循环完全卡死。

当前库事实（`schema_migrations`）：86 行、baseline 18、`checksum IS NULL` 1 条（`unit-plan-checks` —— 生成器把它记成了 `'c1'`，本次已修）、drift 11 条。
`deliveries-into-events` 已记账但 `done() === false` —— 正是「`done()` 是数据体检、不是迁移判据」的活例。

## 五、缺陷清单

1. **闸门在 `listen()` 前同步算全量计划**（`index.ts:150-181`，`migrate-mode.ts:185`）→ 端口 10s 不开。
2. **每个状态请求现算**（`migrate-mode.ts:275`）→ 每次刷新再卡一遍；迁移结束后还有第三次（`migrate-mode.ts:238` 的 `finalSnapshot`）。
3. **`done` 白算**：`migrationPlan` 对 86 条都调 `done()`（`plan.ts:142`），而 UI **从未渲染它**（`MigrationScreen.tsx` 里没有 `item.done` 引用；只有进度事件的 `progress.done`）。待迁移场景下约占总成本一半。
4. **进度分母是历史总数**：`total = steps.length`（`MigrationScreen.tsx:197`）⇒ 只跑 4 条却显示 `4 / 86`。
5. **页面平铺历史**：折叠面板「迁移规划（86 项）」（`MigrationScreen.tsx:357-383`），默认收起但数字仍是 86 主导认知。
6. **`done()` 与该字段的误导**：`plan.done` 与 `recorded` 并存，且 `done=false` 可以出现在已迁移项上（本库实证）。
7. **指纹生成器有死角**：`scripts/lib/migration-checksums.mjs` 的 `idOf()` 取文件里**第一个** `id: '…'`，
   而 `065-unit-plan-checks.ts` 注释里先出现了 `id: 'c1'`（`065:26`）⇒ 生成物把指纹记到 `'c1'` 上（`checksums.generated.ts:21`），
   真 id `unit-plan-checks` 的指纹永远 `undefined` ⇒ **该迁移「文件被改」的检测静默失效**（库里 checksum 为 NULL）。**本次已修**（见 §六点五）。
8. **084/072/021 的体检 SQL 本身贵**：084 用相关子查询对 `entity_items`（97k 行）全表 `json_extract` + `NOT EXISTS`；
   实测把 `room_entries` 的 `messageId` 一次读出、JS 判定：**4.28s → 0.79s，结果一致（717 条）**（dsh 数据，与本次备份库实测同量级）。

## 六、目标架构

原则：**版本表是唯一真源；`done()` 退回「基线 + converge」两个用途；展示只表达差集。**

```
启动 → probeMigration（1 次只读 SELECT：version + missing + drift，毫秒）
     → 迁移态 app（cheapState：version + missing 的静态 title + drift）→ 立刻 listen
     → 后台只对 missing 算 rows/detail（不算 done）→ 缓存 + SSE 推给页面
     → 用户点开始 → 子进程跑差集（现有行为不变）
     → 结束：cheapState 重读版本表 → 换真 app（现有行为不变）
```

页面结构（目标）：

```
库版本 86 → 86 · 全部就位            ← 已迁完
库版本 82 / 86 · 本次 4 项待迁移      ← 待迁移时
[进度 0 / 4]  ← 分母只算本次
▸ 本次要做的 4 项（title + 一句 note + 后台补的 rows/detail）
▸ 已迁移 82 项（展开才列，只给 title）
```

### 分阶段改动

**P0 闸门不阻塞（半天）**
- `createMigrateModeApp` 的初始快照改为 `cheapState()`：`version` + `missing.map(id => MIGRATION_STEPS 的 title)` + `drift`；**不调 `migrationPlan`**。
- `plan` 详情后台补：`setImmediate` 里 `migrationPlan(db, { only: missing, withDone: false })`，算完缓存并 `broadcast({kind:'plan', items})`。
- `/api/migrate/state` 只读缓存三态（running 快照 / finalSnapshot / cheapState）。
- 迁移结束的 `finalSnapshot` 也走 `cheapState()`（版本表重读即可）。
- 验收：pending 库上从日志「探到未完成」到「→ http://…」< 1s；`/api/migrate/state` < 50ms；页面首屏立即出「待迁移 N 项」标题列表。

**P1 计划接口收敛（半天）**
- `migrationPlan(db, options?: { only?: string[]; withDone?: boolean; withDetail?: boolean })`，默认 `only = missingMigrations(db)`、`withDone = false`。
- 一次计划内对同一迁移的 rows/detail 只算一次（084 的 `detail` 与 `done` 是同一 SQL 的复制，典型浪费）。
- 适配调用方：`migrate-mode.ts`、`scripts/check-migration-gate.mjs`（场景 B 断言「pending 项在 plan 里 `recorded=false`」，默认只返回 missing 时仍成立）、`rg migrationPlan` 全量确认。
- `MigrationPlanItem.done` 标 `@deprecated`（或收进 `inspect?`），避免下一个人又拿它当判据。
- 验收：25-pending 备份库上 `migrationPlan` < 2s；任何调用方不再传 `withDone`。

**P2 页面表达版本（半天）**
- 顶部一行「库版本 A / B · 本次 N 项」；已迁移项折叠成一行汇总，展开只列 title。
- 进度分母 = 本次 pending 数（`MigrationScreen.tsx:197`）。
- 每项前缀「序号」（数组 index+1，可当版本号读），标题用 `MIGRATION_STEPS.title`。
- 验收：pending 4 项时页面只列 4 行、进度 0/4 → 4/4；已迁完时只显示版本与时间，不再出现「86 项」。

**P3 耐久与顺手 bug（各半天，可独立）**
- 084 改「一次读出 `room_entries.messageId` 集合 + JS 判定」；072/021 同法。验收：备份库上 084 `detail+done` < 1s。
- 修 `idOf()`（跳过注释、匹配导出对象上的 `id:`）→ 重新生成指纹表 → `'c1'` 消失、`unit-plan-checks` 有指纹；库里那条 NULL 由下次 `applyMigrations` 补齐。验收：`node scripts/check-migration-checksums.mjs` 绿、库中 `checksum IS NULL` 归零。
- 加一条 gate：新增迁移 id 必须出现在数组末尾（现在只靠人的自律 + 指纹护栏）。
- 大库上 `detail` 避免全表 JSON 扫描（用有索引的 count 或采样）；`detail` 永远只在「缺的那几条」上算。

## 六点五、实施结果（2026-12-11，分支 `81-mig-arch`）

P0–P3 全部落地，实测数据如下（机器：本机，库：248MB 备份副本 + 321MB 生产库只读）。

| 项 | 改前 | 改后 | 验证方式 |
|---|---|---|---|
| 启动：探到 pending → `listen()` | 10.28s（生产日志；load 高时 14.6s） | **34ms** | 源码态起服务 + 日志时间戳 |
| `GET /api/migrate/state` | 12.66s（现算全量计划） | **1.5ms** | curl 计时 |
| 计划详情 | 启动/首屏就现算 | 惰性 `/api/migrate/plan`：25 条 missing **0.86s**（热缓存） | 接口计时 |
| 084 `detail`+`done` | 2205 + 2270ms | **586 + 575ms**（`inspect` 一次算完） | 备份库只读 |
| 072 `done` | 81ms | **7ms** | 备份库只读 |
| 021 `rows`+`detail` | 328 + 315ms（扫两遍） | **379ms**（`inspect` 一遍） | 备份库只读 |
| 迁移页分母 / 列表 | 86（历史总数，平铺 86 行） | **本次 N 项** + 已迁移折叠 | 代码路径 + tsc |

正确性对账（关乎「优化不能改语义」）：
- 084 在**同一份库**上跑旧 SQL 与新逻辑：旧 `NOT EXISTS` = 717 条，新 JS 判定 = 717 条（完全一致）；
- 在 12-08 备份副本上跑**完整迁移**（24 条）12.2s 跑通：`entry-message-id` 补 662 条 → `entry-not-logged` 标 55 条
  （与 083 补齐后的语义一致）→ `entries-derived` 改名 5017 条 → `drop-inbox` 删表；
- 产物态 e2e（`check-migration-gate.mjs`）全绿，并把场景 B 改成验新的 `missing` + 惰性 `/api/migrate/plan`；
- `entity-runtime` 全量测试 103 files / 1064 tests 绿；`./sha.sh check fast` 与 `check-standards`（24 条）绿。

附带落地：
- `MigrationPlanLine.inspect()`：`rows` + `detail` 一次算完（021 / 084 用它，不再各扫一遍）；
- `migrationPlan(db, options)` 的 `only` 必填、`withDone` 缺省 false、`done` 标 `@deprecated`；
- 修 `idOf()`：065 的指纹从错误的 `'c1'` 归位到 `unit-plan-checks`（改前它在库里的 checksum 是 NULL，
  「文件被事后改过」的检测对它**静默失效**）；
- 新护栏 `scripts/check-migration-order.mjs`（编号 001..N 连续 + index-list 顺序一致 ⇒ 只能追加），
  进 `sha.sh check` 与规范表 `migration-order`。

**一个必须知道的代价**：084/072/021 的文件内容改了（只改只读检查与 up 的等价重写），
已迁库的 `schema_migrations.checksum` 对不上 ⇒ 启动多 3 条 drift 告警。
所以把告警文案改成准确的：「up() 不会重放；计划/体检这类只读检查按新代码算」——
否则人会把「性能重写」读成「白改了」。

## 七、与 dsh 调查的关系

- dsh 的定位（两处同步计算 + 084 贵）**成立**，本次独立复现：248MB/25-pending 备份上全量 7.28s、084 4.5s。
- 补充：他测时库是 pending 4 条；**现在库已经 86/86**（13:30 前跑完 083–086），所以当前启动不再走迁移态。
  但任何**以后新增的 pending** 都会再次撞上同一路径 —— 这是设计缺陷，不是一次性事故。
- 他的建议 1/2/3 与本文 P0/P1/P3 一一对应；本文额外指出「UI 用 86 做分母/平铺历史」与「指纹生成器死角」。

## 八、不做的事

- 不引入第三方迁移框架（当前实现已具备 Flyway 的核心语义，换框架成本大于收益）。
- 不把迁移搬到 worker 线程替代子进程（子进程形态同时服务备份/校验/VACUUM 的独占需求，暂不换）。
- 不删除历史迁移文件（版本表已冻结它们；删了会造成 `unknown` 噪音）。
