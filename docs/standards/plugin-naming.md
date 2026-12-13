# 插件 / 模块的命名空间规范

> 状态：**待落地** · 2026-12-13 与用户对齐，对应账本 `#18`（section 化）与 `#15`（mounts）。
> 现在外部插件还没有注册入口（`vars` 的顶层 key 全是内置的）；本文先定**名字怎么写**，
> 等 `#18` 把注册表做出来时补机器判据。在此之前，**它不构成对现有代码的判定**。

<a id="plugin-namespace"></a>

## plugin-namespace：命名空间 = `<origin>.<规范化 id>`

一个模块在上下文树 / 挂载表里占**一个顶层命名空间**（`vars.<key>`、`help.<key>`）。
这个名字就是它在各处的身份，也是"这坨数据是谁给的"的唯一线索。

### 判据

满足任一条即违反：

1. **外部模块**（npm 包 / git 仓 / 本地目录装的插件）的 key 不是 `<origin>.<规范化 id>`，
   其中 `origin ∈ {npm, git, local}`
2. 内置模块（diy 自己的包）的 key 以保留前缀 `npm.` / `git.` / `local.` 开头
3. id 里带**版本**、实例 id、时间戳（`npm.someorg.xplugin@1.2.3`、`npm.someorg.xplugin-01a22f`）
4. key 不匹配 `^[a-z0-9][a-z0-9.]*$`（大写、`@`、`/`、`:`、`-` 都不允许出现）
5. 同一个 key 被注册两次

### 为什么

- **来源可辨认**：调试时看 `vars.npm.someorg.xplugin.files` 就知道这是哪个插件给的，
  一眼区分于内置的 `chain` / `skills` / `task`。
- **不冲突**：包名（含 scope）本来唯一；保留前缀保证"外部插件永远撞不到内置模块"。
- **版本绝不能进名字**：它一变，这节所有单元的 path 全变 ⇒ 增量从"一行"变成"整节重发"，前缀缓存全废。
  版本放 `desc`（进 help，help 是常量、不随值变，写版本零成本）。
- **点分层而不是原样 npm 串**：`: @ /` 在 YAML 里要引号、在 path 里要转义；点分之后
  `npm.someorg.xplugin.files."/a/b.md"` 只有最里层那个**真文件路径**需要引号段。

### 规范化规则

| 来源 | 原始写法 | 命名空间 |
|---|---|---|
| npm（scoped） | `@someorg/xplugin` | `npm.someorg.xplugin` |
| npm（裸名） | `xplugin` | `npm.xplugin` |
| git | `git@…/someorg/xplugin.git` | `git.someorg.xplugin` |
| 本地目录 | `~/.diy/skills/local-myhack` | `local.myhack` |
| 内置（diy 自己的包） | `@diy-agent/skills` | `skills` |

规范化 = 去掉 `@` 与 `/`、把分隔符换成 `.`、全小写、去掉版本与 `.git` 后缀。
磁盘分层与命名空间一一对应（`~/.diy/data/plugins/@someorg/xplugin` ↔ `npm.someorg.xplugin`）。

### 正例

```yaml
vars:
  chain:                    # 内置：裸名
    "/Users/ccc/AGENTS.md": {scope: /Users/ccc, content: "…"}
  skills: [ … ]             # 内置：裸名
  npm.someorg.xplugin:      # 外部：origin + 规范化 id
    files: { "/a/b.md": {…} }
    stats: { files: 1, bytes: 120 }
```

### 反例

```yaml
vars:
  "npm:@someorg/xplugin": {…}      # ① 原样 npm 串（YAML 到处引号、path 到处转义）
  npm.someorg.xplugin@1.2.3: {…}   # ③ 版本进名字：升级即全量失效
  SomeOrg.XPlugin: {…}             # ④ 大写
  chain: {…}
  chain: {…}                       # ⑤ 同一个 key 注册两次
```

### 怎么查

- **现在**：**靠 review** —— 新增 section / 挂载 namespace 时，对着「规范化规则」那张表核一遍 key 字面量。
- **`#18` 后**：注册表启动校验（格式、保留前缀、重复），并补 `scripts/check-context-keys.mjs`
  静态扫 `section({ key: '…' })`，本条升为**机器强判**。

## 与"单元"的关系

命名空间只决定**顶层 key**（一个模块一个），不决定增量粒度。
模块内部多份数据放子结构，用什么粒度发由 `split` 决定 —— 见 `context-tree.md#context-unit`。
