# 上下文结构化 yaml（信封）实现体检报告（2026-12-09 · ##74 u1）

> 状态：候选（数据都是实测；随 u3/u6/u7 落地更新到 2026-12-11；合入 main 后转定稿）。
> 结论一句话：**机制没废、主机真在用；但只接了半套** —— help 段与 self 已于本次补齐，其余缺口按下表能直接照着改。

## 1. 现状：真发出去的是什么

一次模型请求 = `system` + `tools` + `messages`。信封只落在 `system` 与 `messages` 的 `user` 里：

| 段 | 内容 | 谁来搭 |
|---|---|---|
| `system` | 手写前缀（身份 / persona / 输出约定）+ `help:`（结构说明）+ `vars:`（全量变量树） | `agent.ts::instructionsOf()` 拼前缀；`context/src/session.ts::createContextSession().open()` 出信封 |
| `user` | `vars:`（增量）→ `notify:` → `chat:` | `session.ts::step()`（`delivery.ts::buildDelivery` 分桶） |

关键代码位置（改任何一处都要先读这三份）：

- `pkgs.ts/agent/context/src/session.ts` —— 门面：`open()` 出段首快照，`step()` 只算增量，`commit()` 推进游标。**段内 system 逐字不变**由它保证。
- `pkgs.ts/agent/context/src/delivery.ts` —— `PLACE_CANDIDATES`（**30 条**原子单元，path + reason + `changelog?`）+ `buildDelivery`（按 place 切桶、hash 去重）。
- `pkgs.ts/agent/entity-runtime/src/system-context.ts` —— diy2 侧的 12 个 provider（`roomProviders`）与 `createRoomContext`。

### 数字口径（2026-12-11 实测，探针见 §4）

- 候选原子单元 **30**（`PLACE_CANDIDATES.length`）。
- diy2 任务房真发 **23**：11 个非 task 顶层（diy / cwd / chain / skills / kb / docs / room.members / dirs / journal / units / self）+ task 展开的 12 个（9 个头字段 + uri + dir + body）。
- project 房 **7 个 vars 顶层键**（diy / cwd / chain / skills / kb / docs / dirs）+ room/journal/units/self（有成员/有账本/有会话时出现）。
- system 体量：task 房 46.5 KB（help 12.7 KB、docs 12.5 KB、chain 12.0 KB）。

## 2. 已修（本次落地，均在分支 `74-envelope-help`）

| 项 | 修了什么 | 证据 |
|---|---|---|
| **help 段空壳**（u3，`7d324020`） | provider 没声明 help 时按 schema 补；只补本宿主真有的 key；help 算一次锁住 | help 2828 → 12709 B；剥掉 help 后 vars 段 sha256 两边一致（`/tmp` 探针跑 main vs worktree） |
| **self 进 vars**（u7，`f569c19c`） | `self-value.ts` 纯函数 + `session.ts::selfValue()` 取数；`room.ts` 用 `get()` 延迟 ⇒ 只走 user 增量 | 真 lab 第二轮 system hash 不变、messages 97 → 516 B；模型逐字复述 `used=19852` |
| **结构梳理稿**（u6，`178c9407`） | `docs/demo/2026-12-09-vars-map.html`：已支持 / 缺席 / 待嵌入三段，逐条带数据源与频率 | 与 `PLACE_CANDIDATES`(30)、`roomProviders`(12) 逐条对过 |

## 3. 未接入（按「代价低 → 高」排，每项可独立上线、独立验）

