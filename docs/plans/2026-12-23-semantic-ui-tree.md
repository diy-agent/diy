# Semantic UI Tree：在 workbench page / area / view 上叠加领域语义树

> 状态：草稿
> 日期：2026-12-23 · 批 24 · 示范分支 `feat/semantic-ui`（worktree `~/git/diy/diy.worktrees/semantic-ui`）

## 目标

让 agent 不再面对上千个控件，而是按**业务语义**组织的一棵树来发现与操作：

- **发现 / 导航**：`page → area（viewset）→ view → 视图里的业务节点（form / list / item / action）`
- **执行只有一条路**：语义节点里的 `target` 就是真实控件上的 `data-agent-id`，agent 仍然调 `act_page` 点击 / 输入它 —— 和人类点击同一个 DOM 事件、同一个 React handler、同一份状态。语义层**不提供**第二套写接口（没有 `write()` / `execute()` 旁路）。

一句话：语义树只负责「**找得到**」，不负责「**怎么执行**」。

## 叠在现有 workbench 设计上（不是另起一套）

现有 `@diy-agent/workbench-shell` 的模型（`pkgs.ts/ui/workbench-shell/src/model.ts`）：

| 概念 | 现有职责 | 语义树怎么用 |
|---|---|---|
| `PageDef`（`type` / `title`） | 5 个固定槽位（center + 四边）、区域清单 | 直接作为语义根：`{ kind: 'page', id: page.type, title: page.title }` |
| `AreaDef`（概念 `id` / `title` / `slot`） | 区域是**概念**（`detail` / `diag` / `conversation`），不是方位；开合 / 最大化 / 形态在 `PageState` | 作为 `kind: 'area'` 节点，`state` 带 `open / mode / active / maximized`；概念 id 天然稳定 |
| `ViewDef`（`id` / `title` / `placement` / `render` / `locate`） | 视图是不可关闭的静态内容单元；按概念 id 插进区域；有 tab / accordion / grid 三种摆法 | 作为 `kind: 'view'` 节点；view 内部通过 `useSemanticView(...)` 声明领域语义作为 `children` |
| 区域里有多个 view | 标题栏自动出 tab（切 tab = 导航） | 语义树里所有 view 都在，`state.active` 标当前显示的；`state.open` 标区域是否展开 |

也就是说：**骨架（page / area / view）不需要每个页面手写**，由工作台模板自动派生；开发者只需要在 view 里补充领域语义。

## 实现（示范）

### 1. 模块：`pkgs.ts/ui/workbench-shell/src/semantic.tsx`

- 类型：`SemanticNode`（`kind: 'page' | 'area' | 'view' | 'region' | 'form' | 'list' | 'item' | 'action'`），字段：
  - `id?` / `title` / `domain?`（领域身份，如 `settings.flow`）/ `summary?`
  - `fields?: { label, value?, target?, editable? }[]`（表单字段：只读当前值 + 可编辑控件引用）
  - `items?: SemanticNode[]`（列表条目）/ `actions?: { title, target, hint?, disabled? }[]`
  - `children?: SemanticNode[]` / `state?: Record<string, string | number | boolean | undefined>`
- `ViewSemanticScope`：`AreaHost` 渲染每个 view 时包一层，把 `viewId` 放进上下文；
- `useSemanticView(node | nodes)`：view 顶层调用，声明自己的业务语义；按 JSON 去重注册（不造成循环渲染），卸载自动注销；
- `SemanticTreeHost`：挂载在 `Workbench` 内层，把各 view 注册的节点与 `WbApi` 骨架拼成整棵树（`buildSemanticTree`），并更新 module 级快照 `readSemanticSnapshot()`；
- `AreaHost` 的 4 个 `view.render()` 调用点（单 view / tab / accordion / grid）都包上 `<ViewSemanticScope viewId={...}>`。

### 2. 页面桥：只读语义快照

- 客户端 `usePageBridge`（`pkgs.ts/ui/agent-ui/src/page-bridge.ts`）新增 `semanticSnapshot?: () => unknown`（用 ref 读最新值，不重起长轮询），poll 的 `caps` 追加 `semantic`，处理 `semantic.snapshot` 命令直接回当前快照；
- 服务端 `createPageA11yBridge`（`pkgs.ts/app/diy2-runtime/src/page-bridge.ts`）新增 `semantics(timeoutMs)`；`capabilityOf('semantic.snapshot') = 'semantic'`（旧页面不报 `semantic` 不会领到命令）；
- 页面工具 `createPageTools`（`pkgs.ts/app/diy2-runtime/src/page-tools.ts`）新增只读工具 **`read_semantic_tree`**：

