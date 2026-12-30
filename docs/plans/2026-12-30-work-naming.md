# 命名去遗留：统一叫 Work（2026-12-30）

> 状态：定稿（Work #256 u4）· 迁移 157（`work-naming`）

## 0. 结论先行

| 议题 | 结论 |
| --- | --- |
| 表改名 | `work_tasks` → `work_works`（只改名字，不改列、不改数据） |
| 列改名 | `work_items.task_id` → `work_id`；`work_flow_events.task_id` → `work_id`；`work_delegation_events.parent_task_id` → `parent_work_id`（全是 Work id 语义） |
| 索引 | 跟着名字走：`work_tasks_project` → `work_works_project`；`work_items_task` → `work_items_work`；`work_flow_events_task` → `work_flow_events_work`；`work_items_number` / `work_delegation_events_parent` 名字不含 task，保留（列随 RENAME COLUMN 自动改） |
| RPC 域 | `tasks.*` → `works.*`（`list` / `create` / `spawn` / `update` / `remove` / `accept` / `reject`）；`works.list` 回包 `{ tasks }` → `{ works }`。**不留旧名别名 / 双写**，protocol + 服务端 bind + 客户端 + UI + 测试一次改干净 |
| RPC 字段 | `delegation.*` 的 `parentTaskId` → `parentWorkId`、`childTaskId` → `childWorkId`、`actorTaskId` → `actorWorkId`（含回包投影字段与筛选参数）；`workerLeases` / `workItems` 已是 `workId`，不动 |
| RPC 回包 key | `flows.advance/skip/assess/reject`、`works.accept`、`delegation.delegate`、`works.spawn`、`workItems.storage` 的 `task` → `work` |
| 其他 | `wait` 作用域前缀 `task:<id>` → `work:<id>`；`work_counters.scope` 的 Work 编号游标 `task` → `work`（next 原样）；verify 自检 id `task-without-project` / `orphan-task-workItems` / `task-status-legacy` → `work-*` |
| 代码标识符 | Work 语义的 TS 标识符统一 `Task*` → `Work*`（`TaskRecord` → `WorkRecord`、`TaskInput` → `WorkInput`、`listTasks` → `listWorks`、`saveTask` → `saveWork`、`taskId` → `workId`、`parentTaskId` → `parentWorkId`、`FlowLoopTaskSnapshot` → `FlowLoopWorkSnapshot`、`evaluateTask` → `evaluateWork` 等） |
| 迁移 | 新增 157（`work-naming`）：`ALTER TABLE … RENAME TO` + `ALTER TABLE … RENAME COLUMN` + 索引重建 + `work_counters.scope` 游标 `task`→`work`（next 原样）；历史 001–156 文件与 checksum 不动 |
| 明确不改（边界见 §5） | 协议里的 chat/mention/ref 类型字面量 `'task'`（`ref:task:` / `mention:task:` / `WorkRow.type='task'`，历史消息里已持久化）、磁盘目录 `<数据根>/tasks/`、存量 id 值（`task-…` / `task:…`）、`MaintenanceTask*`、`taskUri`、facts 包、rpc 示例 |
| 不夹带 | u5（删 `work_links` / pin 下线 / `chat_focus_work` / `assignee_bot_id`）不在本轮 |

## 1. 现状（调研，2026-12-30 main）

- 表（prod 只读核对）：`work_tasks` 有 `id` / `number` / `title` / `project_id` / `dir` / `status` /
  `closed_at` / `pinned_at` / `created_at` / `updated_at` / `flow_id` / `approval_mode` /
  `owner_bot_id` / `flow_current`。
- 含 `task` 字样的列只有三张表：`work_items.task_id`、`work_flow_events.task_id`、
  `work_delegation_events.parent_task_id`（都是 Work id / 父 Work id 语义）。
  - `work_journal.chat_id`、`work_artifacts.chat_id` 是**房间 / chat id 语义**（工作账本挂房间），不改。
  - `work_worker_leases.work_id`、`work_delegations.parent_workitem_id` 在 u1–u3 已是 Work 命名，不动。
  - `work_counters.scope` 的值形如 `workitem:${workId}`，不含 task 字样，不动。
