# @diy-agent/agent-demo —— agent 轻量化组件的最小 demo

只依赖 5 个 agent api 包（`@diy-agent/agent-protocol` / `agent-runtime` / `agent-client` / `agent-ui` /
`agent-ui-shadcn`），外加可选渲染扩展 `@diy-agent/a2ui`（注册 a2ui / mermaid 围栏渲染器）；不依赖 diy2 的任何域包
（task / unit / 账本）与 sqlite：

- `server.ts`：`createAgentRuntime` + `createSafeAgent`（安全模式：内存 store、无 sqlite、宿主注入 `now` 工具）
  + `createAgentRuntimeHandler`（`GET /api/agent/snapshot?threadId=`、`POST /api/agent/command` → NDJSON 流）
- `src/main.tsx`：`createHttpClient` + `<AgentProvider><AgentChatShadcn /></AgentProvider>`

## 跑

```bash
./sha.sh lab            # 或根：./sha.sh lab --app agent-demo（缺 dist 自动 vite build）
# 缺省 http://127.0.0.1:5300（DEMO_PORT 可换）
```

模型配置（安全模式唯一外部输入）：没显式给 `DIY_HOME` / `DIY_MODEL_CONFIG` 时，借本仓 `run/diy2/lab/model.yaml`
（只读配置，不碰库）。
