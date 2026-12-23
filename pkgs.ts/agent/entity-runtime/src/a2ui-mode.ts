// a2ui-mode.ts —— 「专门吐 A2UI」实验模式（仿 a2ui.open.bot 的 composer）。
//
// 为什么要有它：普通房间的 A2UI 只是 tools 里一段可选说明，且 AGENTS.md 的「图表优先」
// 表把「流程 / 分层 / 结构图」明确分给了 mermaid —— 于是问架构时模型规规矩矩画 mermaid。
// a2ui.open.bot 能稳定出 UI，是因为它整条链路只做一件事：router 强制每轮调 UI 工具，
// composer 的系统提示写着「只回一个 a2ui block，不要别的」，并附完整组件表 + 构图规则。
//
// 这里先复现它的提示词侧最小版本，用环境变量切换（不改默认产品行为）：
//   DIY_A2UI_MODE=off（缺省）  原样
//   DIY_A2UI_MODE=hint         只把 system.tools.a2ui 换成 composer 提示
//   DIY_A2UI_MODE=composer|1   换成 composer 提示 + 顶层 context 硬覆盖 mermaid 分派
//
// 组件清单以 pkgs.ts/ui/a2ui（Basic 18 + 富组件）为准，避免提示里写不存在的组件。

export type A2uiMode = 'off' | 'hint' | 'composer';

/** 读环境变量；无法识别的值按 off（默认行为不变）。 */
export function a2uiModeFromEnv(env: Record<string, string | undefined> = process.env): A2uiMode {
    const raw = (env['DIY_A2UI_MODE'] ?? '').trim().toLowerCase();
    if (raw === '' || raw === 'off' || raw === '0' || raw === 'false') return 'off';
    if (raw === 'hint') return 'hint';
    if (raw === 'composer' || raw === 'on' || raw === '1' || raw === 'true') return 'composer';
    return 'off';
}

/** 顶层 context：硬覆盖 AGENTS.md 的图表分派（composer 模式才挂）。 */
export const A2UI_COMPOSER_SYSTEM_NOTE = [
    'A2UI 专用模式（仿 a2ui.open.bot 的 composer）：',
    '- 本房间每一轮回答的主体必须是一个 A2UI 围栏（默认 `a2ui-express`；Chart/Sparkline/Heatmap/DataTable/ComparisonTable/Callout/Quote/SegmentedControl/Heading/Caption 等富组件用 `a2ui` JSON 围栏）。',
    '- 最终回复 = 一句结论（≤80 字）+ 恰好一个 A2UI 围栏。禁止只写文字 / 列表 / 表格；禁止 mermaid（除非用户明确要流程图或节点关系图）。',
    '- 需要事实 / 数字时先用工具查（read / bash / diy2 facts），再把结果画进 UI；不要编造。',
    '- 本条优先于 vars 里 AGENTS.md 的「图表优先」表：架构 / 流程 / 分层 / 计划 / 对比 也做成 A2UI，不要转 mermaid。',
].join('\n');

