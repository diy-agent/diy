# 通用文档挂载（doc mounts）设计稿

> 状态：候选（批 10 / #R21；用户已确认 2026-12-22，落地中）
> 2026-12-22 · 通用文档挂载（doc mounts）设计稿

## 一句话

`vars.docs` 从「docs 根下一级摘要」升级为**挂载目录树集合**：key = 挂载根目录 path，值 = 该目录递归的 md 元数据 `{ [相对路径]: { size, desc } }`。**默认只挂项目的 `docs` 目录**（动态：`<项目目录>/docs`），其余（kb 等）要显式挂（项目配置文件 `.diy/mounts.yaml` / CLI / RPC / UI 添加）；`vars.kb` 与 `diy2 facts brief/get/find` 查询退役，统一 `fd` / `rg` / `read`。

## 形状（示例）

```yaml
vars:
  docs:
    "docs":                              # 默认：<项目目录>/docs（动态）
      "testing.md": { size: 3210, desc: "" }
      "plans/2026-12-22-doc-mounts.md": { size: 4567, desc: "" }
    ".diy/knowledge":                    # kb 也就是一个挂载目录（要挂就写进配置）
      "rule/rule.md": { size: 5678, desc: "通用硬约束" }
    "../diy-research/docs":              # 任意目录（相对 / 绝对 / ~ 开头）
      "index.md": { size: 120, desc: "" }
```

规则：

- 顶层 key = 挂载根 path（配置里写的原样，如 `docs` / `.diy/knowledge` / `../diy-research/docs` / `~/.diy2/knowledge`）
- 值 = map：key = 相对挂载根的 posix 路径；value = `{ size: 字节数, desc }`
- `desc`：**只取 frontmatter（yaml 头）的 `desc`**，没有就是 `""`；截 60 字
- 只收 `.md`；跳过 `.` 开头的目录 / 文件；递归全量平铺（不折叠）
- 目录不存在 = 不挂（该 key 缺席）；一个挂载都没配 = `docs` 整节缺席
- 增量：每个挂载根 = 一个动态单元 `docs["<path>"]`（`docs` 已在 `MAP_SECTIONS`）
- 通用：以后要挂别的扩展内容（非 docs 目录）也是「挂一个目录 → 一棵文档树」，不再为每类内容写专用索引

## 挂载配置（真源 = 配置文件；默认只挂 `docs`）

`<项目目录>/.diy/mounts.yaml`：

```yaml
# 挂载的文档目录（相对项目目录；也可写绝对路径或 ~ 开头）
mounts:
  - docs
  - .diy/knowledge
  - ../diy-research/docs
  - ~/notes
```

- **默认只挂 `docs`**（`<项目目录>/docs`，存在才有；不写进配置文件）
- kb（`.diy/knowledge`）、设备 kb（`~/.diy2/knowledge`）等一律不默认挂，要挂写进配置
- 文件不存在 = 只有默认的 `docs`；写 = 直接改这个文件
- 观察：`watchedValue` 递归监听配置目录与各挂载根；配置变 / 文件增删 → 重算 → 按 key 增量
- 迁移：给现有项目的 `.diy/mounts.yaml` 写上自己想要的挂载（如 diy 仓：`docs`、`.diy/knowledge`）

## 编辑入口（这次一起做）

- **CLI**：`diy2 docs list`（当前项目挂载根 + 文档数）/ `diy2 docs add <path>` / `diy2 docs remove <path>`（读写 `.diy/mounts.yaml`）
  - 命令域用 `docs`，与上下文资源挂载（`vars.mounts` 的 `skill:名`）区分开
- **RPC**：`docs.list({ projectId? })` / `docs.add({ projectId, path })` / `docs.remove({ projectId, path })`
- **UI**：项目页（`项目信息` 详情区）加一块「文档挂载」：列当前挂载根（path / 文档数 / 默认或自定义），可添加 / 删除自定义目录

## 退役

- `kbProvider` + `docsProvider` → 合成一个 `docsMountsProvider`
- `vars.kb` 从 globals schema 删掉（整节缺席）
- `vars.docs` schema 改为 `record<path, record<relpath, { size, desc }>>`
- `diy2 facts brief|get|find|status` 命令退役（`apps/diy2/src/cli/facts.ts` 与命令注册删掉）
- `@diy-agent/kb` 保留写侧（write / check / index / move）；只读投影查询退役
- 文案 / AGENTS.md 指引改：查文档与 kb 一律 `fd` / `rg` / `read`

## 不在这次做

- 正文自动注入（只给索引，正文按需 `read`）
- 非 md 文件（只收 `.md`）
- 会话级文档挂载（这是项目级，自动生效）

## 验收场景

1. 没配置 `.diy/mounts.yaml` 的项目：`vars.docs` 只有 `docs` 根（目录不存在则整节缺席）
2. `.diy/mounts.yaml` 配了 `mounts: [.diy/knowledge]`：`vars.docs` 有 `docs` + `.diy/knowledge` 两个根，递归平铺全部 md，带 `size` 与 frontmatter `desc`；`vars.kb` 不再出现
3. 加一条目录 → 下次请求 `vars.docs` 多一个根（增量只发那一条）
4. `diy2 docs add/remove/list` 改配置并反映到 vars
5. 项目页「文档挂载」能加 / 删目录
6. `diy2 facts brief` 已退役（未知命令）
