# `apps/diy2` 拆分：app 只做装配（2026-12-12 · u266）

> 状态：候选。方案已定形，未开工；行数是 2026-12-12 实盘（`wc -l`）。
> 账本：#266。相关：#267（room 词汇重定位）—— 建议**先做那条的第 1 步**再搬，搬过去的代码不用再改两遍。

## 0. 问题

`apps/diy2` 24.9k 行，其中 `server/` 14.2k。而 `server/app.ts` **3477 行**是一个巨型工厂
`createDiy2App()`：从开库、装配 actor、建 flow host、挂 RPC、到 HTTP 静态资源全在里面。
其中 `handlers: Diy2Handlers = { … }` 一段就 **1316 行**（35 个域、两百多个方法）—— 那是**领域服务的实现**，
不是装配。app 变成了核心 lib：任何域改动都要在这里落一笔，任何 app 侧的调整都可能碰坏域逻辑。

## 1. 判据（「装配」到底允许有什么）

一个文件算装配，**同时**满足三条：

1. **不出现 SQL**（不 `db.prepare`、不拼查询）；
2. **不出现按业务类型的分派**（没有 `if (type === 'task') … else if (type === 'project')` 这种）；
3. 每个 handler 的正文只有三步：取参数 → 调服务 → 回结果（含错误映射）。

出现任何一条不满足 ⇒ 那段代码属于库，不属于 app。

## 2. 现状分段（`server/app.ts`，按行号）

| 段 | 行数 | 内容 | 归属 |
|---|---|---|---|
| 顶部工具 | ~300 | 日志、模型配置视图、参数取值、颜色、dev 故障注入 | 部分进 lib（模型配置）、部分留（参数取值） |
| 装配与 actor | ~570 | `actorOf` / `bootstrapRooms` / `resume` / watchdog / 派生（repo、derived） | **chat-service**（房间装配是领域行为） |
| 行派生与成员 | ~500 | `domainRowOf` / `membersOf` / `sameMembers` / `refreshRoomsOf` / 附件裁剪 | **chat-service** |
| **handlers** | **1316** | 35 个域的 RPC 实现 | **chat-service**（本次大头） |
| 进程内命令面 + 挂载 + info/close | ~90 | `run_code` 的强类型 API、RPC socket、装配汇总 | 留 app（装配） |

`server/` 其余文件（都是「机制」，不是装配）：

| 文件 | 行数 | 是什么 | 归属 |
|---|---|---|---|
| `flow.ts` | 1915 | 工作流宿主（run / 阶段 / 看门狗 / 暂停恢复） | `pkgs.ts/agent/flow` |
| `inspect.ts` | 931 | 会话/调用链巡检 | `pkgs.ts/ops/inspect` |
| `config.ts` | 539 | 数据根 / 端口 / 变体 / 环境 | 留 app（配置是进程的事） |
| `spool.ts` | 407 | 运行产物落盘（tool / job 输出） | `pkgs.ts/ops/spool` |
| `index.ts` | 406 | 进程入口（参数解析 / 启动 / 信号） | 留 app |
| `migrate-mode.ts` | 398 | 迁移模式（只跑迁移就退出） | `pkgs.ts/ops/migrate` |
| `otlp.ts` | 380 | OTLP 导出 | `pkgs.ts/ops/otlp` |
| `registry.ts` | 373 | 实例注册（多实例发现） | `pkgs.ts/ops/registry` |
| `health.ts` | 359 | 健康读数 | `pkgs.ts/ops/health` |
| `dev.ts` / `dev-chaos.ts` | ~400 | dev 启动器与故障注入 | 留 app（dev 专用） |

## 3. 目标形状

```
apps/diy2/server/
  index.ts        进程入口（参数 / 启动 / 信号）
  config.ts       数据根 / 端口 / 变体
  app.ts          装配：open store → createChatService → createFlowHost → createOps → 挂 RPC/HTTP/静态
  dev*.ts         dev 专用
pkgs.ts/agent/chat-service/   域服务实现（handlers + 房间装配 + 行派生 + 附件）
pkgs.ts/agent/flow/           工作流宿主
pkgs.ts/ops/{inspect,spool,otlp,registry,health,migrate}/
```

目标：`apps/diy2/server/app.ts` **< 400 行**，且满足 §1 的三条判据。

## 4. 顺序（每步行为不变、测试不变、单独一个 PR）

1. **app 内按域拆文件**：把 `handlers` 那 1316 行按 35 个域切成 `handlers/<domain>.ts`，`app.ts` 只留一行汇总。
   风险最低（同一个包内、只动文件边界），收益立刻可见：1316 行变成 35 个 30~80 行的文件。
   验收：`wc -l server/app.ts` 降到 ~2100；测试与 `check all` 全绿。
2. **整块搬进 `chat-service` 包**：`createChatService({ store, actorOf, flow, ops, config })` 返回 `{ handlers, actorOf, bootstrap }`。
   app 只剩注入与挂载。验收：`apps/diy2/server` 不再 import `entity-runtime` 的内部（只剩公开出口）。
3. **ops 系搬出去**（inspect / spool / otlp / registry / health / migrate）：这些都是独立机制，只依赖 store 与数据根。
4. **`flow.ts` 搬 `pkgs.ts/agent/flow`**：它已经是「库」的形状（1915 行里没有一行是 HTTP）。
5. **收尾**：`app.ts` 只剩装配；加一条守卫（`scripts/check-app-assembly.mjs`）：`apps/diy2/server/app.ts`
   里出现 `db.prepare` 或 `type ===` 的域分派即失败。

## 5. 为什么不是现在就动手（顺序理由）

- **#267 的第 1 步（协议层改名）先做**：`handlers` 里全是 `roomId` / `rooms.*`，先改名再搬，避免同一批文件改两遍。
- **第 1 步与第 2 步分开**：切文件是可 review 的纯移动（diff 里没有逻辑变化）；跨包搬运会同时改 import 路径与依赖方向，混在一起就没人敢合。
- **每一步都能单独回滚**：拆分最容易出的错是「搬的过程中顺手改语义」，所以每步只允许「移动 + 改 import」。

## 6. 不做什么

- **不按「前端 / 后端」切**：`src/` 10k 行是 UI，它的问题是组件太大（`ModelConfigView.tsx` 1560 行），
  与本文正交，另开条目。
- **不为了拆而造抽象层**：`chat-service` 的入参就是现在 app 里已有的那些依赖，不新造接口；搬过去的代码逐字不动。
