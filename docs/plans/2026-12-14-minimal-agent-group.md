# 最小 agent 包组（botsdk）的边界与可行性（2026-12-14 · #73）

> 状态：**草稿**（只活在本分支）。
> 触发：用户 2026-12-14「rpc / os / time 这种完全非业务的包本身就是隔离得很清晰的，就不用动了；
> 只有业务连环套的包需要分组……纯粹的 bot 包组核心能力不应该包括任何具体的 tool（除 stub 用），
> 也不包括 kb、code-runtime、task；kb / code-runtime 是独立零件，不需要总的导出；
> 任务项目这些是高层的应用级别逻辑……先看能否组织一个最小化的 agent 包组，把接口做窄，
> 做成可配置、可插拔的 lib 级别的包组」。

## 1. 按「角色」而不是按目录分层

`pkgs.ts` 现在按一级目录分（agent / core / model / ui / test），那是**历史**，不是角色。
照你的口径重新归类，30 个包是五种角色：

| 角色 | 包 | 判据 |
|---|---|---|
| **基础零件**（不动） | `rpc` `os` `time` `log` `service` `template` `migration` `dev-paths` `traffic` `facts` `test/llm` | 零业务、边界清晰、谁都能用 |
| **独立零件**（独立包，无总导出） | `tools` `code-runtime` `skills` `jobs` `attachment` `kb` | 一种能力一个包，用不用由装配方决定 |
| **最小 agent 组**（botsdk） | 见 §2 | 对话循环 + 会话 + 上下文 + 模型口，**不认识**上两类与业务 |
| **高层应用** | task / project / unit / batch / flow / artifact | 现在住在 `entity-runtime` 的 `db.ts` / `units.ts` / `flow.ts` 里 |
| **契约** | `protocol`（RPC 视图）、`llm-provider`（LlmPort 的实现，不算核心） | 形状层 |

## 2. 最小 agent 组应该长什么样

对外接口只有四个输入端，全部注入：

```ts
createAgent({
    model: LlmPort,            // 谁实现都行（`@diy-agent/model-runtime` 是其中一个）
    tools: ToolPort,           // 具体工具在 `tools` 包里，**核心只认这个接口**
    store: SessionStorePort,   // 会话存哪由装配方定
    context: ContextSources,   // AGENTS.md / skills / kb 都是 sources，不是依赖
});
```

**判据（可机器检查）**：核心包的 `import` 里不许出现 `tools` / `kb` / `code-runtime` / `skills` /
`jobs`，也不许出现 `tasks` / `projects` / `units` / `batches` / `flow` 这些词。

## 3. 为什么现在还不成：`entity-runtime` 混了三层

它是「业务连环套」的全部来源：**26104 行 / 15 个包依赖**。按职责拆开看：

| 层 | 文件 | 行数 | 该去哪 |
|---|---|---|---|
| 核心（对话循环 / 会话 / 上下文 / 模型口） | `turn-engine` 2327、`session-journal` 1569、`agent` 1161、`llm-content` 606、`system-context` 541、`compaction` 690 | **约 6900** | 最小 agent 组 |
| bot 运行时（会话管理 / 投递 / 提问 / **工具装配**） | `bot-runtime` 2599、`ask` 430、`progress` 417 | 约 3400 | 大部分进核心，**工具装配要改成 ToolPort** |
| 域（task / project / unit / batch / flow / artifact） | `db.ts` 4705 里的大部分、`units` 411、`flow` 545、`artifacts` 371 | 约 5000+ | 高层应用（`@diy-agent/work` 之类） |

也就是说：**最小 agent 组的第一件事不是「建组」，是从 `entity-runtime` 里把核心切出来**。
在切之前做 barrel，只会把「核心依赖 domain、domain 依赖核心」包成一个更硬的球。

## 4. 建议的切法（按「谁依赖谁」定顺序）

1. **先切域**：`db.ts` 里的 task / project / unit / batch / artifact / journal 表与读写 → 独立包
   （`@diy-agent/work`）。方向是对的：域依赖核心，核心不该依赖域。
2. **再把工具装配改成端口**：`bot-runtime` 不再 `import tools`，改成装配方注入 `ToolPort`。
   做完这两步，核心包就**不认识** task / project / tools 了 —— 这正是你要的判据。
3. **最后才收组**：核心（turn-engine + session-journal + agent + llm-content + system-context +
   compaction + context）合成 `@diy-agent/agent`，对外只暴露 `createAgent` + 几个端口类型。

## 5. 可行性判断

**可行**，但它是「拆包」工作，不是「加 barrel」工作；量级按上面的表：约 5000 行域逻辑搬家
+ 工具装配改注入，核心本身不需要重写。做完之后：

- `@diy-agent/agent` 约 1 万行、依赖只剩 `llm-provider` / `protocol` / 基础零件 —— 可以单独 copy 出去；
- `tools` / `kb` / `code-runtime` / `skills` 各自独立，可选；
- 域逻辑在 `@diy-agent/work`，`apps/diy2` 变成纯装配。

代价：`db.ts` 是 4705 行的巨型文件，切它要小心（它是全部域的读写入口，且有 109 个迁移挂在上面）；
迁移表不属于核心，跟着域走。
