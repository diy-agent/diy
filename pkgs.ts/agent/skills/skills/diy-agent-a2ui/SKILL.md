---
name: diy-agent-a2ui
description: >-
    在聊天里「直接吐 UI」的组件用法（diy-agent- 前缀 = diy 官方提供给用户的技能）：要展示结构化结果（卡片 / 列表 / 表格 / 对比 / 表单 / 交互按钮）时，
    优先用 A2UI 围栏而不是纯文字列表或外部 HTML 链接；流程图 / 结构图 / 时序图 / 脑图用 mermaid 围栏。
    触发词：a2ui、UI、卡片、表格、表单、按钮、组件、渲染、图表、流程图、结构图、架构图、脑图、mermaid。
---

# diy-agent-a2ui —— 聊天里直接吐 UI

**什么时候用**：答案里要给人看**结构化/可交互**的东西（行情卡、对比表、选项、表单、确认按钮）→ 用
A2UI 围栏，别只写一段文字列表或甩一个 HTML 链接出去。**数据图表/流程图**另说：流程图/结构图/脑图/
时序图用 `mermaid` 围栏（普通 Markdown 渲染成 SVG）。

详细字段速查 / 避坑 / 发前校验见仓库知识库：`read .diy/knowledge/chat/a2ui.md`（旧 `diy facts get chat/a2ui`）。

## 两种 A2UI 围栏（效果一样，任选）

- ` ```a2ui `：正文是 **A2UI 1.0 消息数组 JSON**（`createSurface` → `updateComponents` → `updateDataModel`）。
  `version: "1.0"`；`catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json"`；
  绑定写 `{"@path":"/x"}`。
- ` ```a2ui-express `：**官方 Express DSL**（更短、模型侧最顺手）——一行一个组件，前端用
  `@a2ui/agent` 编译成 1.0 消息。例：

```
root = Column([title, card, btn])
title = Text("### 行情", "body")
card = Card(info)
info = Column([name, price])
name = Text($/stock/name)
price = Text($/stock/price)
btn = Button(btnText, "primary", Event("refresh"))
btnText = Text("刷新")
$/stock = {name: "苹果 · AAPL", price: "332.67 USD"}
```

## Basic Catalog 可用组件（18）

Text（`variant` 只有 `caption`/`body`，**没有加粗/字重**；`weight` 是弹性权重）· Image · Icon · Video · AudioPlayer ·
Row · Column · List · Card · Tabs · Modal · Divider · Button（`child` 指向 Text 组件 id + **必填** `action`）·
TextField · CheckBox · ChoicePicker · Slider · DateTimeInput

避坑：

- Button 的 `action` 必填：`{"event":{"name":"…","context":{…}}}`；点一下会把「（UI 操作）name + context」
  发回房间并触发新一轮 —— 别用 Button 当纯装饰；Modal 的 `trigger` 用 Row/Text。
- 媒体 `url` 只收 `http(s):` / `data:`；别用 base64 内嵌大素材。
- 数据图表（折线/柱状/饼图/面积/散点/环图/热力/迷你趋势）：写在 `a2ui` JSON 围栏里用富组件
  `Chart`（chartType: bar|line|area|scatter|pie|donut；data + xKey + series）、`Sparkline`、`Heatmap`；
  `a2ui-express` 编译器只认 Basic 18 组件，别在 Express 里写图表。字段见 `chat/a2ui` 知识库。
- 表格/对比/卡片可以用 Basic 组件组合，也可以直接写富组件（`a2ui` JSON 围栏里）：
  `Heading` / `Caption` / `DataTable`（`columns` 支持 `{key,label}` 或字符串、`rows`、可选 `searchable`/`pageSize`）/
  `ComparisonTable`（`options` + `rows`）/ `Callout` / `Quote` / `SegmentedControl`；
  默认表面检测到 Basic 之外组件会自动走富组件渲染器，不切 tab 也能显示（`a2ui-express` 不认，只限 JSON 围栏）。

## 图形（mermaid，普通 Markdown）

流程图 / 结构图 / 架构图 / 时序图 / 脑图 → 写 ` ```mermaid ` 围栏（mermaid 语法），前端渲染成 SVG：

```
flowchart LR
  A[bot 回复] --> B{围栏语言}
  B -->|a2ui| C[A2UI 渲染]
  B -->|mermaid| D[SVG 图形]
```

（`mermaid` 围栏不是 A2UI 组件 —— 纯文本图形走 Markdown，交互 UI 数据走 A2UI；两者可以出现在同一条回复里。）

## A2UI 1.0 形状硬约束（写前必看）

- **形状是 v1.0**：JSON 围栏里 `version` 必须是 `"1.0"`；三条消息按 `createSurface` → `updateComponents` → `updateDataModel`；
  catalogId 写 `https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json`；数据绑定写 `{"@path":"/x"}`。
  最小例子：
  ```a2ui
  [{"version":"1.0","createSurface":{"surfaceId":"s1","catalogId":"https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json"}},
  {"version":"1.0","updateComponents":{"surfaceId":"s1","components":[
  {"id":"root","component":"Column","children":["t1","b1"]},
  {"id":"t1","component":"Text","text":"你好"},
  {"id":"b1","component":"Button","variant":"primary","child":"b1t","action":{"event":{"name":"ping","context":{}}}},
  {"id":"b1t","component":"Text","text":"点我"}]}}]
  ```
- Text 的 `variant` 只有 `caption` / `body`，**没有加粗/字重字段**（`weight` 是 Row/Column 里的弹性权重，不是 font-weight）。
- Button 用 `child` 指向一个 Text 组件，并必填 `action:{"event":{"name":…,"context":{…}}}`。
- **JSON 字符串里不能直接断行**：`text` 要换行写 `\\n`（裸换行是非法 JSON，围栏不渲染）。
- **Express 写法**：`root` 必须直接写成组件（`root = Column([...])`），别写别名 `root = col`；
  组件变量名随意（前端会把组件 id 统一规范化成 `root` + `c1`、`c2`…）；
  **`Card` 只吃单个 `child`**（`Card(inner)`）：多个块写成 `inner = Column([t1, t2])` 再 `Card(inner)`，别写 `Card([t1, t2])`。
- **拿结果说话时优先用 UI**：结构化/可交互的内容优先用围栏呈现（`a2ui` / `a2ui-express` / `mermaid`），
  **别只写文字列表或甩外部 HTML 链接**。