```
read_semantic_tree → { tree }                      // 粗粒度业务语义，先看它定位
read_page          → a11y 大纲（控件级，细）        // 需要精确控件 / 当前显示时再看
act_page           → click / input / select        // 唯一执行通道：真点 data-agent-id
list_capabilities / call_capability                // 只留给「界面上没得点」的业务能力
```

- `apps/diy2/src/workbench/App.tsx` 的 `usePageBridge` 传 `semanticSnapshot: readSemanticSnapshot`。

### 3. 示范页：`apps/diy2/src/workbench/FlowTemplatesView.tsx`（设置 → flow 模板）

在现有组件上加 `data-agent-id` + `useSemanticView(...)`，得到领域化语义树：

```
page「设置」· domain=workbench.settings
└── area「设置」· state={open:true, active:'settings', mode:'tab'}
    └── view「设置」· state={active:true}
        └── region「flow 模板配置」· domain=settings.flow
            ├── list「flow 模板列表」（每项 id/scope/内置 + action「选中查看」→ flow.item.<id>）
            ├── form「当前 flow 模板信息」
            │   ├── 字段：名称(→flow.name)、scope(→flow.scope)、id、内置示范
            │   └── actions：保存(→flow.save)、恢复默认(→flow.reset)、删除(→flow.remove)
            ├── list「步骤列表」（summary: N 步）
            │   ├── action：添加步骤(→flow.step.add)
            │   └── items：步骤 N
            │       ├── 字段：id / 标题 / 提示（→flow.step.<i>.id|title|hint）
            │       └── actions：上移 / 下移 / 删除（→flow.step.<i>.up|down|remove，带 disabled）
            └── list「批次类型」
                ├── action：新建类型(→flow.type.new.create)
                └── items：类型（actions：保存 / 删除 → flow.type.<id>.save|remove）
```

一次典型链路（agent 只需要看树 + 点控件）：

1. `read_semantic_tree` → 直接看到「flow 模板配置 / 步骤列表 / 2 步（开发、自我复审）/ 保存按钮可用」；不需要读整页 a11y 大纲。
2. `act_page { action:'click', target:{ agentId:'flow.step.1.title' } }` → 点真实输入框聚焦；`input` 改标题。
3. `act_page { action:'click', target:{ agentId:'flow.save' } }` → 走原组件的 `saveFlowDraft`（同一 handler、同一校验/状态）。
4. 再 `read_semantic_tree` 核对新值（fields.value 是组件 state 的只读投影）。

## 约束 / 设计边界

- **ID 局部化**：语义节点 `id` 只在树里做展示 / 定位用，不是全局注册表键；字段真正绑定的是 `data-agent-id`（也只在页面 DOM 里唯一）。不引入 Field Registry / 全局 Component ID。
- **只读**：语义快照不会反向写状态；任何修改必须经 `act_page` 触达真实控件。
- **不是 DOM 树**：节点由开发者按业务上下文组合（view 内声明），不自动从 DOM 推断；可以跨多个 React 组件，也不要求和 DOM 层级一致。
- **值来自当前渲染**：`fields.value` 是渲染期 state 投影，操作后要再读一次（天然一致，不另存一份）。
- **未覆盖**：本示范只接入了 `FlowTemplatesView`；其他 view（ModelConfigView / 服务 / 维护 / 循环模式 / 用量等）可照同一模式补 `data-agent-id` + `useSemanticView`。引导（`guide_page`）与业务能力（`capabilities`）保持现状，不动。

## 验证

- 单测：
  - `apps/diy2/tests/semanticTree.test.tsx`：骨架派生（page → area → view、open/active state）、`useSemanticView` 注册挂到对应 view、target = 真实 `data-agent-id`、卸载清空快照；
  - `pkgs.ts/app/diy2-runtime/tests/page-bridge.test.ts`：`semantic.snapshot` 命令路由（只发给报了 `semantic` 的页面）与回包。
- lab 实测（`./sha.sh lab --app diy2`）：打开设置 → flow 模板，确认控件带 `data-agent-id`、语义快照包含上面的领域结构；通过页面助手 `read_semantic_tree` / `act_page` 走一遍读 → 改 → 存 → 再读。
