---
desc: A2UI 1.0 聊天吐 UI：a2ui 围栏怎么写 · 18 组件速查 · 绑定与避坑 · 发前校验
updated: 2026-12-22
---

## 怎么发

bot 在回复正文里写一个 `a2ui` 围栏代码块（`a2ui` / `a2ui-json` 都认），内容是 **A2UI 1.0 消息数组**（JSON）：

1. `{"version":"1.0","createSurface":{"surfaceId":"s1","catalogId":"https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json"}}`
2. `{"version":"1.0","updateComponents":{"surfaceId":"s1","components":[…]}}`（扁平组件表：`id` 互引，必须有 `root`）
3. `{"version":"1.0","updateDataModel":{"surfaceId":"s1","path":"/","value":{…}}}`

`catalogId` 固定 `https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json`（= `basicCatalog.id`）。
动态值统一写 `{"@path":"/x"}`（v0.9 的 `{path}` 另一套口径，别写）。
前端 `A2uiBlock`（独立包 `@diy-agent/a2ui`：`pkgs.ts/ui/a2ui/src/A2uiBlock.tsx`，由 apps/diy 的
`a2ui-extensions.tsx` 注册到 entity-chat 的围栏注册表）识别围栏 → 用 `@a2ui/react` + Basic Catalog 画成真组件；
JSON 不完整 / 校验失败 → 退回普通代码块 / 显示错误 + 原代码块。

## Express 格式（更短的写法）

Express 是 A2UI 的模型侧紧凑 DSL（官方 `specification/inference_formats/express`）：宿主用 `@a2ui/agent` 编译成标准 1.0 JSON。
在聊天里写成 **`a2ui-express` 围栏**即可（也能塞进 `a2ui` 围栏，前端会试 Express）：

```
root = Column([title, sub, card, btn])
title = Text("### Express 演示", "body")
sub = Text("一行一个组件，$ 绑定数据", "caption")
card = Card(info)
info = Column([name, price])
name = Text($/stock/name)
price = Text($/stock/price)
btn = Button(btnText, "primary", Event("refresh"))
btnText = Text("刷新")
$/stock = {name: "苹果 · AAPL", price: "332.67 USD"}
```

语法要点：

- 一行一个赋值：`变量 = 组件(位置参数…, 关键字=值)`；保留变量 `root` 是根；变量名（UAX31 标识符）随意起 —— 前端编译后会统一规范化组件 id（`root` 保留，其余按出现顺序改成 `c1`、`c2`…，引用一并改），模型起的名字不进渲染层。
  **`root` 必须直接写成组件**（`root = Column([...])`）—— 写别名 `root = col` 会被编译器当成 update 作用域（没有 id 为 `root` 的组件）；前端会兜底补 createSurface 并把 `col` 改名为 `root`，但别依赖它。
- 参数按 catalog 签名**位置传**（`Text(text, variant?)`、`Button(child, variant?, action)`、`Column(children, justify?, align?)`），也可用关键字；中间想跳过写 `_`。
- 数据绑定 `$/path`（绝对）或 `$path`（相对，列表模板里）；初始化数据 `$/path = 值`。
- 事件 `Event("name", {键: $/path})`；校验规则前缀 `?`（如 `?required`）。
- 动态列表 `_template($/path/to/list, itemTemplate)`（模板单独一行定义，用相对 `$字段`）。
- 表面 id 默认自动生成；要指定/更新已有 surface 可写 `surface("id")`。
- 编译失败 → 显示错误 + 原代码块；JSON 与 Express 的组件 schema 完全一样（同一份 basic/v1 catalog）。

## 图表（Chart / Sparkline / Heatmap · 富组件）

图表写在 **`a2ui` JSON 围栏**里（富组件；默认表面检测到 Basic 之外组件会自动用富组件渲染器，
`a2ui-express` 编译器只认 Basic 18 组件，别在 Express 里写 Chart）。

- **Chart**（一个组件覆盖常见图）：`chartType`: `bar`（缺省）| `line` | `area` | `scatter` | `pie` | `donut`；
  `data`: 长表 `[{xKey: 类别/数值, 系列1: 数值, 系列2: 数值}]`；`xKey`: 类别列名；
  `series`: 可选，缺省自动取除 xKey 外的数值列（可写 `["营收","利润"]` 或 `[{key:"rev",label:"营收"}]`）；
  可选 `stacked` / `layout:"horizontal"` / `height`（缺省 240）/ `title` / `showLegend` / `showGrid` /
  `showTooltip` / `showDots` / `format`（`number`|`currency`|`percent`）。
