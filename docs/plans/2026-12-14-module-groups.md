# module 组：按 `pkgs.ts` 一级目录收敛依赖（2026-12-14 · #73）

> 状态：**草稿**（只活在本分支）。
> 触发：用户 2026-12-14「以 pkgs.ts 一级包作为大的 module 组，一个 module 组只能用一个 pkg
> export 类，构成一个封闭的包集合……减轻网状依赖。agent 对代码过多时的修改速度不怎么好，
> 而且 agent 写代码速度太快，很快就失控了，你看是否可行」。
> 结论：**方向可行，但现在直接做会固化两个环** —— 得先断环、挪一个包，再做组出口。

## 1. 现状（实测）

口径：扫 `pkgs.ts/*/*/src/**` 的 `@diy-agent/<pkg>` import（含子路径），`apps/diy2` 单列一组。

- 31 个包 / 5 个组：`agent`(11) `core`(10) `model`(3) `test`(1) `ui`(5)
- **组内引用 142 处，跨组引用 168 处**；跨组边按**包对**算只有 **36 条**

组级矩阵（引用次数）：

| → | agent | core | model | ui | test |
|---|---|---|---|---|---|
| **agent** | — | 18 | 12 | — | — |
| **core** | **6** | — | — | — | — |
| **model** | **1** | — | — | — | — |
| **ui** | 17 | 2 | — | — | — |
| **(apps)** | 34 | 26 | 3 | 48 | 1 |

三个要紧的事实：

1. **`agent ↔ core` 是环**（18 对 6）：`core/os → agent/tools` 6 处（shell guard）。
2. **`agent ↔ model` 是环**（12 对 1）：`model/runtime → agent/protocol` 1 处（类型）。
3. **`agent/protocol` 是事实上的公共契约**：被 `ui/*` 17 处、`model/runtime` 1 处引用，
   而它挂在 `agent` 组下 —— 于是「谁都依赖 agent」，组就不封闭了。

## 2. 判断：可行，但顺序反过来会白干

「每组一个出口」本身不难（168 处 import 改指向 + 5 个 barrel）。**真正的风险是**：
如果先做 barrel，`agent` 和 `core` 的环会被 barrel 包成「两个组互相导出对方需要的东西」，
之后更难拆 —— 所以**断环在前，barrel 在后**。

三件必须先做：

1. **`protocol` 归位**：`pkgs.ts/agent/protocol` → `core/protocol`（或独立的 `contract` 组）。
   它零依赖、纯类型，是「谁都能用」的契约层；挂在 `agent` 下等于让 `agent` 当枢纽。
   这一改直接消掉 `ui → agent` 17 处里的大部分与 `model → agent` 那 1 处。
2. **断 `core/os → agent/tools`**（6 处）：方向反了 —— 基础设施不该依赖工具层。
   做法：把那 6 处用到的能力（shell 探测 / 进程树）留成 `os` 的 API，让 `tools` 反过来调它。
3. **`agent → core` 那 18 处保持**：这是**对**的方向（上层依赖基础设施），不用动。

做完这三件，组间就是单向的：`ui → agent → core`、`apps → {ui, agent, core}`，`model` 与 `core` 平级。

## 3. 然后才是组出口

- 每组一个 barrel：`@diy-agent/core` / `@diy-agent/agent` / `@diy-agent/model` / `@diy-agent/ui`。
  组内包保持独立（组内互相 import 不受限，那 142 处不用动）。
- 跨组 import 一律写组名：`import { x } from '@diy-agent/core'`，不许再出现
  `@diy-agent/core/rpc` 这种「穿透到组内包」的路径。
- **落成守卫**（否则一定回退）：一条脚本扫 `pkgs.ts/*/*/src` 与 `apps/*`，规则是
  `@diy-agent/<组>/<子路径>` 一律报错（白名单除外）。这比写进文档有用得多 ——
  上一轮的教训就是「可达性只给候选，判据得是脚本」。

## 4. 代价与它解决的问题

| 项 | 量级 |
|---|---|
| 断环 | 2 处（`core/os→tools` 6 引用、`model/runtime→protocol` 1 引用），其中后者随 protocol 归位消失 |
| protocol 搬家 | 1 个包改目录 + 约 20 处 import 换路径（都是机械改） |
| 跨组 import 改指向 | 168 处（机械改，编译器兜底） |
| 组 barrel | 5 个文件 |
| 守卫脚本 | 1 个（约 40 行） |

**它解决的是「agent 改代码失控」这件事吗？** 部分解决 —— 组边界让 agent 的改动**被编译器限制在
一个组内**（要跨组就得改出口，那是显式决定）。但它不解决「组内包太多」。`agent` 组仍有 11 个包，
其中 `entity-runtime` 一个包 54 文件 / 2.4 万行 —— 那才是 agent 迷路的主因，属于另一个问题
（拆 entity-runtime），不该指望分组解决。

## 5. 建议顺序

1. `protocol` 搬到 `core`（消掉 ui/model 对 agent 的契约依赖）
2. 断 `core/os → agent/tools`
3. 5 个组 barrel + 168 处 import 改指向
4. 加守卫「跨组只能用组名」
5. 之后再谈拆 `entity-runtime`