| # | 缺口 | 现状（代码事实） | 落点与改动 | 验证 |
|---|---|---|---|---|
| 1 | `room.recent` | `system-context.ts::roomProvider()` **只投 members**，没有近期发言 | `roomProvider` 里加第二个 key `recent`（数据源 = 房间 log 的 `since(seq)`；水位用已有的 `logSeqs[roomId]`）。两个原子单元别合成一个 | 发两条消息后 `ctx.step().user` 含 `room.recent`；改成员只发 members 一条 |
| 2 | `reqlog` | diy2 无流量日志文件；请求摘要已在会话 `.jsonl` 的 `request` 记录里（u142） | `roomProviders` 加 `reqlogProvider`：值只给「日志路径 + `chat.requests` RPC 名」，**别照抄 diy-app 的 network 路径** | system 的 vars 出现 reqlog；模型能据此定位「上一步发了什么」 |
| 3 | `persona / identity / rules / guard` | `agent.ts::instructionsOf()` 把 persona **手拼进 system 前缀**，与信封无关；diy2 没有模版节 | 两条路：① `instructionsOf` 去掉 persona 段，`roomProviders` 加 `identityProvider`（值 = 人物名 + 行为指令）；② 接 `@diy-agent/template` 渲染三节（要搬模版目录） | 改 persona 后 `ctx.system` 不变、`step().user` 含 `identity` |
| 4 | `jobs` | 起停时只有 `notify: job-done` 插话，中途不知道几个在跑 | `roomProviders` 加 `jobsProvider`，数据源 `pkgs.ts/agent/jobs/src/run-registry.ts::RunRegistry.list()` | 起一个后台 job 后，下一步增量出现 `jobs: [{run, state, elapsedMs}]` |
| 5 | `asks` | ask 不阻塞，人没答时下一轮模型不知道自己问过什么 | 加 `asksProvider`，数据源 `pendingAskRequests()`（带 askId） | 提一个 ask 后下一轮增量出现 `asks`；答完消失（`path: null`） |
| 6 | `artifacts` | `store.listArtifacts(roomId, unit?)` 已有，工具能挂，变量树没有 | 加 `artifactsProvider`（**必须带 status/live·gone** —— 那是「地址换没换」的判据） | 挂一个产物后增量出现 `artifacts`；`work_artifact status=gone` 后状态跟着变 |
| 7 | `flow`（工作流 run 状态） | `apps/diy2/server/flow.ts::flowRoomData(run)` 已算好，只是没人投 | 在 flow 房里加 `flow` 单元（runId/title/status/stage/round/acceptance） | flow 房 system 里出现 `flow`；阶段推进只发一条增量 |
| 8 | `steps / changelog` | `PLACE_CANDIDATES` 有 `changelog: false` 这个开关（self 在用），但没有「变更历史」消费者 | 给 `delivery.ts` 加 `changelogOf(delta)`（已能算出 paths）；`session.ts::commit` 处落一条 | 改 task.title 后能读到「谁改了什么」，self 的高频变化不进去（已有判据） |
| 9 | 上下文树页（UI） | diy2 只有 `chat.requests` 的摘要（u142），没有可点的树 | `apps/diy2` UI 加一页，数据源 `chat.requests` + 会话 `.jsonl` 的 `request.segments` | 打开页面能看到每轮每请求的段与字节 |

**不要做**：`facts`（项目级 yaml 事实库 2026-11-19 已退役，留 schema 只是契约兼容）、`project`（`dirs.project` 已经覆盖，再从 `data.project` 反查是重复数据）。

## 4. 怎么验（三条路，按成本排）

1. **单测**（秒级）：`pkgs.ts/agent/context/tests/session.test.ts`（信封不变式）、`pkgs.ts/agent/entity-runtime/tests/system-context.test.ts`（diy2 真 schema 的 provider 拼装，24 条）。
2. **探针**（不落仓，写 `/tmp`）：用 `createRoomContext({spec, cwd, skillsRoot, home, deviceHome})` 真装配一次，`ctx.open().system` 里数 vars 顶层键、剥 help 后比 hash（本报告 §1 的数字就是这么来的）。
3. **lab**（真模型）：`./sha.sh seed`（种示例房间）→ `./sha.sh lab --app diy2` → `diy2.chat.chat` 发消息（RPC 前缀是 `diy2.`，ws 路径 `/rpc`）→ 看 `run/diy2/lab/sessions/<bot>.jsonl` 的 `request` 记录。**注意**：机器负载高时 dev watch 会重启，长跑验收要挑空闲时段。

## 5. 已知坑

- `helpsOf()` 返回的是**空对象**不是 nullish —— 所以 `helps ?? describeSchema(...)` 这种写法天然失效（u3 的根因）。
- 量单元字节必须传 `dirs`（`dirsOfRoom(spec)`），否则量出来偏小（本房间真值 153 B，不传只有 43 B）。
- `system` 里出现变量名不一定是「投了这一节」——help 段**必然**写着所有键名（单测要先剥 help 再判）。