- **Sparkline**：`values: [数值…]`；可选 `label` / `value` / `delta` / `tone`（positive|negative|default）。
- **Heatmap**：`data: [{x, y, value}]`；可选 `title` / `format`。

```json
{"version":"1.0","createSurface":{"surfaceId":"c1","catalogId":"https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json"}},
{"version":"1.0","updateComponents":{"surfaceId":"c1","components":[
  {"id":"root","component":"Column","children":["rev","spark","hm"]},
  {"id":"rev","component":"Chart","chartType":"bar","title":"季度营收","xKey":"q","data":[{"q":"Q1","rev":120,"profit":30},{"q":"Q2","rev":150,"profit":42}]},
  {"id":"spark","component":"Sparkline","label":"DAU","values":[12,18,15,22,28],"value":"2.8 万","delta":"+12%","tone":"positive"},
  {"id":"hm","component":"Heatmap","title":"活跃时段","data":[{"x":"周一","y":"上午","value":3},{"x":"周一","y":"下午","value":8},{"x":"周二","y":"上午","value":5}]}
]}}
```

## 组件速查（Basic Catalog · 18 个 · 必填字段）

Layout 7：`Row` `Column` `List` `Card` `Tabs` `Modal` `Divider`
Content 5：`Text` `Image` `Icon` `Video` `AudioPlayer`
Input 6：`Button` `TextField` `CheckBox` `ChoicePicker` `Slider` `DateTimeInput`

- **Text**：`text`。`variant` 只有 `caption` | `body`。**没有字体加粗字段**（`weight` 是 Row/Column 里的弹性权重，不是 font-weight）。`text` 里的 Markdown 会渲染（`###` / `**粗**` / `` `code` `` / 链接）。
- **Image**：`url`；可选 `fit`(contain|cover|fill|none|scaleDown)、`variant`(icon|avatar|smallFeature|mediumFeature|largeFeature|header)、`description`。
- **Icon**：`name`（如 `check` / `star` / `warning`）。
- **Video**：`url`；可选 `posterUrl`。
- **AudioPlayer**：`url`。
- **Row / Column**：`children`（组件 id 数组，或模板 `{componentId, path}`）；可选 `justify` / `align` / `weight`。
- **List**：`children`（同上）；可选 `direction`(vertical|horizontal) / `align`。
- **Card**：`child`（单个组件 id）。
- **Tabs**：`tabs: [{title, child}]`（child = 组件 id）。
- **Modal**：`trigger` + `content`（都是组件 id）。
- **Divider**：无必填；可选 `axis`(horizontal|vertical)。
- **Button**：`child`（指向一个 Text 组件的 id，**不是 text 属性**）+ `action`（**必填**）；可选 `variant`(default|primary|borderless)。
- **TextField**：`label` + `value`；可选 `variant`(shortText|longText|number|obscured)、`placeholder`。
- **CheckBox**：`label` + `value`（绑 boolean）。
- **ChoicePicker**：`options: [{label, value}]` + `value`（绑 string 数组，如 `{"@path":"/form/pick"}`）；可选 `variant`(multipleSelection|mutuallyExclusive)、`displayStyle`(checkbox|chips)、`filterable`。
- **Slider**：`max` + `value`；可选 `min` / `steps` / `label`。
- **DateTimeInput**：`value`（如 `"2026-12-15"` 或 `{"@path":"/form/date"}`）；可选 `enableDate` / `enableTime` / `label`。

所有组件都有 `weight`（弹性权重，数字）与 `component`（组件名）。

## 最小例子

```a2ui
[{"version":"1.0","createSurface":{"surfaceId":"s1","catalogId":"https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json"}},
{"version":"1.0","updateComponents":{"surfaceId":"s1","components":[
{"id":"root","component":"Column","children":["t1","b1"]},
{"id":"t1","component":"Text","text":{"@path":"/title"}},
{"id":"b1","component":"Button","variant":"primary","child":"b1t","action":{"event":{"name":"ping","context":{}}}},
{"id":"b1t","component":"Text","text":"点我"}]}},
{"version":"1.0","updateDataModel":{"surfaceId":"s1","path":"/","value":{"title":"你好"}}}]
```