- 涉及 `task` 的索引：`work_tasks_project`、`work_items_task`、`work_items_number(task_id, number)`、
  `work_flow_events_task`、`work_delegation_events_parent(parent_task_id, seq)`。
- 触发器：`work_flow_events_no_update` / `no_delete`（append-only）与 `work_journal_fts_*`（FTS），
  它们的 SQL 不引用被改列名，无需重建；`work_journal` 没改表/列，FTS 与触发器不受影响。
- 外键：`work_tasks.project_id REFERENCES work_projects(id) ON DELETE CASCADE`（出向）；
  其它表没有指向 `work_tasks` 的外键（`work_items` 等是逻辑引用）。`ALTER TABLE RENAME` 不改语义。
- 代码规模（main）：`work_tasks` 约 69 文件 / 255 处；`task_id`（pkgs.ts + apps）约 47 文件 / 240 处；
  `taskId` / `TaskId` 约千处；`tasks.*` RPC 引用约 167 处。迁移文件 001–156 里的旧名属历史，保留不动。
- `tasks.*` RPC 的消费者都在本仓：`protocol/api.ts`（定义 + 文案）、`apps/diy/server/app.ts`（bind）、
  `pkgs.ts/ui/chat-transport-rpc`（typed client）、`pkgs.ts/ui/entity-chat` + `apps/diy/src/workbench`
  （UI 调用）、测试；bot 的 `api.*` 从 `apiHelp()`（由 protocol 动态生成）读到新名字，无需另配别名。

## 2. 目标模型

```text
work_works                        ← 改名自 work_tasks（列不变）
  id / number / title / project_id(→work_projects.id) / dir / status / closed_at
  pinned_at / created_at / updated_at / flow_id / approval_mode / owner_bot_id / flow_current

work_items
  work_id  (← task_id) / id / number / status / seq / created_at / updated_at
  source_message_id / source_entry_seq / workitem / assignee_bot_id / deliverable / receipt
  UNIQUE(work_id, number) · INDEX(work_id, seq)

work_flow_events
  work_id  (← task_id) / at / kind / from_stage / to_stage / flow_id / by / reason
  INDEX(work_id, at)

work_delegation_events
  parent_work_id  (← parent_task_id) / seq / event_id / delegation_id / kind / reply_to
  artifact_version / attempt / at / data
  INDEX(parent_work_id, seq)

索引名
  work_works_project · work_items_work · work_flow_events_work
  work_items_number · work_delegation_events_parent（名字不变，列随改名）
```

## 3. 迁移 157（`work-naming`）

文件：`pkgs.ts/core/migration/src/157-work-naming.ts`；`id: 'work-naming'`；注册进 `index-list.ts`；
重跑 `node scripts/gen-migration-checksums.mjs` 更新 `checksums.generated.ts`。
历史 001–156 的迁移文件与 checksum 一律不改。

步骤（全部在迁移器事务里；只改名、无数据改写）：

1. `work_tasks` → `work_works`（`ALTER TABLE … RENAME TO`）；
   - 索引 `work_tasks_project` DROP 后按新名 `work_works_project` 重建（SQLite 没有 RENAME INDEX）。
2. `work_items`：`ALTER TABLE work_items RENAME COLUMN task_id TO work_id`；
   - 索引 `work_items_task` → `work_items_work`（DROP + CREATE）；`work_items_number` 的 SQL 由 SQLite 自动改写，名字不变。
3. `work_flow_events`：`ALTER TABLE work_flow_events RENAME COLUMN task_id TO work_id`；
   - 索引 `work_flow_events_task` → `work_flow_events_work`（DROP + CREATE）。
4. `work_delegation_events`：`ALTER TABLE work_delegation_events RENAME COLUMN parent_task_id TO parent_work_id`；
   - 索引 `work_delegation_events_parent` 的 SQL 自动改写（名字不变）。
