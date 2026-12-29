# agent_bots 去冗余与目录约束（2026-12-29）

> 状态：定稿（Work #256 u3）· 迁移 156（`agent-bots-root-dir`）

## 0. 结论先行

| 议题 | 结论 |
| --- | --- |
| 保留列 | `type` 保留（值域 `project` / `worker` / `assistant` / `global`，表上 CHECK）；删冗余列 `origin`、`entity_kind` |
| 目录绑定 | `entity_ref` 改名 `root_dir`；**project bot 必须绑定目录**（`root_dir` 非空，表上 CHECK）；缺失先按 `work_projects.dir` 回填 |
| 目录同步 | 项目 `dir` 变更（`saveChat('project')`）时同步 `agent_bots.root_dir`；清空项目目录被拒（project bot 不能失去绑定） |
| worker bot | 一次执行实例：`work_worker_leases.worker_bot_id` 唯一索引（worker bot ↔ lease 1:1）；自检核对租约必指 worker bot、worker bot 必有租约 |
| 暂留不动 | `work_tasks.owner_bot_id`、worker bot 的 `domain_id`（= 它自己的 Session id）不改名 / 不删 |
| 兼容分支 | 删 `dirBotOfProject` 里 `entity_kind='dir' OR type='project'` 的旧分支，只认 `type='project'` |
| 不夹带 | 不做 u4（`work_tasks`→`work_works` 等命名）与 u5（删 `work_links` / pin 下线） |

## 1. 现状（调研，2026-12-29 prod 只读核对）

- `agent_bots` 列：`id` / `type` / `model_key` / `deleted_at` / `color` / `instructions` /
  `reasoning_effort` / `state` / `domain_id` / `origin` / `entity_kind` / `entity_ref` /
  `parent_bot_id` / `account_id`（155 加的）。
- prod 分布：`assistant` 1 · `global` 1 · `project` 15 · `worker` 274（无 `task` 等其它 type）。
  - `origin` 只有两个值，与 `type` 完全重合：project → `entity`，worker → `worker`，其余 NULL；
    `entity_kind` 只有 project → `dir`，其余 NULL —— 两列都是 146 过渡期的**冗余**。
  - project bot 里 4 条 `entity_ref` 为空，对应的 `work_projects.dir` 15/15 都有值 → 按项目目录回填即可；
    其余 11 条 `entity_ref` 与 `work_projects.dir` 完全一致。
  - worker bot 274 行与 `work_worker_leases` 274 行 1:1（`worker_bot_id` 无重复、无孤儿、`domain_id` = 租约 `session_id`）；
    `work_worker_leases_worker` 目前是**普通**索引，没有唯一约束。
- `dirBotOfProject`（app.ts）还在用 `entity_kind = 'dir' OR type = 'project'` 的兼容判断（146 回填期兼容）。
- 「目录 / 项目 / space 层级配置继承」：目前只有两层 —— project bot 绑定目录（`root_dir`），
  Work 归 project / dir bot（`owner_bot_id`）；没有独立 space 层，本阶段不新增继承逻辑，
  `root_dir` 是把 project bot 绑到目录上的显式事实（后续层级继承以它为准）。
- `projects.create` 现在允许不传 `dir`（新项目 bot 的 `entity_ref` 因此为空）；`createDomainBot` 先
  `ensureBot` 再写 project 行 —— 这也是那 4 条空 `entity_ref` 的来源。

## 2. 目标模型

```text
agent_bots
  id / type(CHECK project|worker|assistant|global) / model_key / state / color / instructions
  reasoning_effort / deleted_at / account_id / parent_bot_id
  domain_id        （project → projectId；worker → 自己的 Session id；assistant → 内置房 id；global → NULL）
  root_dir         （改名自 entity_ref；project bot **必填非空** = 项目目录）
  —— 删：origin、entity_kind

work_worker_leases
  UNIQUE(worker_bot_id)   ← worker bot 与租约 1:1（一次执行实例只对应一条租约）
```

