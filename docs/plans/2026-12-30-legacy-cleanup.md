# 遗留清理与迁移安全（Work #254 方案落地 · u5 / Work #256 · 2026-12-30）

> 状态：定稿（Work #256 u5）· 迁移 159（`legacy-cleanup`）
> 前置：u1 C 租约/委派（154）· u2 B1 账号 id（155）· u3 A agent_bots（156）· u4 命名去遗留（157）

## 0. 结论先行

| 议题 | prod 现状（2026-12-30 只读核对） | 结论 |
| --- | --- | --- |
| `work_links` + `links.*` RPC + blocks 环校验 | 表 **0 行**；RPC 客户端只有 `chat-transport-rpc` 一处方法，UI 0 消费者（只有 `apps/diy/tests/rpc.test.ts` 调它）；blocks 环校验只被 `store.link()` 用 | **删**：DROP TABLE、删 RPC 域（protocol / server bind / SDK / 测试）、删 `store.link/unlink/linksOf` + `blocksReaches`（环校验） |
| pin | `work_works.pinned_at` 非空 **0 行**；UI 仍活着，但它写 `chats.update` 的 `data.pinnedAt`，而 `listChats()` 的 `projectToChat()` 根本不投影 `pinnedAt` ⇒ 侧栏置顶区永远空（死功能） | **全下线**：列、记录字段、RPC 回包、UI（侧栏置顶块 / 行尾 pin 按钮 / 排序过滤）、客户端动作 |
| `chat_focus_work` 表 | **2 行**（u80 去聚焦后 0 代码读写，只剩 150 / 153 迁移脚本提到） | 先导出 2 行 JSON 快照（§2.3）→ DROP TABLE |
| `work_items.assignee_bot_id` | 2849 行中 **2759 非空**，且 **100% 命中该 work 的某个租约的 `worker_bot_id`**（全为 `released`）；u78 租约改 Work 级后**已停写**（全仓只有读投影） | 语义 = 执行锁的冗余快照（**不是**逻辑责任人；逻辑归属看 `work_works.owner_bot_id`）；无消费者 → 删投影 + DROP COLUMN |

## 1. 现状盘点（prod 只读 + 代码）

### 1.1 数据（`sqlite3 -readonly ~/.diy/diy.db`）

| 查询 | 结果 |
| --- | --- |
| `SELECT COUNT(*) FROM work_links` | 0（无 `delegates` / `blocks` / `related` 任何行） |
| `SELECT COUNT(*) FROM chat_focus_work` | 2 |
| `SELECT COUNT(*) FROM work_works WHERE pinned_at IS NOT NULL` | 0 |
| `SELECT COUNT(*) FROM work_items WHERE assignee_bot_id IS NOT NULL` | 2759 / 2849 |
| assignee 命中租约 `worker_bot_id` | 2759 / 2759（未命中 0）；命中租约状态全 `released` |
| `work_worker_leases` | 295 行（1 active） |

两张 `chat_focus_work` 行（导出存档，§2.3 原文）：

```json
[
  { "chat_id": "01a249a4-9480-776c-b18c-1e4e9e3960fc", "work_id": "01a2bca4-be62-76a0-816d-693ed0215e25", "at": 1798504964975 },
  { "chat_id": "01a29763-58e0-7a0e-a590-e147e516467c", "work_id": "01a2b1aa-37c7-74fb-b834-0c7f7cb0d376", "at": 1798504626197 }
]
```

两个 focus 指向的 Work 是否还在（核对用 `works.get` 或 `SELECT id FROM work_works`）——不在也不影响：表本来就没有读端。

### 1.2 代码引用面（main = f375d5292，u4 之后）

**work_links / links.\***