5. 幂等 / 基线判据（`done()`）：`work_works` 存在且 `work_tasks` 不存在；
   `work_items` 有 `work_id` 无 `task_id`；`work_flow_events` 有 `work_id` 无 `task_id`；
   `work_delegation_events` 有 `parent_work_id` 无 `parent_task_id`。
   `up()` 按当前形态逐项判断（例如已经改过的列跳过），没有表时跳过（老库 / 基线）。
6. 迁移内自检：改完后按 `sqlite_master` 核对索引存在、旧索引名不在、
   `PRAGMA foreign_key_check` 为空（由迁移验证脚本再跑一次 integrity_check）。

### 回滚

- 迁移是纯改名、不改数据：迁移前备份（迁移器自动备份）可用；
- 反向脚本（仅应急参考）：把上述 4 组改名与 3 个索引名反向执行一遍即可回到 156 结构；
  代码回滚随 PR revert 一起走。

### 迁移验证

- `./sha.sh migrate verify`（prod 副本 156 → 157，源库指纹前后不变）；
- 核对前后行数：`work_works` = 迁移前 `work_tasks`；`work_items` / `work_flow_events` /
  `work_delegation_events` 行数不变；
- `PRAGMA integrity_check` = ok、`PRAGMA foreign_key_check` 空；
- 索引 / 列 / 触发器存活核对（结果写 PR）。

## 4. 代码 / RPC / 文档同步

### 4.1 SQL 与 schema 校验

- `pkgs.ts/agent/work/src/store.ts`：`TASK_STORE_TABLES` → `WORK_STORE_TABLES`（`works: 'work_works'`）、
  所有 `work_items` / `work_flow_events` SQL 的 `task_id` → `work_id`、`work_tasks` → `work_works`；
  `createTaskStore` → `createWorkStore`、`TaskRecord` / `TaskInput` → `WorkRecord` / `WorkInput`、
  `TaskStatus` → `WorkStatus`、`listTasks` / `readTask` / `writeTask` / `moveTaskFlow` 等 → `listWorks` /
  `readWork` / `writeWork` / `moveWorkFlow`；`TaskStoreTables` 的 `tasks` 字段 → `works`。
- `pkgs.ts/agent/work/src/{leases,workItems,artifacts,flows}.ts`：`work_items.task_id` → `work_id`；
  `work_tasks` 注释/SQL → `work_works`。
- `pkgs.ts/agent/entity-runtime/src/db.ts`：当前 schema 读写 SQL（`work_tasks` / `task_id` /
  `parent_task_id`）全部换新名；`work_items` / `work_flow_events` 查询、删除级联、最近活动时间、
  委派事件写入/查询同步；`DB` 接口方法改名（`listWorks` / `saveWork` / `workOf` / `moveWorkFlow`）。
  **`createSchema()` 的遗留基座建表语句保持原样**（新库先建 `tasks` 等旧名 → 迁移 116 → 157 改名），
  与 116 的口径一致（历史迁移链是唯一建库路径）。
- `pkgs.ts/agent/entity-runtime/src/{history,execution-retention,verify-migrations,globals-schema}.ts`：
  SQL 与 `VerifyFinding.check` 文案换新名；自检 SQL 用 `work_works` / `work_items.work_id`。
- `apps/diy/server/{flow-backfill,flow-loop-adapter,app}.ts`：SQL 与字段换新名
  （`work_backfill` 用到的 `work_batches` 已是退役旧表，只随语义改 `task_id → work_id` 的读取字段，
  仍在旧库回填路径里保留原表名 `work_batches` 的访问）。
- `pkgs.ts/app/diy-observability/src/cost-analysis.ts`、`pkgs.ts/ui/...`、`scripts/verify-migration-prod.mts`：
  `work_tasks` / `task_id` → 新名。
- `scripts/verify-migration-prod.mts`：表清单 `work_tasks` → `work_works`，校验 SQL 换新名列。

### 4.2 RPC

