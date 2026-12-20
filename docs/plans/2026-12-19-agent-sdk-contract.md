# agent SDK 接入契约 RFC（P1 草案）

> 状态：草稿（P1 契约草案，只写契约与类型，不改运行时行为）· 2026-12-19 · 批 20 / u67
> 出处：本房间 2026-12-19 评审讨论（引评审长文的那轮）+ 批 20
> 前情：批 20 u66 已做「2 Agent × 2 用户 × 4 Thread」隔离测试并修掉 demo 的共享状态；
> 本文件把「哪些状态归谁、宿主怎么接、请求上下文与权限长什么样」定下来，供下一批落地。

## 1. 目标

把 `@diy-agent/agent-*` 沉淀成可嵌入 SDK：宿主只提供**配置 + 工具 + 扩展**就能接入 agent。
原则（沿用 2026-12-19 评审讨论结论）：**逻辑边界先立住，不急着物理拆包**；不引入
Instance / Session 新核心对象——现有 `agentId`（执行者）与 `threadId`（会话地址）已经够用。

## 2. 四类状态归属（Definition / Model / Conversation / Runtime）

| 层 | 状态 | 现在住哪 | 生命周期 / 归属 | 契约 |
|---|---|---|---|---|
| **Definition**（声明） | agent 身份（bot id/name/color/persona）、工具清单、技能源、toolsHint、情境说明、工作目录策略 | 宿主代码（`createSafeAgent(...)` / `AgentDefinition`） | 进程级、只读；不随会话变 | 宿主声明一次；agent 级隔离（两个 agent 不共用 workdir / tools） |
| **Model**（模型配置） | 模型目录（models.dev 快照 / 宿主注入）、账号 / provider、`model.yaml` 路径 | `models` / `modelStore` | 进程级；SDK 只接受**宿主给的路径/实例**，不内置数据根 fallback | 与 SDK 解耦：`run/diy2/lab` 这类 fallback 留在宿主（demo / diy2） |
| **Conversation**（会话） | 线程时间线 `items` / `seq`、`state`、上下文快照（vars / mounts）与步间增量（contextSession）、**线程级模型覆盖**（model.set）与压缩水位 | `AgentStore`（memory / file）+ 宿主 context 工厂 | **按 threadId**；memory = 进程退即失，file = 落盘 | 两种 store 同契约；contextSession 必须是 thread 级（不能模块级共享） |
| **Runtime**（运行态） | 正在跑的轮（runId / AbortController）、订阅者、流式缓冲、并发占位 | runtime 进程内 `active` Map | 进程内存，不持久 | 进程级、按 threadId 单写者；`run.cancel` 只停本线程当前轮 |

说明（现状 → 契约的差异）：
- `modelOverrides` / `lastContextTokens` 暂存在 runtime 进程 Map（按 threadId 键），属于
  Conversation 语义但**重启即失**。契约允许两种实现，但必须在文档 / 类型注释写明；下一批再决定要不要落 store。
- `active` 按 threadId 单槽：u66 修复已让同线程并发 `user.message` **被拒绝**（等它结束或先 `run.cancel`）。

## 3. AgentDefinition（声明式输入，不造新类）

```ts
export interface AgentDefinition {
    id: string; // 注册表的 key（缺省 'default'）
    bot: { id: string; name: string; color?: string; persona: string; modelKey: string };
    tools?: ToolSet; // 或 (ctx: AgentRequestContext) => ToolSet
    toolsHint?: ToolsHint;
    skills?: AgentSkillProvider;
    /** agent 级工作目录策略（workspace root）：read/write/edit/shell 都从它起算 */
    workspace?: { root: string } | ((ctx: AgentRequestContext) => { root: string });
    /** 线程级结构化上下文（contextSession 工厂）——每 thread 一份 */
    contextSession?: (threadId: string) => AgentContextSession | undefined;
    /** 每轮现算的情境说明（自由文本） */
    note?: (ctx: AgentRequestContext) => string;
}
```

