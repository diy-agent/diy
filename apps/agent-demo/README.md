# @diy-agent/agent-demo —— agent 轻量化组件的最小 demo

只依赖 5 个 agent api 包（`@diy-agent/agent-protocol` / `agent-runtime` / `agent-client` / `agent-ui` /
`agent-ui-shadcn`），外加可选渲染扩展 `@diy-agent/a2ui`（注册 a2ui / mermaid 围栏渲染器）；不依赖 diy2 的任何域包
（task / unit / 账本）与 sqlite：

- `server.ts`：`createAgentService`（runtime + handler 一把装配）+ `createSafeAgent`（安全模式：内存 store、
  无 sqlite、宿主注入工具）
  - handler 路由：`GET /api/agent/snapshot?threadId=`、`POST /api/agent/command` → NDJSON 流
  - node:http 挂载：`createNodeHandler`（`@diy-agent/agent-runtime`）—— WHATWG handler ↔ node `IncomingMessage`/
    `ServerResponse` 适配（流式写回 + 背压；client 断开 → abort `Request.signal` + cancel reader → 退订 → abort run）；
    demo 自己的域校验（threadId 前缀 / agentId 一致 / body JSON）留在 WHATWG 层，不进适配器
  - 两个 agent：`default`（演示助手）/ `reviewer`（审阅助手）—— 各自定义身份 / 工作目录 / 工具
  - 工作目录（按 agent 隔离）：`DEMO_WORKDIR`（缺省 `run/agent-demo/workspace`）/
    `DEMO_WORKDIR_REVIEWER`（缺省 `run/agent-demo/workspace-reviewer`）
  - 线程级上下文：`contextSession` 按（agent, threadId）各一份（不再是模块级全局共享）；每线程独立的
    YAML 信封与步间增量。`contextSessions` 是**进程内运行时缓存**（不是持久化状态）：不随 `DEMO_STORE=file`
    落盘，重启后按线程重建（demo 的 section `value()` 全现算，重建值相同，丢的只是步间 diff 基准）；
    宿主有可变 section 时才需要自行持久化
  - threadId 约定 `<agentId>/<会话名>`（无前缀 = `default`）：前缀决定 agent 归属（不认识的前缀 → 400），
    请求里的 `agentId` 必须与之一致（缺省补齐，不一致 400）。**这个前缀只是 demo 自己的约定，不是组件 API 契约**：
    `AgentProvider` / 共享 chat-view 把 `threadId` 当作不透明的会话键，`agentId` 是独立参数；前缀解析与校验
    （`agentDefOfThread`）只在 server.ts 的 demo 域里，接入方可以自己定 threadId 规则
  - 同一 threadId 单写者：已有轮在跑时再发 `user.message` 会被拒绝（等它结束或先 `run.cancel`）
  - 工具：`read` / `write` / `edit`（`@diy-agent/tools` 的 `buildTools`）+ `bash`/`pwsh`（`makeShellTool`）+ `now` / `echo`
  - 系统提示带 A2UI 1.0 围栏说明（`a2ui` / `a2ui-express` / `mermaid`）
- `src/main.tsx`：`createHttpClient` + `<AgentProvider>`（`AgentChatWorkspace` + 侧栏 `CompactPanel` /
  `AgentTracePanel`）；右上角可切 agent 与会话（对应 `threadId = <agentId>/<会话名>`，切换即重挂 Provider）
- 存储（装配层直接传 `store` / `modelStore` 实例）：
  - 线程 store：`DEMO_STORE=memory`（缺省）/ `file`（`DEMO_STORE_DIR`，缺省 `run/agent-demo/store`）—— 装配层传 `createMemoryStore()` / `createFileStore({ dir })`
  - 模型 store：`DEMO_MODEL_STORE=file`（缺省 = 读 model.yaml）/ `static`（宿主注入）—— 装配层传 `createFileModelStore()` / `createStaticModelStore(options)`

## 跑

```bash
./sha.sh lab            # 或根：./sha.sh lab --app agent-demo（缺 dist 自动 vite build）
# 缺省 http://127.0.0.1:5300（DEMO_PORT 可换）
```

模型配置（安全模式唯一外部输入）：没显式给 `DIY_HOME` / `DIY_MODEL_CONFIG` 时，借本仓 `run/diy2/lab/model.yaml`
（只读配置，不碰库）。