- `pkgs.ts/agent/protocol/src/api.ts`：
  - `tasksApi` → `worksApi`，`diyApi` 的 `tasks:` → `works:`，`API_DOMAIN_DESC.tasks` → `works`
    （「Work：列 / 建 / 改 / 删 / 验收 / 打回」）；
  - `works.list` 输出 `{ works }`；`works.create` / `spawn` / `update` / `remove` / `accept` / `reject`
    名称保留，参数名同步（`id` 不变）；
  - `delegation.*` 的 `parentTaskId` / `childTaskId` / `actorTaskId` → `parentWorkId` / `childWorkId` /
    `actorWorkId`（输入 + 描述文案）；
  - `METHOD_DESC` / 注释里 `tasks.*`、`work_tasks` 随之更新。
- `apps/diy/server/app.ts`：`tasks:` 绑定组 → `works:`；`actorMethods.tasks` → `actorMethods.works`；
  回包 `{ tasks: rows }` → `{ works: rows }`；`taskRowOf` → `workRowOf`；内部变量与 helpers 同步改名。
- 客户端：`pkgs.ts/ui/chat-transport-rpc/src/index.ts`（`diy.tasks.*` → `diy.works.*`、`{ tasks }` → `{ works }`）、
  `pkgs.ts/ui/entity-chat/**`、`apps/diy/src/workbench/**` 调用点全部改。
- `delegation.*` 字段：`pkgs.ts/agent/delegation/**`、`apps/diy/server/{app,delegation-adapter,subagent-adapter}.ts`、
  `pkgs.ts/agent/work-contracts`、`pkgs.ts/agent/entity-runtime/src/db.ts`（委派投影）全部改；
  返回行投影字段用 `parentWorkId` / `childWorkId`；`actorWorkId` 入参。
- `pkgs.ts/agent/flow-loop/**`：`FlowLoopTaskSnapshot` → `FlowLoopWorkSnapshot`（快照里的 `task` 字段 → `work`）、
  `FlowLoopTaskRow` → `FlowLoopWorkRow`、`evaluateTask` → `evaluateWork`、`listTaskIds` → `listWorkIds`、
  `readTask` → `readWork`、`tasksScanned` → `worksScanned`、`taskId` → `workId`。
- `workItems.*` / `workerLeases.*` / `flows.*` 入参已是 `id` / `workId`，字段不变。

### 4.3 其余 TS 标识符

统一按语义替换（Work 领域）：

| 旧 | 新 |
| --- | --- |
| `TaskRecord` / `TaskInput` / `TaskStatus` / `TaskRow` | `WorkRecord` / `WorkInput` / `WorkStatus` / `WorkRow`（`execution-retention` 本地接口） |
| `TaskStoreTables` / `TASK_STORE_TABLES` / `createTaskStore` | `WorkStoreTables` / `WORK_STORE_TABLES` / `createWorkStore` |
| `taskId` / `parentTaskId` / `childTaskId` / `actorTaskId` / `fromTaskId` / `toTaskId` | `workId` / `parentWorkId` / `childWorkId` / `actorWorkId` / `fromWorkId` / `toWorkId` |
| `listTasks` / `saveTask` / `readTask` / `writeTask` / `taskOf` / `taskDirOf` | `listWorks` / `saveWork` / `readWork` / `writeWork` / `workOf` / `workDirOf` |
| `taskRowOf` / `taskById` / `taskByNumber` / `chatToTask` | `workRowOf` / `workById` / `workByNumber` / `chatToWork` |
| `moveTaskFlow` / `setTaskFlow` / `setTaskApprovalMode` / `switchTaskFlow` | `moveWorkFlow` / `setWorkFlow` / `setWorkApprovalMode` / `switchWorkFlow` |
| `allocateTaskNumber` / `sameTaskContent` / `readTaskRow` | `allocateWorkNumber` / `sameWorkContent` / `readWorkRow` |
| `openTask` / `openTaskCount` / `closedTasks` / `pinnedTasksOf` / `activeTaskIds` | `openWork` / `openWorkCount` / `closedWorks` / `pinnedWorksOf` / `activeWorkIds` |
| `CreateTaskDialog` / `onCreateTask` / `TaskMentionChip` / `taskMentions.ts` 等 UI 标识符 | `CreateWorkDialog` / `onCreateWork` / `WorkMentionChip` / `workMentions.ts` |