- `createAgentRuntime({ agents })`：`agents` 可以继续是现有 `AgentAdapter`（适配器即执行器），
  也接受 `AgentDefinition`（由 runtime 包成 adapter）——**不破坏 diy2 / demo 现有接入**。
- `defineAgent(def)` 只做类型收窄 + 冻结（方便 registry），不引入 Instance / Session。

## 4. session（thread）语义

1. **thread 是会话地址，且属于一个 agent**：demo 现行约定 `threadId = <agentId>/<会话名>`（无前缀 = `default`）——
   这只是 **demo 自己的约定，不是组件 API 契约**（`AgentProvider` / 共享 chat-view 把 `threadId` 当不透明会话键，
   `agentId` 是独立参数）。宿主 / handler 必须保证「执行用的 agentId」与「thread 归属的 agent」一致，不一致 → 400
   （demo 已在 bridge 里做，u66 修复）。
2. **单写者**：同一 thread 同时只允许一条 `user.message` 轮在跑；并发请求被拒绝（不是排队）；
   `run.cancel` 停当前轮。**不同 thread 完全隔离**（items / state / model / context / cancel 互不影响）。
3. **store 按 threadId 键**：memory（进程内、重启即空，一等模式）与 file（JSON 文件、原子写）同契约。
   语义要写进文档：多线程/多 agent 隔离、clear（compact reset → `store.replace(..., [])`）、重启行为。
4. **上下文会话（contextSession）严格 thread 级**：`createAgentContext` 的 system 信封与步间增量
   每 thread 各一份；宿主传工厂 `(threadId) => session`（safe-agent 已支持工厂，u66）。
5. **「用户」身份**：当前协议无服务端 userId——2 用户隔离靠 threadId 命名空间；human 作者固定
   `human:me`。这是 P1 要补的（见 §5），不是 store 层能兜住的。

## 5. 请求上下文与权限（P1 目标；当前为缺口）

现状：handler 请求只带 `threadId` / `agentId`（body）；`auth?(req)` 只做拒绝，不产出上下文；
`createSafeAgent` 不是安全边界。

契约草案：

```ts
export interface AgentRequestContext {
    userId: string;
    tenantId?: string;
    agentId: string;
    threadId: string;
    permissions?: readonly string[];
    workspaceRoot?: string;
}
```

- 来源：`auth(req)` 校验并返回 `AgentRequestContext`（或写入 runtime 的 per-request 存储）；
  `handler` 把它传给 `runtime.snapshot(threadId, ctx)` / `runtime.command({ threadId, agentId, command, ctx })`。
- runtime 把 `ctx` 传进 `adapter.run(input.context)`（新增可选字段 `AgentRunInput.context`）。
- **权限由 runtime 在工具执行处判**（按工具清单 + workspaceRoot 约束；越出 workspaceRoot 的路径拒绝），
  不靠 `createSafeAgent`、不靠每个工具自查。
- 多租户前必须做：store 键要含 tenant/user（或 threadId 命名空间带 tenant），否则不同用户同 threadId 共库。

## 6. `createAgentService` 最终配置结构

```ts
createAgentService({
    basePath?: string, // 缺省 '/api/agent'
    auth?: (req: Request) => AgentRequestContext | void | Promise<AgentRequestContext | void>,
    store?: AgentStore, // 不传 = 内存；宿主传 createMemoryStore() / createFileStore({ dir })
    modelStore?: AgentModelStore, // 宿主传 createFileModelStore() / createStaticModelStore(options)
    models?: readonly AgentModelOption[] | (() => readonly AgentModelOption[]),
    agents: Record<string, AgentDefinition | AgentAdapter> | ((id: string) => AgentAdapter | undefined),
    skills?: AgentSkillProvider,
    compact?: { triggerTokens?: number; keepTurns?: number },
    hooks?: { onEvent?(threadId: string, event: AgentEvent): void },
})
```