- **project bot 必须绑定目录**：建项目必须带 `dir`（`projects.create` 拒空）；`ensureBot('project', id)` 读
  `work_projects.dir` 写进 `root_dir`，目录为空直接报错；`saveChat('project')` 改 `dir` 时同步 `root_dir`，
  清空目录被拒。
- **worker bot = 一次执行实例**：每建一个 worker bot 必在同事务里建一条租约（`acquire`）；租约唯一索引钉死
  1:1；`lease.worker_bot_id` 必须指 `type='worker'` 的 bot（自检报错）。
- **type 值域**：`project` / `worker` / `assistant` / `global`（保留 `project` 不改名）。

## 3. 迁移 156（`agent-bots-root-dir`）

1. 回填 project bot 的 `root_dir`：`entity_ref` 为空时取 `work_projects.dir`；回填后仍有空的 project bot 报错
   （不静默建约束）；其它 type 出现四值之外的 `type` 报错（113 / 153 之后不该再有）。
2. 重建 `agent_bots`（SQLite 重建表）：
   - 列：`id` / `type` / `model_key` / `deleted_at` / `color` / `instructions` / `reasoning_effort` /
     `state` / `domain_id` / `parent_bot_id` / `account_id` / `root_dir`（`entity_ref` 改名列数据原样搬）；
   - CHECK：`type IN ('project','worker','assistant','global')`；
     `type <> 'project' OR (root_dir IS NOT NULL AND length(trim(root_dir)) > 0)`；
   - 重建唯一索引 `agent_bots_domain(domain_id) WHERE domain_id IS NOT NULL`（一域一 bot）。
3. `work_worker_leases.worker_bot_id`：核出重复即报错；`work_worker_leases_worker` 由普通索引改为 **UNIQUE**
   （worker bot ↔ lease 1:1）；`lease.worker_bot_id` 不指 worker bot 的行只记数（自检报错）。
4. 幂等：列形态已是新形态就跳过重建；索引 `IF NOT EXISTS` / 先 DROP 后建。

### 迁移验证（prod 副本）

- 演练（`./sha.sh migrate verify`）结果、回填行数、约束核对写进 PR 正文。
- 迁移前 prod 缺口：project bot 4 条 `root_dir` 为空（对应 `work_projects.dir` 全部有值）→ 回填 4 条；
  worker bot ↔ lease 274 / 274 一一对应、无重复。

## 4. 代码同步

- `entity-runtime/db.ts`：`ensureBot` 去掉 `botColumns` 兼容分支，按新列写入（project 必须从项目拿到非空
  `root_dir`，否则报错；非四值 type 报错）；`createWorkerBotForLease` 不再写 `origin`；
  `botOriginOf` 端口改为 `botTypeOf`（读 `type`）；`saveChat('project')` 同步 `root_dir` 并在清空目录时报错。
- `work/leases.ts`：`botOriginOf` → `botTypeOf`（单级校验仍按 `=== 'worker'`）。
- `app.ts`：`dirBotOfProject` 只认 `type='project'`（删 `entity_kind='dir'` 兼容分支）；
  `projects.create` 必须有 `dir`（协议 schema 同步必填）、且先写 project 行再 `ensureBot`；
  `projects.update` 不允许把 `dir` 清空 / 写空串。
- `sample-chats.ts`：project 示例先写 project 行（带 dir）再 `ensureBot`。
- `verify-migrations.ts`：新增自检 `project-bot-no-root-dir`（error）、`lease-worker-bot-invalid`（error）、
  `worker-bot-without-lease`（warn）。
- 历史迁移（146 / 150 / 153）不改：它们跑在 156 之前，仍按旧列名读写。

## 5. 边界

- `work_tasks.owner_bot_id` 与 worker bot 的 `domain_id` 保持原列名 / 原语义（暂留）。
- 旧 task 类型 bot 已由 150 / 153 处理完（prod 无残留）；测试夹具不再使用 `type='task'` / `origin`。
- 历史迁移的独立单测（146）改成自建旧表形态的裸库用例，不依赖最新 schema 仍有旧列。