UI 中文文案（「任务」「工作」「Work」）不受影响。

### 4.4 文档

- 现行知识库 `.diy/knowledge/rule/workitems.md`、`.diy/knowledge/where/where.md`、
  `.diy/knowledge/chat/entities.md`、`.diy/knowledge/dev/migration.md`：表名 / 列名 / RPC 名换成新名；
  `workitems.md` 加一行 2026-12-30 变更记录。
- `docs/standards/build-and-deps.md`、`docs/task-write-contract.md`：现行表名 / RPC 名更新。
- `apps/diy/README.md` 等现行文档里引用 `tasks.*` / `work_tasks` 的地方更新。
- 历史方案稿（`docs/plans/*.md` 里 2026-12-30 之前的）与各包 `CHANGELOG.md` 历史条目**不改**（它们是历史记录）。

## 5. 明确不改（不是 Work 语义 / 历史数据边界）

| 项 | 为什么不改 |
| --- | --- |
| 迁移 001–156 文件与其 checksum | 已跑过的迁移不能改（校验会拦）；旧名只活在历史迁移里 |
| `createSchema()` 遗留基座 | 新库建库路径 = 基座 + 全部迁移；116 / 157 会把名字改到终态 |
| chat / mention / ref 类型字面量 `'task'` | `ref:task:` / `mention:task:` 已写进历史消息正文，解析要认历史；`WorkRow` 保持与 `Chat` 同形（`type: 'task'`）。属于协议值不是本次 Schema/RPC 命名 |
| `<数据根>/tasks/` 目录（`task-dir.ts` / `taskDirOf` / `sweepTaskDocs` / `taskDir` 字段） | 磁盘布局，改要迁全机器既有目录，不在本轮（另案） |
| 存量 id 值（`task-…` / `task:…`） | 是主键值不是名字，改要重写全库引用 |
| `MaintenanceTask*`（`maintenance.*`） | 系统维护任务，与 Work 无关 |
| `taskUri`（`job origin` / 遥测属性） | 跨协议 + 遥测标签里的任务地址字段，不属本轮表/列/RPC 范围 |
| `vars.task` 上下文单元（`taskProvider` / `taskExtensions`） | 上下文信封的 unit key（历史 provider）；与本轮表 / RPC 命名分开，不动 |
| `pkgs.ts/core/facts/**`（`kind:'task'`） | 已退役的 yaml 事实库内核，无数据消费者 |
| `pkgs.ts/core/rpc/examples/**`、`test/**` | 通用 RPC 框架示例里的 `task` 是例子，不是 diy Work |
| `WorkerTask`（sqlite worker） | 线程池工作项，与 Work 无关 |

## 6. 测试与验证

- 更新全量测试里的旧表名 / 旧 RPC 名 / 旧字段名（含 `apps/diy/tests/rpc.test.ts`、`entity-runtime/tests/**`、
  `flow-loop/tests/**`、`delegation/tests/**`、UI 测试的 mock 数据）；迁移测试里构造 156 之前旧结构的 SQL
  保留旧名（它们测试的是历史迁移）。
- 新增 `pkgs.ts/agent/entity-runtime/tests/work-naming-migration.test.ts`：在 156 形态上跑 157
  （改名正确、索引/触发器存活、行数不变、`done()` 幂等）；以及新库（基座 + 全部迁移）终态为 `work_works`。
- `./sha.sh check all` exit 0（含 typecheck、lint、单测、规范护栏）。
- `./sha.sh migrate verify`：prod 副本 156 → 157 演练通过（行数 / 索引 / 外键 / integrity_check 写 PR）。
- `scripts/verify-migration-prod.mts` 的表清单 / SQL 更新后随演练一起跑。
