# 上下文树（vars / help）的注入规范

> 2026-12-27（wire rev 4）形状已变：**system 顶层 = 单元（provider 键），每单元 `{help?, vars}`**，
> 没有总的 `vars` / `help` 包装层；`updates.<单元>.changes[].path` 相对单元节点（带 `vars` / `help` 前缀）。
> 下文描述的 "`help:<key>` / `vars:<key>`" 是早期草案，以此注为准（代码：`pkgs.ts/agent/context/src/delivery.ts::unitNodeOf`）。

> 状态：**待落地（下文部分是 2026-12-13 草案，已被 2026-12-27 wire rev 4 取代 —— 见顶部注）** ·
> 对应账本 `#18`（section 化）与 `#15`（mounts）。
> 现在代码里还是「core 常量 `PLACE_CANDIDATES` + 宿主 schema（`pkgs.ts/agent/entity-runtime/src/globals-schema.ts`）+ `ContextProvider` 名单（`createContextSession({ providers })`）」，
> 本文记的是**要改成什么**，因此**在 `#18` 合入前，它不构成对现有代码的判定**。
> 合入时：本节改成「定稿」、补上机器判据，并在 `README.md` 的判定列里从 `靠 review` 改过来。

## 背景

`context` 是一个**空壳机制**：它只维护一张注册表，各模块（chain / skill / task / 插件…）往里注册
自己的上下文提供者（section）。每一步 context 去拉一次值，然后：

```
section.schema   →  help:<key>      （结构说明，锁死不变）
section.provide()→  vars:<key>      （数据；与上一步按单元比，变了才进 user 增量）
```

它**不认识任何业务**：不知道 chain 是什么、skill 有哪些字段。业务知识（zod、字面量类型、单元怎么切）
全部在各自模块里。

```ts
// 各模块导出，宿主装配（createContextSession({ sections })）
export const chainSection = section({
    key: 'chain',                                   // 顶层 key = 模块身份（见 context-key）
    schema: z.record(z.string(), z.object({ scope: z.string(), content: z.string() })),
    desc: 'AGENTS.md 链：键 = 文件路径，值 = {scope, content}',
    split: 'by-key',                                // 值里每个 key 一个增量单元（见 context-unit）
    provide: (ctx) => chainFiles(ctx),               // 每步拉全量（唯一真源）
});
```

---

## <a id="context-key"></a>顶层 key 怎么命名