- **唯一接入入口**：diy2 与 demo 共用（已落，批 18/u57）。
- **Node handler adapter 独立**：现在 `apps/agent-demo/server.ts` 的 `bridge()`（node `IncomingMessage`/`ServerResponse`
  ↔ WHATWG `Request/Response`）应抽成 `agent-runtime` 的 `createNodeHandler`（或 `@diy-agent/agent-node`），
  宿主一行挂载；补 abort / 断连 / 背压语义（client 断开 → unsubscribe → abort run）。
  Express / Hono 按需再加，不预造。
- **模型路径与 SDK 分离**：SDK 只接受注入的 `modelStore` 实例 / `models` 目录；`DEMO_MODEL_STORE=file`、
  `run/diy2/lab/model.yaml` fallback 留在宿主。
- **2026-12-20 起注册表 / 配置入口已删**：不再有 `storeConfig` / `modelStoreConfig` / `registerAgentStoreStrategy` /
  `registerAgentModelStoreStrategy` —— 装配层直接传 `store` / `modelStore` 实例。

## 7. 高层门面与 UI 契约（P2；本批不做）

- `AgentChatWorkspace` 接受 `features?: { modelSelector?: boolean; contextManager?: boolean; skills?: boolean; trace?: boolean }`
  让宿主只传配置；底层 hooks / `ChatViewPorts` 保留（单一实现 = `chat-view`）。
- 有真实第三方替换需求才做 port；样式差异走 theme / props；功能扩展走 slot；影响 Agent 业务逻辑的走 runtime extension。
- `registerFenceRenderer` 目前是全局注册表：加**实例级 RendererRegistry**（保留全局便利入口），不必为它先重构 A2UI。

## 8. 实施顺序与判据

| 阶段 | 动作 | 硬判据 |
|---|---|---|
| P0（已做，u66） | 隔离测试（2 Agent × 2 用户 × 4 Thread × memory/file）+ demo 去全局共享（contextSession 按线程、workdir 按 agent、同线程单写者、threadId↔agentId 一致） | `isolation.test.ts` 全绿；demo 实测切 agent/会话不串 |
| P1（本文件 + 下一刀） | 落类型：`AgentDefinition` / `AgentRequestContext` / `AgentRunInput.context`；`createNodeHandler` 抽出（demo 改用它） | 类型 + 单测；demo 接入不退化；check all 0 |
| P2 | `defineAgent` + registry → 请求上下文与权限（runtime 工具执行处判）→ `AgentChat` features 门面 → 实例级 RendererRegistry | 每步先有测试；diy2 + demo 接入不退化 |
| 留后 | YAML Definition、MCP、物理拆包（10 包） | 等 API 稳定 |

## 9. 待决问题（Open）

1. store 键要不要含 tenant / user：现在只按 `threadId` 键（同 threadId 跨用户会共会话）。
2. `modelOverrides`（model.set）与压缩水位：落 store（重启保留）还是明示 runtime 内存（重启即失）。
3. thread→agent 绑定：**拍板点（P2 前定）**——A) 继续用 `threadId` 前缀约定（demo 现行，前缀只是 demo 约定、非组件 API 契约）；
   B) store 记录 `agentId` 并在首次写入时钉死，`threadId` 只是不透明会话键。
   选 B 才能支持「一个会话切 agent / 多 agent 协作同一会话」；选 A 需把「一个 thread 专属一个 agent」写进契约。
   另外 `contextSessions`（demo）是进程内运行时缓存、不随 `DEMO_STORE=file` 持久化（重启重建）——若宿主有可变 section，需决定是否落 store。
4. 同线程并发：拒绝（现行）还是排队；若排队，超时与取消语义。
5. `AgentFailed` / 中止事件在协议层的细化（run.failed 现在只有 message）。