| 位置 | 是什么 |
| --- | --- |
| `pkgs.ts/agent/entity-runtime/src/db.ts` | 建表在迁移 093（`entities` 退役时重建）；读：`blocksReaches`（2090）、`linksOf`（3701）；写：`link` / `unlink`（3442–3465）；删房间级联 `DELETE FROM work_links`（3371） |
| `pkgs.ts/agent/entity-runtime/src/db.ts` 类型 | `EntityLink` / `LinkSets` / `Store.link/unlink/linksOf` 接口（324–333、698–702） |
| `pkgs.ts/agent/entity-runtime/src/id.ts` | `isLinkKind`（110）—— 只有 db.link 用 |
| `pkgs.ts/agent/protocol/src/api.ts` | `linksApi` group（788）+ 三行描述（1398–1400）+ 域摘要（1482）+ `links: linksApi`（2341） |
| `apps/diy/server/app.ts` | `links: { list / add / remove }` bind（6253–6271）：`linksOf` 还会补 label / type |
| `pkgs.ts/ui/chat-transport-rpc/src/index.ts` | typed client `links.{list,add,remove}`（906–911）—— **UI 无消费者** |
| 测试 | `apps/diy/tests/rpc.test.ts`（links 增删 RPC）；`migration.test.ts` / `db.test.ts` 的期望表清单（116 改名后的表名）；`legacy-work-migrate.test.ts` 的 `work_links` 断言 |

**pin（两套，都死/半死）**

| 位置 | 是什么 |
| --- | --- |
| `work_works.pinned_at` 列（023 建，153 清值） | `pkgs.ts/agent/work/src/store.ts`：`WorkRecord.pinnedAt`（453）、`readWorkRow`（555）、`sameWorkContent`（590）、`writeWork` 写列（627、652/664） |
| `db.ts` | `chatToWork` 读 `chat.data.pinnedAt`（1145 / 1156）；老库搬家写 `pinnedAt`（2380） |
| `apps/diy/server/app.ts` | `workRowOf` 回包带 `pinnedAt`（2419）；`updateWorkDomain` 收 `data.pinnedAt`（2458）；`closeWork` / `works.accept` 写 `pinnedAt: null`（1710、4606）；`works.create` 写 `pinnedAt: null`（4447） |
| `pkgs.ts/agent/protocol/src/types.ts` | `ChatView.pinnedAt`（91） |
| UI | `pkgs.ts/ui/entity-chat/src/model.ts`：`pinnedAtOf` / `isPinned` / `pinnedWorksOf` / `pinnedRoomsOf`、`visibleInProjectTree` 里的 `!isPinned` 过滤（297）；`nav/pinned.tsx`（侧栏「置顶」块）；`nav/projects.tsx`（`!isPinned` 过滤 437）；`components/ChatRow.tsx`（pin 按钮 178 / 405–412）；`store.tsx`：`setPinned`（1519）、`setChatStatus` 清 `pinnedAt`（1504）；`index.ts` 导出 `pinnedRoomsOf`；`tests/pin.test.ts`、`tests/sidebar.test.tsx` |
| 测试 / 夹具 | `execution-retention.test.ts`、`task-project.test.ts`、`db.test.ts`（置顶断言）、`legacy-work-migrate.test.ts`（pinned_at 清空断言） |

**chat_focus_work**

| 位置 | 是什么 |
| --- | --- |
| `pkgs.ts/core/migration/src/150-task-bot-convergence.ts` | 建表 + 索引（历史迁移，**不改**） |
| `pkgs.ts/core/migration/src/153-legacy-work-migrate.ts` | 搬迁时改 `work_id`（历史迁移，**不改**；表不存在时已有 `hasTable` 守卫） |
| `tests/task-bot-convergence.test.ts` | 断言 Store 没有聚焦读写口（保留） |

**assignee_bot_id**

| 位置 | 是什么 |
| --- | --- |
| `pkgs.ts/agent/work/src/store.ts` | `WorkItemRecord.assigneeBotId`（126 / 143 / 199–202 / 311）—— 投影自 `work_items.assignee_bot_id`；**写入路径已不写这一列** |
| `pkgs.ts/agent/work/src/leases.ts` | `WorkerLeaseWriteResult.assigneeBotId`（54 / 467）—— 写交付回执里带它 |
| `pkgs.ts/agent/entity-runtime/src/db.ts:643` | 注释提到的旧双写（代码已无） |
| 测试 | `worker-leases.test.ts:424` 断言列存在；`legacy-work-migrate.test.ts` 多处断言回填值 |

## 2. 逐项判定与理由

### 2.1 work_links 表 + `links.*` RPC + blocks 环校验 → **删**