**正文单独一章：[plugin-naming.md#plugin-namespace](plugin-naming.md#plugin-namespace)。**

一句话：外部模块 `<origin>.<规范化 id>`（`origin ∈ {npm, git, local}`，这三个是保留前缀），
内置模块用裸名，**版本不进名字**，同一个 key 只能注册一次。

为什么拆出去：这套名字不只用于 vars —— 挂载表、数据目录、将来的插件清单用的是同一个身份，
它是一条**跨模块的命名约定**，埋在"上下文树"里别人会找不到。

---

<a id="context-section"></a>

## context-section：section 的六个字段

### 判据

满足任一条即违反：

1. section 的 `provide()` **不是每步全量**（自己攒 diff、返回"上次给过的值"、依赖"调用顺序"）
2. section 把自己挂在**模块级全局单例**上（无法在测试里注入假数据 / 两套装配互相污染）
3. 业务 schema 塞回 `context` 包（`context/src/schema/` 里出现 `SkillSchema` 这类业务形状）
4. `watch` 由模块自己挂（同一份 watch 生命周期在 N 个模块里各写一遍）—— 走共享命令 `watchPaths()`（`pkgs.ts/agent/entity-runtime/src/watch-cache.ts`）

### 为什么

- **全量拉是唯一真源**：`provider.ts` 头注写着事故 —— "provider 自己攒 diff 会和机制层打架，两处各算一份必然分叉"。
  增量由机制层的 `valueHashes` + `stepDeltaOf` 算。
- **实例而不是单例**：`createContextSession({ sections })` 拿的是数组，测试可以只装一节、装配两套互不干扰。
  全局变量让"这一节的值从哪来"变成不可控。
- **schema 归模块**：`context` 是空壳（2026-11-05 用户裁）。业务 schema 住进来 ⇒ 新模块加一节必须改 core ⇒ 空壳又装满了业务。
- **watch 归机制层**：`watch: (ctx) => [...]` 是数据，挂/收/去抖由 core 统一做（现在 `watchedValue` 在做；
  各模块自己 `watch()` 会漏 `unref`、漏 20ms 去抖）。底层事件源统一走 `watchPaths()` 共享注册表 ——
  同一目录（解析后的绝对路径 + recursive）只挂一个 `FSWatcher`，多订阅者共享，最后一个退订时关闭。

### 正例

```ts
section({
    key: 'skills',
    schema: z.array(z.object({ name: z.string(), desc: z.string() })),
    provide: () => catalog.list(),            // 每步现算；catalog 自带 30s 缓存
    watch: (ctx) => skillRoots(ctx).map((r) => r.dir),   // core 去挂 watch
});
```

### 反例

```ts
let last = '';                                // ① 模块级状态
provide: () => { const now = scan(); if (now !== last) { last = now; } return last; }  // ② 自己攒 diff
```

### 怎么查

**靠 review**：新增/修改 section 时对着上面 4 条逐条过。`#18` 落地后补一条单测模板
（"同一个假 section 装两次会话互不影响"、"`provide()` 连调两次返回值不依赖上次"）。

---

<a id="context-unit"></a>

## context-unit：单元 = 增量粒度

### 判据

满足任一条即违反：

1. **map 型数据不写 `split`**：一个文件的改动导致整节重发（`chain` 是典型：5 个文件 ≈ 5 KB，改一行发 5 KB）
2. **把一个语义整体的字段拆成多个单元**：`{x, y}` 只发 `x` 会让人和 bot 看到"半截坐标"
3. **每步必变的节不标 `changelog: false`**：它会把真实变化淹在"每步一条 changed"里（`self` 就是这种）

### 为什么

- 增量是**按单元渲染的文本**。单元太大 = 每次改动都重发一大段（token + 缓存）；单元太碎 = 噪声盖过信号。
- `{x, y}` 这类"必须一起看才成立"的组合，就该是**一个**单元 —— 用值结构表达（放进同一个 key `info: {x, y}`），不要靠 hash 技巧。
- `changelog: false` 只关**变更历史**，不关投递：`self` 每步都要让模型看到最新窗口占用，但它变的原因是"我们刚量了一次"，
  不是"世界变了"。

### 正例

```yaml
# chain 用 map + split: 'by-key' —— 改一个文件只发一条
vars:
  chain."/Users/you/git/AGENTS.md": {scope: /Users/you/git, content: "…"}

# {x,y} 要一起变 ⇒ 放同一个 key
task:
  title: "…"                      # 改它 → task.title 一行
  info: {title: "…", body: "…"}   # 改 body → task.info 整块（含 title）
```

### 反例

```yaml
# 数组型：插一个文件在前面，下标整体位移 ⇒ 所有单元都"变了"
chain: [ {path: …, content: …}, … ]

# 语义整体被拆开
position: { x: 1, y: 2 }          # 只发 x: 1 的增量
```

### 怎么查

- **现在**：`traces.turn`（或页面「上下文」页）看一次真实改动产生的增量段 —— 改一个文件的场景下，增量里**只应出现那一个 key**。
- **`#18` 后**：补单测（map 型 section 改一个 key ⇒ `stepDeltaOf` 只返回一条；数组型不强求）。

---

## 与 mounts（`#15`）的关系

挂载项不是新机制，而是**同一张注册表里的又一节**：

```ts
section({ key: 'mounts', provide: (ctx) => registry.value(ctx) })   // 值面照旧「每步拉」
```

- **控制面**（挂了哪些 key）是会话状态，记在会话日志的 `mount` / `unmount` 事件里（append-only，重放即得）
- **值面**每步 `resolve()` 一次 —— 所以"值变了"不需要谁重新 mount，下一大步自然被 hash 发现
- 每个挂载 key 是一个**动态单元**（等价于 `split: 'by-key'`），`unmount` ⇒ 增量里出 `path: null`
- 各 namespace（`skill` / `doc` …）自己导出 `MountProvider`（`resolve` + `candidates`），context 不认识它们