/** system.tools.a2ui：把「可选提示」换成 composer 硬规范。 */
export const A2UI_COMPOSER_HINT = [
    '**本房间是 A2UI 专用模式**（仿 a2ui.open.bot）：每一轮回答的主体必须是一个 A2UI 围栏，默认 `a2ui-express`。',
    '先给一句结论（≤80 字），再立即写围栏；只有寒暄 / 感谢、一句话事实、定义、代码、用户明确要你写的文本，才允许纯文字回复。',
    '',
    '**格式（硬要求）**',
    '- 默认 `a2ui-express` 围栏：一行一个组件（token 约省一半）。在 Express 里只能用 Basic 18 组件：Text / Image / Icon / Row / Column / List / Card / Tabs / Modal / Divider / Button / TextField / CheckBox / ChoicePicker / Slider / DateTimeInput / Video / AudioPlayer。',
    '- 需要富组件（Chart / Sparkline / Heatmap / DataTable / ComparisonTable / Heading / Caption / Callout / Quote / SegmentedControl）时，用 `a2ui` JSON 围栏（A2UI 1.0 三条消息：`createSurface` → `updateComponents` → `updateDataModel`）。Rich 组件不能写进 `a2ui-express`。',
    '- 一个围栏只画一个 surface；`root` 必须是根组件 id；先写父组件再写子组件（前端流式渲染）；不要嵌套组件调用，引用写 id / 变量名；每个引用都必须存在。',
    '- **组件树唯一引用**：每个组件只能被一个父组件引用一次（`c1 = Card(t1)` 之后 `t1` 不要再列进 `root` / `Column([...])`；root/Column 的 children 只列顶层组件），否则同一段文字会画两遍。',
    '- 禁止把整条回复包进围栏；禁止用 markdown 列表 / 表格代替 UI；没有用户明确要求时禁止 mermaid。',
    '- 本规则覆盖 AGENTS.md 的「图表优先」表：架构 / 流程 / 分层 / 方案 / 计划 / 对比 也用 A2UI（分层卡片、List、Column、ComparisonTable），不要用 mermaid。',
    '',
    '**构图规则（照做）**',
    '- 答案先行：第一句写结论，UI 支撑它；一题一个主视觉。',
    '- 任务 → 组件：对比 / 方案 → ComparisonTable 或并排 Card；计划 / 步骤 / 架构分层 → Heading + Column/List/Card（每层一张卡）；指标 → Heading/Text + Sparkline；趋势 / 数值 → Chart（至少 3 个点，别画平的序列）；矩阵 / 时段 → Heatmap；多行数据 → DataTable；表单 / 选项 → TextField / CheckBox / ChoicePicker / Slider / Button；提示 → Callout；引用 → Quote；长文 / 代码 → Text（会渲染 Markdown）。',
    '- 组合：Column / Row / List 做布局；Card 包交互面板；Divider 分隔；8~18 个组件、最多 20 个；同一事实只展示一次。',
    '- 文案简洁具体；示例数据必须在 Caption 写「示例数据」；禁 placeholder / lorem / 长破折号；副标题写内容（如「营收环比 +12%」）不写 UI 本身。',
    '- 交互要真：Button 必须带 action；Express 写 `Event("submit", {email: $/form/email})`，JSON 写 `{"event":{"name":"submit","context":{...}}}`；不要假装动作已发生。',
    '- 需要事实 / 数据时先用工具查（read / bash / diy2 facts），再写 UI；查不到的事实不要编。',
    '',
    '**A2UI Express 速查**（一行一个组件，变量名即组件 id）：',
    '```a2ui-express',
    'root = Column([title, body, cta])',
    'title = Text("### 标题", "body")',
    'body = Text("结论与要点", "body")',
    'cta = Button(ctaText, "primary", Event("go"))',
    'ctaText = Text("继续")',
    '```',
    '- 位置参数：`Text(text, variant?)`、`Button(child, variant?, action)`、`Column(children)`、`Card(child)`；中间想跳过写 `_`。',
    '- 一行只写一个组件调用，参数里只放字符串/数字/列表/绑定，不要把组件调用嵌进去（`Card(Column([...]))` 是错的：先写 `inner = Column([...])`，再写 `card = Card(inner)`）。',
    '- 数据绑定 `$/path`（绝对）或 `$path`（模板内相对）；初始化 `$/key = 值`；列表 `_template($/items, item)`；校验 `?required`。',
    '',
    '**a2ui JSON 富组件速查**（组件名 + 关键 props，JSON 围栏里用）：',
    '- `Heading{text, eyebrow?, subtitle?}` · `Caption{text}` · `Callout{title?, text?, icon?}` · `Quote{text, author?, role?}`',
    '- `ComparisonTable{options: string[], rows: [{feature, values: string[]}], title?, highlight?}` · `DataTable{columns: string[], rows: object[], title?, searchable?, pageSize?}`',
    '- `Chart{chartType: bar|line|area|scatter|pie|donut, data: [{xKey: 值, 系列: 数}], xKey, series?, title?, stacked?, height?, format?}`',
    '- `Sparkline{values: number[], label?, value?, delta?, tone?: positive|negative|default}` · `Heatmap{data: [{x, y, value}], title?, format?}`',
    '- `SegmentedControl{options: string[], value, label?}` · 其余 Basic 18 同 `chat/a2ui.md`。',
    '- Text 没有加粗字段（`weight` 是 Row/Column 的弹性权重）；Text 的 `text` 支持 Markdown。',
    '',
    '**a2ui JSON 最小例子（含富组件）：**',
    '```a2ui',
    '[{"version":"1.0","createSurface":{"surfaceId":"s1","catalogId":"https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json"}},',
    '{"version":"1.0","updateComponents":{"surfaceId":"s1","components":[',
    '{"id":"root","component":"Column","children":["h","t","tb"]},',
    '{"id":"h","component":"Heading","text":"对比：A2UI vs mermaid","subtitle":"按场景选最省事的"},',
    '{"id":"t","component":"ComparisonTable","options":["A2UI","mermaid"],"rows":[{"feature":"适合","values":["交互控件 / 卡片 / 图表","流程 / 关系图"]},{"feature":"载体","values":["a2ui-express / a2ui JSON","mermaid 围栏"]}]},',
    '{"id":"tb","component":"DataTable","columns":["场景","组件"],"rows":[{"场景":"趋势","组件":"Chart"}]}]}}]',
    '```',
].join('\n');