- 生产 0 行；无 UI 消费者（typed client 有方法但没人调，`ChatRow` / `entity-chat` 全仓无 `links` 调用）。
- `links.*` 的语义（实体之间 related/blocks/duplicate 引用）在 093 删 `entities` 后已无处挂身份；今日是「实体内关系图」的残骸。
- 环校验 `blocksReaches` 只在 `store.link()` 里用 —— `link()` 删了，校验跟着删。
- 保留 `entity_links` 的其余符号？`EntityLink` / `LinkSets` 只有 links 用 → 一起删。

### 2.2 pin → **全下线**

- **Work pin** 早已退场（u43 / 153 清空、`pinned_at` 0 行），只剩列 + 投影 + 回包字段。
- **房 pin**（`data.pinnedAt`）现在是个死功能：`chats.update` 对 project 走 `actor.update`，而 `listChats()` 投影的 `projectToChat()` 压根不读 `pinnedAt` ⇒ 就算写进 bot 的 data，侧栏「置顶」区也永远空。留着只是骗人的按钮。
- 用户 12-29 已拍板「pin 下线（pinned_at + UI/排序/API 删）」。
- 删除面：列（迁移 159 `DROP COLUMN`）· `WorkRecord.pinnedAt` 及其比较/写入 · `workRowOf` 回包 · `updateWorkDomain` 的 `pinnedAt` 分支 · `ChatView.pinnedAt` · UI 侧栏置顶块（`nav/pinned.tsx` + `NAV_SOURCES` 注册）· `pinnedAtOf/isPinned/pinnedWorksOf/pinnedRoomsOf` · `visibleInProjectTree` 的 `!isPinned` · `ChatRow` pin 按钮 · `store.setPinned` · `setChatStatus` 的 `pinnedAt: null` · `ChatRow`/`projects.tsx` 里的 pin 判断。**不新增兼容 shim**：`chats.update` 的 `data.pinnedAt` 以后被忽略（静默丢弃，无报错）。

### 2.3 chat_focus_work → **先导出，再 DROP**

- 2 行 JSON 见 §1.1（存档进本方案文档 + PR 描述原样；数据量小且无读端）。
- 迁移只剩 `DROP TABLE`（索引随表删；`150`/`153` 的建表与搬迁代码保留不动 —— 历史迁移不改）。

### 2.4 assignee_bot_id → **删（语义 = 执行锁的冗余快照）**

- **语义澄清**：`docs/plans/2026-12-27-worker-lease.md` 写明「NULL = 未指派，= active 租约的 `worker_bot_id`」—— 它是**执行锁的冗余列**，不是逻辑责任人（逻辑责任人看 `work_works.owner_bot_id`）。u78 租约改 Work 级后停写，值冻结在 u42–u78 那批。
- **数据比对**：2759 非空行 100% 等于该 work 某张租约的 `worker_bot_id`（全 released）→ **无信息损失**，不需要停写/双写/兼容期（停写已发生）。
- **消费者**：全仓仅 2 处读投影（`WorkItemRecord.assigneeBotId`、`WorkerLeaseWriteResult.assigneeBotId`），无 UI / RPC / 工具 / 断言消费者 → 直接删字段 + `DROP COLUMN`。

## 3. 迁移 159（`legacy-cleanup`）步骤

幂等：每一步存在才做；`done()` 要求四项终态都成立。

1. `DROP TABLE IF EXISTS work_links`（索引 `work_links_to` 随表删）。
2. `DROP TABLE IF EXISTS chat_focus_work`（索引 `chat_focus_work_work` 随表删）。
3. `work_works`：有 `pinned_at` 列 → `ALTER TABLE work_works DROP COLUMN pinned_at`（SQLite ≥3.35，同 151 做法）。
4. `work_items`：有 `assignee_bot_id` 列 → `ALTER TABLE work_items DROP COLUMN assignee_bot_id`。
5. 迁移内安全自检（`PRAGMA foreign_key_check` / `PRAGMA integrity_check`）：由迁移器外层统一做（见 §5）+ 迁移 log 记录四步计数（要删的行数 / 列非空数）。
6. 历史 001–158 迁移文件与 checksum 不改（158 = `turn-request-started-at`，已随 #1386 合入）；`scripts/gen-migration-checksums.mjs` 重跑只新增 159 一条。

