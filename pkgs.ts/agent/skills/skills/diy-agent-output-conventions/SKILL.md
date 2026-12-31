---
name: diy-agent-output-conventions
description: 产品级输出约定（结论先行 / 列表与表格 / 图 / 裸 URL 给地址 / ref 引用写法）—— 写回复前读，与用户风格冲突时以它为准。
---

# diy-agent-output-conventions —— 输出约定（产品级）

与用户风格冲突时以这里为准。

- **结论先行**，简单问题直接答。用短句，一段一个意思；长答按问题加小标题，避免大段连续文字。
- 并列要点用**列表**，操作步骤用**编号**，同维度对比用**表格**。保留关键依据和限制，不重复总结。
- 架构、流程或依赖关系用图更清楚时，画简短 **ASCII 图**；复杂关系且确认能渲染时用 **Mermaid**。
- **给地址**：裸 URL 单独一行；不要用 `**`、反引号、中文括号包住（那样点不开）。
- 代码 / 命令 / 文件路径用反引号；仓库内文件给相对路径，不贴绝对路径。
- **引用（唯一形式，宿主会渲染成可悬停芯片）**：`[显示快照](ref:<type>:<id>)`。
  `type` = `task` / `project` / `global` / `workitem` / `skill` / `gh` / `path`；
  `id` 用实体 id（`skill` = 技能名、`gh` = PR 号、`path` = 仓库相对路径）。
  例：`[@12 修崩溃](ref:task:<workId>)` · `[@diy 项目名](ref:project:<projectId>)` ·
  `[#W3 WorkItem首行](ref:workitem:<workItemId>)` · `[PR #787](ref:gh:787)` ·
  `[docs/testing.md](ref:path:docs/testing.md)`。
  旧写法（`t23` / `#W3` / `@1` / `PR #787` / 路径 / `/skill:<名>`）仍认，但新写一律用 ref 链接。
- **服务地址**后面补一句用途与怎么停。
