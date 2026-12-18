# @diy-agent/agent-demo —— agent 轻量化组件的最小 demo

只依赖 5 个 agent api 包（`@diy-agent/agent-protocol` / `agent-runtime` / `agent-client` / `agent-ui` /
`agent-ui-shadcn`），外加可选渲染扩展 `@diy-agent/a2ui`（注册 a2ui / mermaid 围栏渲染器）；不依赖 diy2 的任何域包
（task / unit / 账本）与 sqlite：

- `server.ts`：`createAgentRuntime` + `createSafeAgent`（安全模式：内存 store、无 sqlite、宿主注入工具）
  + `createAgentRuntimeHandler`（`GET /api/agent/snapshot?threadId=`、`POST /api/agent/command` → NDJSON 流）
  - 工具：`read` / `write` / `edit`（`@diy-agent/tools` 的 `buildTools`）+ `bash`/`pwsh`（`makeShellTool`）+ `now` / `echo`
  - 工作目录：`DEMO_WORKDIR`（缺省 `run/agent-demo/workspace`）
  - 系统提示带 A2UI 1.0 围栏说明（`a2ui` / `a2ui-express` / `mermaid`）
- `src/main.tsx`：`createHttpClient` + `<AgentProvider>`（`AgentChatShadcn` + 侧栏 `CompactPanel` / `AgentTracePanel`）
- 存储策略（`storeConfig` / `modelStoreConfig`，可插拔）：
  - 线程 store：`DEMO_STORE=memory`（缺省）/ `file`（`DEMO_STORE_DIR`，缺省 `run/agent-demo/store`）
  - 模型 store：`DEMO_MODEL_STORE=file`（缺省 = 读 model.yaml）/ `static`（宿主注入）
  - 自定义策略：`registerAgentStoreStrategy` / `registerAgentModelStoreStrategy` 后把对应 `kind` 写进配置

## 跑

```bash
./sha.sh lab            # 或根：./sha.sh lab --app agent-demo（缺 dist 自动 vite build）
# 缺省 http://127.0.0.1:5300（DEMO_PORT 可换）
```

模型配置（安全模式唯一外部输入）：没显式给 `DIY_HOME` / `DIY_MODEL_CONFIG` 时，借本仓 `run/diy2/lab/model.yaml`
（只读配置，不碰库）。
