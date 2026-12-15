# @diy-agent/a2ui

聊天里的 A2UI 渲染层（独立包）：把 `a2ui` / `a2ui-express` / `mermaid` 围栏代码块渲染成真实 UI / SVG。

## 边界（依赖倒置）

```
entity-chat（宿主，端口）                    @diy-agent/a2ui（实现，本包）
  extensions/fences.tsx                        fences.tsx（A2uiJsonFence / A2uiExpressFence / MermaidFence）
    registerFenceRenderer(语言 → FenceRenderer)   A2uiBlock / A2uiExpressBlock / a2uiExpress 编译器
  surfaces/registry.tsx                          A2uiRichView（富组件）+ A2uiChart（Chart·Sparkline·Heatmap）
    registerSurfaceVariant({ wrap })               MermaidBlock / a2uiStyle / styles.css
        ▲                                                ▲
        └────────── apps/diy2/src/a2ui-extensions.tsx ───┘
                     （组合根接线；main.tsx 第一帧前 import 一次）
```

- **宿主不认识本包**：`entity-chat` 只定义通用端口（围栏语言 → 渲染器、表面变体 wrap），
  已不依赖 `@a2ui/*` / `recharts` / `mermaid`。
- **本包不认识宿主**：不 import `@diy-agent/*`；对外只有 `FenceProps`（`code` / `language` /
  `fallback` / `onAction`）形状的组件与 `A2uiStyleProvider`。
- **接线在 app**：`apps/diy2/src/a2ui-extensions.tsx` 注册 `a2ui` / `a2ui-json` / `a2ui-express` /
  `mermaid` 四个围栏与「富组件」表面变体。

## 协议 / 库

- A2UI **1.0**：`@a2ui/react` + `@a2ui/web_core` 根入口、`@a2ui/web_core/catalogs/basic/v1`；
  Express 编译器 `@a2ui/agent`（0.4）；绑定 `{"@path":"/x"}`。
- 富组件渲染器 `A2uiRichView` 是 CopilotKit playground 风格的轻量复刻（Tailwind + shadcn 语义色）：
  18 个 Basic 组件 + Heading / Caption / Callout / Quote / DataTable / ComparisonTable /
  SegmentedControl；遇到 Basic 之外的组件或别的 catalogId，`A2uiBlock` 自动走富组件渲染器。
- 图表：`Chart`（bar / line / area / scatter / pie / donut，props 沿用 CopilotKit standardUI Chart 形状）、
  `Sparkline`、`Heatmap`，底层 Recharts 3。
- 图形：`mermaid` 围栏 → `MermaidBlock`（lazy `import('mermaid')`、`securityLevel: 'strict'`）——
  流程图 / 结构图 / 时序图 / 脑图走普通 Markdown，不走 A2UI。
- 样式：`styles.css`（`.a2ui-scope` 把 `--a2ui-*` 色板对齐 diy2 主题 + `color-scheme` 跟 `html.dark`）；
  app 的 `index.css` 负责 `@import '@diy-agent/a2ui/styles.css'` 与 `@source`。

## 测试

`tests/a2ui.test.tsx`：解析、两个 A2UI 围栏、Express 编译、富组件渲染、图表占位、Mermaid 占位。
`tests/richView.test.tsx`（happy-dom）：空围栏、列表模板内相对 `@path` 回写 / action context、18 个 Basic 组件覆盖、
简写容错、组件环保护。

字段速查 / 避坑见仓库知识库 `.diy/knowledge/chat/a2ui.md` 与技能 `.agents/skills/a2ui/SKILL.md`。
