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
3. **迁移 `task-project-required`**（原编号 039，合并 main 后让位成 **060** —— main 已占走 039～059）：SQLite 改不了列约束，所以重建表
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
| 3 | **`TaskRecord.projectId: string \| null`**（`db.ts:186`） | 类型仍允许 null，注释还写着「不做外键（项目删了任务会成为孤儿）」 | **已删（2026-12-06）** | 与建的约束**自相矛盾**：类型说「可以没有」，库说「必须有一个」。改成 `projectId: string`，让每个调用点都按「一定存在」写 |
| 4 | **`taskToRoom` 的 `if (task.projectId !== null)`**（`db.ts:782`） | 有值才往 `data` 里放 | **已删（2026-12-06）** | 条件恒真 = 死分支；留着等于暗示「某些任务没有 projectId」 |
| 5 | **`readTaskRow` 的 `project_id === null ? null` **（`db.ts:1419`） | 读出来可能是 null | **已删（2026-12-06）** | 同上，null 分支不可达 |
| 6 | `roomToTask` 的 `dataText(room,'projectId') \|\| null`（`db.ts:763`） | 空串/缺失 → null 往下传 | **已改（2026-12-06）** | 在 `roomToTask` 就报错（这里知道是哪个 room），别让错抛在 `writeTask` 深处（那里只有 title，看不出是谁） |
| 7 | **`Number(row['updated_at'] ?? 0)`**（`db.ts:1426`） | 「刚迁移那一瞬可能没这列」 | **已删（2026-12-06）** | `readTaskRow` 只在迁移跑完之后被调用（`openStore` 先 `applyMigrations` 再返回），010 早跑过了。死兜底 |
| 8 | **`sqlite_master` 查 `bots` 表**（`db.ts:1284` `readBots`、`db.ts:2065` `ensureBot`） | 「老库还没跑 028 → 返回空 / undefined」 | **已删（2026-12-06）** | 028 在启动迁移里必跑，这两处不可达。**但 `db.ts:1823` `migrateBots` 那处该留** —— 它要区分「老 bots 表」（有 persona 列）与「028 的新 bots 表」，判据是列不是表名 |
| 9 | `nav/orphans.tsx` 整块「未归属」分组 | 没归属的任务显示在专门分组里 | **决定作废（2026-12-07）：取 main 版，不删** | 本分支 12-06 删过它（理由：数据层已不可能产生无归属任务）。合并 main 时发现 main（db7ae296 / 9d2e0cce）已把这块改造成「**父容器没被画出来的工作流 room 的入口**」—— 与任务归属无关，删掉就是丢功能（46 的 4 个 run 全掉进那个分组）。注：它自己的老注释「老数据丢过 projectId，以后还会有别的类型」确实是把 bug 讲成常态，那段话跟着 main 版一起改了 |
| 10 | **UI `LEGACY_STATUS` + 未知 status → `open`**（`model.ts:63`、`:72`） | todo/doing/done 归一，脏值静默当 open | **已删（2026-12-06，前提已备：写入校验 + 迁移 061（原 040）+ CHECK + 自检）** | 013 搬家时已归一，实测两库只有 open/closed。**但 `writeTask` 不校验 status（只有 NOT NULL）**，脏值今天仍写得进去 —— 顺序必须是「先给 status 加写入校验 + 自检，再删这条归一」，否则删了就是崩 |
| 11 | **`verify-migrations` 的 `count()` catch → 0**（`verify-migrations.ts:131`） | 「表还不存在 → 这一项不适用」 | **已改（2026-12-06）** | 自检在 `applyMigrations` 之后跑，表一定存在 —— 这条 catch 现在只会吞掉**真错**（SQL 写错 / 表被误删），把「查不了」报成「没问题」。自检的兜底是最不该有的兜底 |
| 12 | `migrateLegacyRooms` 的坏 JSON catch | 当空对象，保住身份与名字 | **该留但加告警** | 不拦整库搬家是对的；静默丢字段要 log 出 id |
| 13 | 读路径空 catch（`itemsOf` / `lastItemPerBot` / 草稿 / 事件） | 坏行跳过，整表照读 | **该留** | 一行坏数据不该让整房读不出来；但要计数，别完全无声 |
| 14 | 投递 `text` 为 NULL 的老行（`026-delivery-text`） | 从历史回填正文 | **该留** | 真历史债：写入侧已补，只剩迁移前写下的行 |
| 15 | 两种 bot id 并存（`profileOfBot` / `bot-identities.ts` / `app.ts:1136` 回退 botId） | 成员 / author 既认 profile id 又认实例 id | **该留** | 029 换语义时**历史消息 author.id 一个字没改**，那批就是 profile id。要写清判据：只有「读历史」走这条路，新写入一律实例 id |
| 16 | `app.ts:1219` `rooms.create` 的 projectId 校验 | 内存 actor 表里查项目在不在 | **已合并（2026-12-06，改成查库）** | 与 `writeTask` 的校验重复且判据不同（一处查内存、一处查库）。留 store 那一份，RPC 只负责把错翻成人话 |
| 17 | 迁移 001–038 的历史转换 | 一次性搬完就退役 | **该留** | 判据写在每条 `done()` 里 |
| 18 | `flow_backup`（ARCHIVED，仍参与构建） | 包级历史兼容 | **该留（另有归属）** | 「apps/diy-app 里还有旧接入」——等那处拆掉再退役，不在本任务范围 |