`done(rt)`：`work_links` 不存在 && `chat_focus_work` 不存在 && `work_works` 无 `pinned_at` && `work_items` 无 `assignee_bot_id`。

## 4. 备份 / 回滚

- 迁移前：`./sha.sh migrate verify`（prod 副本演练）自带克隆；正式上线前用户重启前按惯例备份 `~/.diy/diy.db`。
- 被删数据快照：
  - `chat_focus_work` 2 行 JSON（§1.1 原文，存档本方案 + PR）。
  - `work_links` 0 行（空）。
  - `pinned_at` 0 非空行（空）。
  - `assignee_bot_id` 2759 行 = 租约 `worker_bot_id` 的冗余（同 work 的 `work_worker_leases` 行仍在，可随时回推）。
- 回滚：`DROP TABLE` / `DROP COLUMN` 不可逆 → 只能靠库备份；所以演练必须在副本上跑通再上线（`./sha.sh migrate verify`）。

## 5. 验证

1. `./sha.sh build-pkgs` + `./sha.sh check all` EXIT 0。
2. 新迁移单测（`pkgs.ts/agent/entity-runtime/tests/legacy-cleanup-migration.test.ts`）：
   - 造一个含四样的 157 库（work_links 行 / chat_focus_work 行 / pinned_at 值 / assignee_bot_id 值）→ 迁移后四样没了，其余表行数不变；
   - 幂等：再开一次不重跑、不报错；
   - `done()` 判据：157 库为 false、迁移后为 true。
3. 受影响单测：`migration.test.ts` / `db.test.ts` / `legacy-work-migrate.test.ts` / `worker-leases.test.ts` / `task-bot-convergence.test.ts` / `execution-retention.test.ts` / `task-project.test.ts` / `rpc.test.ts` / UI `pin.test.ts` 删 / `sidebar.test.tsx`（去掉 pinned 块断言）。
4. prod 副本迁移 verify：`npx tsx scripts/verify-migration-prod.mts`（u4 经验：拷贝库为**静默副本**，别对活进程并发写的 `~/.diy/diy.db` 直连）→ 158→159 通过（或 157→159），迁移前后行数对照。
5. 迁移安全：`PRAGMA foreign_key_check` 空、`PRAGMA integrity_check` ok、各表行数核对（`work_items` 2849、`work_works` N、`work_worker_leases` 295 不变）、索引核对（`work_items_number` / `work_items_work` / `work_works_project` 在，`work_links_to` / `chat_focus_work_work` 没了）。
6. 消费者扫描：`rg -n "work_links|links\.(list|add|remove)|chat_focus_work|pinned_at|assignee_bot_id|pinnedAt" pkgs.ts apps`（排除历史迁移 001–157）→ 只剩迁移文件与注释。

## 6. 落实清单（文件面）

- 迁移：`pkgs.ts/core/migration/src/159-legacy-cleanup.ts`、`index-list.ts`、`checksums.generated.ts`（重生成）。
- entity-runtime：`db.ts`（删 work_links 读写 / `blocksReaches` / `link/unlink/linksOf` 接口与实现 / `EntityLink` `LinkSets`；`chatToWork` 去 `pinnedAt`；删房间级联去 `DELETE FROM work_links`；2380 老库搬家去 `pinnedAt`）、`id.ts`（`isLinkKind`）。
- work 包：`store.ts`（`WorkRecord.pinnedAt` 全链、`WorkItemRecord.assigneeBotId`、写列清单）、`leases.ts`（`assigneeBotId` 字段与投影）。
- protocol：`api.ts`（`linksApi` / 描述 / 域摘要 / group 挂载）、`types.ts`（`ChatView.pinnedAt`）。
- server：`apps/diy/server/app.ts`（links bind 整块、`workRowOf` / `updateWorkDomain` / `closeWork` / `works.accept` / `works.create` 的 `pinnedAt`）。
- SDK：`pkgs.ts/ui/chat-transport-rpc/src/index.ts`（删 `links`）。
- UI：`entity-chat` 的 `model.ts` / `store.tsx` / `components/ChatRow.tsx` / `nav/pinned.tsx`（删文件）/ `nav/index.ts` / `nav/projects.tsx` / `index.ts`。
- 测试：新增迁移单测 + 改上面列的受影响测试。
