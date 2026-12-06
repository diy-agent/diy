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

## 4. 同类的「向后兼容 / 兜底」盘点（2026-12-06 合并 main 后重扫）

判据两条，缺一不可：

- **会不会把「数据错了」变成一个能正常显示的常态？** 会 → 该删。
- **它还可达吗？** 迁移之后的代码路径上永远走不到的分支 = 死兜底，留着只是让人以为还有那种情况 → 也该删。

| # | 位置 | 现在怎么兜 | 结论 | 理由 / 替代 |
|---|---|---|---|---|
| 1 | `db.ts` tasks 建表 + `writeTask` 校验 | 缺失 projectId 静默变 NULL | **已删**（本分支） | NOT NULL + 写入校验 |
| 2 | `migrateLegacyRooms` 的 `projectId \|\| null` | 老数据丢归属 → 静默 NULL | **已删**（本分支） | 归收容项目 + 逐条日志 |
| 3 | **`TaskRecord.projectId: string \| null`**（`db.ts:186`） | 类型仍允许 null，注释还写着「不做外键（项目删了任务会成为孤儿）」 | **该删（新发现）** | 与建的约束**自相矛盾**：类型说「可以没有」，库说「必须有一个」。改成 `projectId: string`，让每个调用点都按「一定存在」写 |
| 4 | **`taskToRoom` 的 `if (task.projectId !== null)`**（`db.ts:782`） | 有值才往 `data` 里放 | **该删（新发现）** | 条件恒真 = 死分支；留着等于暗示「某些任务没有 projectId」 |
| 5 | **`readTaskRow` 的 `project_id === null ? null` **（`db.ts:1419`） | 读出来可能是 null | **该删（新发现）** | 同上，null 分支不可达 |
| 6 | `roomToTask` 的 `dataText(room,'projectId') \|\| null`（`db.ts:763`） | 空串/缺失 → null 往下传 | **该改** | 在 `roomToTask` 就报错（这里知道是哪个 room），别让错抛在 `writeTask` 深处（那里只有 title，看不出是谁） |
| 7 | **`Number(row['updated_at'] ?? 0)`**（`db.ts:1426`） | 「刚迁移那一瞬可能没这列」 | **该删（新发现）** | `readTaskRow` 只在迁移跑完之后被调用（`openStore` 先 `applyMigrations` 再返回），010 早跑过了。死兜底 |
| 8 | **`sqlite_master` 查 `bots` 表**（`db.ts:1284` `readBots`、`db.ts:2065` `ensureBot`） | 「老库还没跑 028 → 返回空 / undefined」 | **该删（新发现）** | 028 在启动迁移里必跑，这两处不可达。**但 `db.ts:1823` `migrateBots` 那处该留** —— 它要区分「老 bots 表」（有 persona 列）与「028 的新 bots 表」，判据是列不是表名 |
| 9 | `nav/orphans.tsx` 整块「未归属」分组 | 没归属的任务显示在专门分组里 | **该删** | 数据层已不可能产生。它自己的注释就是自辩：「老数据丢过 projectId，以后还会有别的类型（stock / doc…）」—— 把 bug 讲成了常态 |
| 10 | **UI `LEGACY_STATUS` + 未知 status → `open`**（`model.ts:63`、`:72`） | todo/doing/done 归一，脏值静默当 open | **该删，但有前提（新发现）** | 013 搬家时已归一，实测两库只有 open/closed。**但 `writeTask` 不校验 status（只有 NOT NULL）**，脏值今天仍写得进去 —— 顺序必须是「先给 status 加写入校验 + 自检，再删这条归一」，否则删了就是崩 |
| 11 | **`verify-migrations` 的 `count()` catch → 0**（`verify-migrations.ts:131`） | 「表还不存在 → 这一项不适用」 | **该改（新发现，优先）** | 自检在 `applyMigrations` 之后跑，表一定存在 —— 这条 catch 现在只会吞掉**真错**（SQL 写错 / 表被误删），把「查不了」报成「没问题」。自检的兜底是最不该有的兜底 |
| 12 | `migrateLegacyRooms` 的坏 JSON catch | 当空对象，保住身份与名字 | **该留但加告警** | 不拦整库搬家是对的；静默丢字段要 log 出 id |
| 13 | 读路径空 catch（`itemsOf` / `lastItemPerBot` / 草稿 / 事件） | 坏行跳过，整表照读 | **该留** | 一行坏数据不该让整房读不出来；但要计数，别完全无声 |
| 14 | 投递 `text` 为 NULL 的老行（`026-delivery-text`） | 从历史回填正文 | **该留** | 真历史债：写入侧已补，只剩迁移前写下的行 |
| 15 | 两种 bot id 并存（`profileOfBot` / `bot-identities.ts` / `app.ts:1136` 回退 botId） | 成员 / author 既认 profile id 又认实例 id | **该留** | 029 换语义时**历史消息 author.id 一个字没改**，那批就是 profile id。要写清判据：只有「读历史」走这条路，新写入一律实例 id |
| 16 | `app.ts:1219` `rooms.create` 的 projectId 校验 | 内存 actor 表里查项目在不在 | **该合并** | 与 `writeTask` 的校验重复且判据不同（一处查内存、一处查库）。留 store 那一份，RPC 只负责把错翻成人话 |
| 17 | 迁移 001–038 的历史转换 | 一次性搬完就退役 | **该留** | 判据写在每条 `done()` 里 |
| 18 | `flow_backup`（ARCHIVED，仍参与构建） | 包级历史兼容 | **该留（另有归属）** | 「apps/diy-app 里还有旧接入」——等那处拆掉再退役，不在本任务范围 |

口径两句话：

1. **能靠「迁移把数据修对」或「写入时报错」解决的，不要用显示层兜底去接。**
2. **迁移之后的路径上走不到的兜底也是债** —— 它不制造错误数据，但会让人误判「还有那种情况」，下次改代码就按错的前提写。

## 5. 验证

- `entity-runtime`：新增 `tests/task-project.test.ts`
  - `saveTask` / `saveRoom` 缺 projectId、指向不存在的项目 → 抛错且一行都没写进去；
  - 老库（`project_id` 可空 + 孤儿行 + 悬空引用）跑完迁移 → 孤儿归 `proj:unsorted`、
    列变 NOT NULL、自检不出 `task-without-project`；
  - 收容项目已存在时不被覆盖（人可能改过名字）。
- 全量（2026-12-06 合并 main 后重跑）：`entity-runtime` 733 项通过 733 / 跳过 1；
  `apps/diy2` 看 `workbench.test` 的标题栏用例（在 main 上本来就红，与本次无关）。
- 迁移指纹：`node scripts/gen-migration-checksums.mjs`（39 条）。

## 6. 回滚

- 数据：迁移只做「孤儿归收容项目 + 重建表」，回滚到旧版本代码时 NOT NULL 不影响读取；
  想彻底回退，`proj:unsorted` 里的任务按日志里列出的 id 重新归位即可。
- 代码：删掉 `039-task-project-required` 与 `writeTask` 的两条校验即可，无其它残留
  （`verify-migrations` 的 `task-without-project` 是只读检查）。