口径两句话：

1. **能靠「迁移把数据修对」或「写入时报错」解决的，不要用显示层兜底去接。**
2. **迁移之后的路径上走不到的兜底也是债** —— 它不制造错误数据，但会让人误判「还有那种情况」，下次改代码就按错的前提写。

## 5. 验证（2026-12-06 全部重跑）

- `entity-runtime`：新增 `tests/task-project.test.ts`
  - `saveTask` / `saveRoom` 缺 projectId、指向不存在的项目 → 抛错且一行都没写进去；
  - 老库（`project_id` 可空 + 孤儿行 + 悬空引用）跑完迁移 → 孤儿归 `proj:unsorted`、
    列变 NOT NULL、自检不出 `task-without-project`；
  - 收容项目已存在时不被覆盖（人可能改过名字）。
- 全量（2026-12-06 合并 main 后重跑）：`entity-runtime` 733 项通过 733 / 跳过 1；
  `apps/diy2` 看 `workbench.test` 的标题栏用例（在 main 上本来就红，与本次无关）。
- 迁移指纹：`node scripts/gen-migration-checksums.mjs`（40 条）。
- 新增 6 项用例钉住这次的清理：`task-project.test.ts` 里「status 只认两态」（写入被拒 /
  绕过 writeTask 的直连 SQL 被 CHECK 拒 / 老库三态由 040 归一）、`verify-migrations.test.ts`
  里「自检查不了 = error 而不是静默通过」。

### 生产库副本演练（`scripts/verify-migration-prod.mts`）

拿真库副本跑完整迁移，不在生产数据上动手；跑完核对源库哈希未变。

| 场景 | 起点版本 | 跑了什么 | 结果 |
|---|---|---|---|
| `~/.diy2`（prod 主库） | 38 条 | 039 收容 + 040 状态归一（2 条）（2026-12-07 重跑时已是 59 条 → 60/61 两条） | ✅ 63 任务全有归属、状态全两态、自检只剩已知 `orphan-entity-items×5`（warn）、源库未改 |
| `migration/archive/...bak-20261129`（老备份） | 27 条 | 13 条（折 bots / 会话换存储 / 会话改名 43 个文件 / 投递改收件人 1703 行 / 039 / 040 …） | ✅ 712ms 走完，46 任务、52 bots，最后两态与归属都干净 |
| 人造孤儿（在备份副本上把 4 条改成无归属/悬空 + 2 条改成 todo/wip） | 27 条 | 同老备份 | ✅ 4 条落「未归属（待认领）」并逐条打日志、`wip` 认不出→open 有日志 |

