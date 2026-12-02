# 任务必须有归属：把「可缺省的字段」改成硬约束（2026-12-02）

> 状态：候选
> 档位：候选（本分支 `59-task-owner` 上；合并进 main 才算定稿）。
> 起因：侧栏出现过「未归属」分组下的任务。查下来不是某次手滑，是**归属被当成可缺省值**。

## 1. 现状（改之前）

| 层 | 事实 | 后果 |
|---|---|---|
| 建表 | `tasks.project_id TEXT`（可空、无外键）`db.ts:1157` | 没有项目也是一个合法任务 |
| 写入 | `writeTask` 直接 `task.projectId ?? null` 落库 `db.ts:1636` | 缺失被静默成 NULL |
| 迁移 | `migrateLegacyRooms` 里 `text('projectId') \|\| null` | 老数据丢了归属 → 静默变 NULL |
| API | 只有 `rooms.create` 一处校验 `app.ts:1219` | 绕过 RPC 的写入（迁移 / seed / 脚本）全都过得去 |
| UI | 侧栏专门有「未归属」分组 `nav/orphans.tsx` | 缺归属**不报错**，只是安静地换个分组出现 |

实测：主实例 `~/.diy2`（5192）0 条；worktree 46 的 lab 数据根（52759）3 条
（`工作流 demo` / `工作流直跑` / `单元工作流demo`，`workspace` 指向 46、`project_id` 为空）。

## 2. 现在怎么做（三条腿）

1. **建表**：`project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE`
   —— 新库直接就是这个形状。
2. **写入**：`writeTask` 先校验——空 / 指向不存在的项目都抛错。校验放这一处而不是 RPC，
   因为老库搬家、迁移回填、seed、测试全都走这条写入路径。
3. **迁移 039 `task-project-required`**：SQLite 改不了列约束，所以重建表
   （建新表 → 拷数据 → 删旧表 → 改名 → 重建索引）。老库跑完才真正带上 NOT NULL。
4. **自检**：`verify-migrations` 加 `task-without-project`（error 级）——列已经是 NOT NULL
   之后它永远返回 0，挡的是「手工建表 / 从旧备份恢复 / 绕过建表语句写进来的行」。

## 3. 存量孤儿怎么办：收容项目

升级前的库里可能已经有孤儿。迁移不能丢数据、也不能继续留空，所以：

- 建一个项目 `proj:unsorted`「未归属（待认领）」（常量在 `migration/src/rehouse.ts`，
  store 与迁移**共用同一个 id**，不许各拼一份）；
- 把 `project_id IS NULL` / 空串 / 指向不存在项目的任务全部挂过去，**逐条打日志**；
- 它不是日常兜底：认领完就该删掉这个项目，删它会连带删掉仍留在里面的任务
  —— 还在里面 = 还没人认领。

## 4. 同类的「向后兼容 / 兜底」盘点

判据：**这条兜底会不会把「数据错了」变成一个能正常显示的常态？** 会 → 该删。

| # | 位置 | 现在怎么兜 | 结论 | 理由 / 替代 |
|---|---|---|---|---|
| 1 | `db.ts` tasks 建表 + `writeTask` | 缺失的 projectId 静默变 NULL | **已删** | 改成 NOT NULL + 写入校验（本分支） |
| 2 | `migrateLegacyRooms` | `projectId \|\| null` | **已删** | 改成「归收容项目 + 逐条日志」 |
| 3 | `nav/orphans.tsx`「未归属」分组 | 没归属的任务显示在专门分组里 | **该删（未删，等人拍）** | 数据层已经不可能产生；留着就是继续容忍。真要保留，应改成「待认领」＋一键归属，而不是一个安静的长期分组 |
| 4 | `db.ts` `Room.data` → Task 的兼容转换 | `projectId: dataText(room,'projectId') \|\| null` | **该改** | 空值不再往下传：在使用点就报「这个调用缺 projectId」，别让错抛在 writeTask 深处 |
| 5 | `migrateLegacyRooms` 的坏 JSON catch | 当成空对象，只保住身份与名字 | **该留但加告警** | 不拦整库搬家是对的；但静默丢字段是数据质量事件，至少要 log 出 id |
| 6 | 读路径的空 catch（`itemsOf` / `lastItemPerBot` / 草稿 / 事件） | 坏行跳过，整表照读 | **该留** | 一行的坏数据不该让整个房间读不出来；但应计入一个计数器，别完全无声 |
| 7 | `db.ts:523` 投递 `text` 为 NULL 的老行 | 从历史里回填正文 | **该留** | 真历史债：写入侧已经补上，只剩迁移前写下的行 |
| 8 | 迁移 001–038 的历史转换（表改名 / 折 bots / 会话换存储） | 一次性搬完就退役 | **该留** | 跑过就不再重放；判据写在每条迁移的 `done()` 里 |
| 9 | nav 里 `room.type !== 'project'` 这类过滤 | 按类型分发 | **该留** | 这是类型分发，不是把错误数据藏起来 |

一句话口径：**能靠「迁移把数据修对」或「写入时报错」解决的，不要用显示层兜底去接**；
只剩「真历史债」和「读路径的坏行容错」两类可以留，且都要留痕。

## 5. 验证

- `entity-runtime`：新增 `tests/task-project.test.ts`
  - `saveTask` / `saveRoom` 缺 projectId、指向不存在的项目 → 抛错且一行都没写进去；
  - 老库（`project_id` 可空 + 孤儿行 + 悬空引用）跑完迁移 → 孤儿归 `proj:unsorted`、
    列变 NOT NULL、自检不出 `task-without-project`；
  - 收容项目已存在时不被覆盖（人可能改过名字）。
- 全量：`entity-runtime` 708 项、`apps/diy2` 191 项通过（`workbench.test` 的标题栏用例
  在 main 上本来就红，与本次无关）。
- 迁移指纹：`node scripts/gen-migration-checksums.mjs`（39 条）。

## 6. 回滚

- 数据：迁移只做「孤儿归收容项目 + 重建表」，回滚到旧版本代码时 NOT NULL 不影响读取；
  想彻底回退，`proj:unsorted` 里的任务按日志里列出的 id 重新归位即可。
- 代码：删掉 `039-task-project-required` 与 `writeTask` 的两条校验即可，无其它残留
  （`verify-migrations` 的 `task-without-project` 是只读检查）。
