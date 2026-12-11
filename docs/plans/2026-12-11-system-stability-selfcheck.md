# 自测：system 会不会被变量更新改写（缓存前缀是否被破）（2026-12-11 · ##74 u8/u9）

> 状态：候选（自测结论，可复跑；合入 main 后转定稿）
>
> 用户 2026-12-11：「我无法验收，没有监控工具 —— 你自己自测确认一下，确认是否有 system 消息被改写破坏缓存的情况，并验证哪些变量可以更新，更新了啥」。
> 这份是自测结论，**可复跑**，不依赖 UI 或外部监控。

## 结论（三句）

1. **没有发现 system 被改写的路径**：20 个可更新单元逐个「改一次 → 改回去」，`ctx.system` 的 sha256 始终等于 `open()` 那一次的 hash。
2. 只有 **3 个构造期常量**（`diy` / `cwd` / `task.uri`）变化会换掉 system —— 它们变化 = 换会话（`reset()` 是唯一重建入口，压缩换段用它），不是「变量更新」。
3. 更新只走 `user` 增量，且**按单元整段替换**（数组 / map 整单元重发）：最小的 `task.module` 28 B，最大的 `dirs` 244 B。

## 怎么复跑

```bash
cd pkgs.ts/agent/entity-runtime
npx vitest run tests/system-stability.test.ts
```

21 条：20 个单元各一条（改 + 改回）+ 1 条常量说明。测试用**真装配**（`createRoomContext` + 临时目录里的真 AGENTS.md / 知识库 / docs / skills），不是 mock provider。

判据（每条 it 里逐项断言）：
- 首轮 `step().user === ''`（没变就不发）
- 改一次 → `user` 非空且含新值、`sha256(ctx.system)` 等于初始值
- 改回去 → `user` 仍非空（不能因为「值回到原样」就吞掉）、system 仍等于初始值

## 哪些变量可以更新、更新了啥（实测增量）

| 单元 | 触发方式 | 增量 | 增量里出现什么（原文摘） |
|---|---|---|---|
| `task.title` | 改 `data.title` | 194 B | `task: title: "任务二"`（**连带** `room.members.name` —— room 的容器名就是任务名） |
| `task.state` | 改 `data.status` | 31 B | `task: state: closed` |
| `task.body` | 改 `data.body` | 41 B | `task: body: "第二版正文"` |
| `task.parent` | 改 `data.parent` | 34 B | `task: parent: task:t-0` |
| `task.created` | 改 `data.created` | 37 B | `task: created: 2026-12-11` |
| `task.updated` | 改 `data.updated` | 37 B | `task: updated: 2026-12-12` |
| `task.change_type` | 改 `data.changeType` | 34 B | `task: change_type: fix` |
| `task.module` | 改 `data.module` | 28 B | `task: module: m2` |
| `task.priority` | 改 `data.priority` | 30 B | `task: priority: P0` |
| `task.persona` | 改 `data.persona` | 29 B | `task: persona: p1` |
| `task.dir` | 改 `data.dir` | 89 B | `task: dir: <新目录>` |
| `chain` | 改 AGENTS.md 内容 | 238 B | `chain: - path/scope/content`（**整条链重发**） |
| `skills` | 加 / 删技能目录 | 108 B | `skills: - name/desc`（整份清单重发） |
| `kb` | 改知识库文件 | 135 B | `kb: entries: - path/desc/sections/scope`（整份索引重发） |
| `docs` | 加 / 删 `docs/plans/*.md` | 210 B | `docs: roots/count/entries/newest`（整份索引重发） |
| `room.members` | 加 / 减成员 | 242 B | `room: members: roomId/name/list[]`（整个 members 重发） |
| `dirs` | 换 project / home | 244 B | `dirs: project/home/workdir` |
| `journal` | 追加一条日志 | 224 B | `journal: entries: [...]`（**最近 24 条全量重发**，不是只发新那条） |
| `units` | 改账本 | 239 B | `units: ready/tree`（整棵树重发；字段名是 `requirement`） |
| `self` | 用量变化（每步） | 101 B | `self: window.used/limit/ratio + last.output` |

### 不可更新（换它 = 换会话）

| 单元 | 为什么 |
|---|---|
| `diy` | 进程身份（CLI / 数据根），整个会话常量 |
| `cwd` | 构造参数；换目录 = 新会话（system 本就该重建） |
| `task.uri` | `spec.id`（房间任务 id）；换 = 换任务 |

## 两个值得知道的细节

1. **改 `task.title` 会连带 `room.members`**：`room.members.name` 取的是容器名（任务名）。这是设计如此（模型要看到「这个房间叫什么」），但意味着「改个标题」会多发 194 B 而不是 30 B。若觉得浪费，可让 `room.name` 只在成员变化时发 —— 目前没改。
2. **array / map 类单元是整单元替换**：`journal` 追加一条会重发最近 24 条（224 B），`docs` 加一篇会重发全部索引（210 B）。这是信封的既定规则（「数组 / map 按整单元替换，不按下标打补丁」），不是 bug；代价是这些小单元的重发量随规模线性涨。真要省，得先把「追加型」单元改成「只发新增段」（属于 u9 之后的优化，不在本次范围）。

## 与缓存的关系（为什么 hash 不变就等于不破缓存）

模型请求的前缀 = `system` + `tools`。只要 `system` 逐字不变，同一会话内的前缀缓存指纹就保持一致（`cacheHit` 才不会掉）。本次自测的判据就是 `sha256(system)` 恒等于 `open()` 那次 —— 只要一条路径改了 system，hash 一定变、测试立刻红。

> 注：真请求里 system 还可能被 `instructionsOf()` 的手写前缀影响（persona 等），那段是**会话级常量**，不在变量树里；它的变化同样会破缓存，但它不属于「变量更新」这条路（见体检报告 §3 第 3 项）。