跑法：
`npx tsx scripts/verify-migration-prod.mts --db <库路径> [--label 名字] [--keep]`
（`--keep` 保留副本以便手查；不带就删临时目录）

## 6. 回滚

- 数据：迁移只做「孤儿归收容项目 + 重建表」，回滚到旧版本代码时 NOT NULL 不影响读取；
  想彻底回退，`proj:unsorted` 里的任务按日志里列出的 id 重新归位即可。
- 代码：删掉 `060-task-project-required`（原 039）与 `writeTask` 的两条校验即可，无其它残留
  （`verify-migrations` 的 `task-without-project` 是只读检查）。

## 7. PR 前自查（2026-12-07，合并 origin/main 之后）

合并的是 `d69ec877`（main 领先 252 个提交）。冲突 7 处，另有两处必须跟着改：

| 事 | 结论 | 判据是跑出来的还是读出来的 |
|---|---|---|
| 迁移编号 | 039/040 让位成 **060/061**（main 已用到 059），`checksums.generated.ts` / `index-list.ts` 一并重建 | 读：`pkgs.ts/core/migration/src/` 实际文件名 |
| 重建表会不会丢 main 新加的列 | **不会**。prod 库 `tasks` 实际列 = `id/number/title/summary/body/project_id/workspace/status/closed_at/created_at/updated_at/pinned_at`，与 060 建表的 12 列逐列一致（顺序不同无妨，`INSERT … SELECT` 按列名） | 跑：只读打开 `~/.diy2/diy2.db` 取 `PRAGMA table_info(tasks)` |
| 重编号后升级路径 | **通**。prod 副本（59 条 → 61 条）跑完 060 + 061：64 任务全有归属、状态全两态、收容项目里 0 条、自检只剩已知 `orphan-entity-items×5`（warn）、源库哈希未变 | 跑：`npx tsx scripts/verify-migration-prod.mts` |
| `nav/orphans.tsx` 删还是留 | **留 main 版**。main（db7ae296 / 9d2e0cce）已把它从「无归属任务兜底」改造成「父容器没被画出来的工作流 room 的入口」，与本任务的归属约束无关；本分支原来的「删掉」决定作废 | 读：`nav/orphans.tsx` 顶注 + 46 的 4 个 run 真机实测记录 |
| 删掉的兜底有没有伤到 main 新增路径 | 没伤。留下的两处 `sqlite_master` 探表（`migrateJournal` 探 `journal_entries`、`migrateBots` 探 `bots` 的 `persona` 列）判的是「**老表还在不在 / 是不是老形状**」，不是「迁移跑没跑」，属于历史搬家必须的判据 | 读：`db.ts` 两处上下文 |
| main 新写的造任务路径 | 撞上了新约束：`apps/diy2/tests/flow-api.test.ts` 的 `makeFlow` 原来 `projectId: null`，已挂到它自己建的 `proj:1` | 跑：apps/diy2 用例先红后绿 |
| 新增测试拦不拦得住回退 | 拦得住：`task-project.test.ts` 钉了「缺 projectId 抛错且一行没写」「指向不存在的项目抛错」「Room.data 那条路同样拦」「CHECK 直连 SQL 也写不进脏值」「老库三态由 061 归一」 | 读 + 跑 |

全量验证：`entity-runtime` 848 passed / 1 skipped；`apps/diy2` 288 passed（33 文件）；`entity-chat` 279 passed，
**1 项存量红**（`tests/rerender.test.tsx` 的「换高亮只碰两行」期望 `probe:current:proj:diy` 重渲 1 次、实际 0 次 —— 主仓 main 上同一条也红，与本任务无关）；`./sha.sh check all` 通过（0 error）。

**结论：可以开 PR。** 唯一「先改」的事已经在本分支改完（`makeFlow` 的 projectId）。