## 避坑（实测踩过）

- **Card 只吃单个 `child`**（catalog 里 `child` 是单个组件 id，不是 `children`）：多个块要 `inner = Column([t1, t2])` 再 `Card(inner)`。写成 `Card([t1, t2])` 编译直接报官方校验错 `Validation failed for component 'Card' (…): child: Expected string, received array`（显示错误 + 原代码块，2026-12-23 起校验交给 `@a2ui/agent` 的 `validatePayload`）。
- **Column 只列顶层块；每个组件只能被一个父引用**：`c1 = Card(t1)` 之后别再把 `t1` 写进 Column（或任何第二个父组件）—— 前端会渲染两遍；`a2ui-express` 编译期直接报错（`组件 "t1" 被重复引用 2 次（root.children[2]、c1.child）`），不渲染。
- **别写 `weight:700` 当加粗**：它不是字重（只影响 Row/Column 里的 flex 权重）；Text 没有加粗字段。
- **Button 的 `action` 必填**，形状只能是 `{"event":{"name":"…","context":{…}}}`（写 `{"name":…}` 会校验失败）。
  点一下会把「（UI 操作）name + context（解析后的 @path 值）」发回房间并触发 bot 新一轮 —— 别用 Button 当纯装饰/弹层触发器。
- **Modal 的 `trigger` 用 Row / Text**（不要用 Button，否则点一下既开弹层又发一条消息）。
- **媒体 `url` 只收 `http(s):` 与 `data:`**；演示别用 ffmpeg 造素材再 base64 内嵌（占围栏约 1/3 token），用外链或跳过媒体。
- 同一个 `surfaceId` 不能二次 `createSurface`（要改就用 `updateComponents` / `updateDataModel`）。
- **JSON 字符串里不能直接断行**：Text 的 `text` 要换行写成 `\n`（Tab 同理写 `\t`）。裸换行 = 非法 JSON；前端用官方 `@a2ui/agent` 的 `DirectJsonParser` 解析（容得下裸换行 / 尾逗号），但仍建议一开始就写对。
- `A2uiBlock` 外层有 `.a2ui-scope`（已把 A2UI 色板对齐 diy 主题明暗）；组件内部配色不用自己操心。

## 发之前校验（可选，几行代码）

`@a2ui/web_core` 的 `MessageProcessor` + `basicCatalog` 可离线校验（不渲染、不写 UI）：

```bash
node --input-type=module -e '
import {MessageProcessor} from "@a2ui/web_core";
import {basicCatalog} from "@a2ui/web_core/catalogs/basic/v1";
import {readFileSync} from "node:fs";
const msgs = JSON.parse(readFileSync(process.argv[1], "utf8"));
const p = new MessageProcessor([basicCatalog]);
console.log(JSON.stringify(p.processMessagesWithErrors(msgs), null, 1));
' /tmp/your-a2ui.json
```

（在仓库 / worktree 根跑才有 `node_modules`；空的 `[]` = 通过。2026-12-15：还没有 `diy a2ui check` 这种一键命令，这是待补的改进项。）

## 图形（mermaid）：流程图 / 结构图 / 时序图 / 脑图

图形走普通 Markdown：写 ` ```mermaid ` 围栏，前端用 mermaid 渲染成 SVG（`securityLevel: strict`，
明暗跟 diy 主题）。A2UI Basic Catalog 没有图表/图形组件，这类「怎么画出来」的内容用 mermaid 最省事；
交互 UI（卡片/表单/按钮/数据表）才用 A2UI —— 两者可以同一条回复里并用。

```
flowchart LR
  bot[bot 回复] --> F{围栏语言}
  F -->|a2ui / a2ui-express| UI[A2UI 组件]
  F -->|mermaid| SVG[SVG 图形]
```

**何时主动用**：要给用户看结构化/可交互结果（行情卡、对比表、选项、表单、确认按钮）就写 A2UI 围栏，
别只丢文字列表或外部 HTML 链接；内置技能 `diy-agent-a2ui`（`pkgs.ts/agent/skills/skills/diy-agent-a2ui/SKILL.md`）有同样说明。
