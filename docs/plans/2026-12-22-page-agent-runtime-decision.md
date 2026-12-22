# 页面 Agent 运行时选型：借鉴两份报告 → 对比实验 → 使用决策（2026-12-22）

> 状态：草稿（调研 / 决策记录；第一版已按此实现于批 15 / commit d42574bf3）

输入：用户贴的两份报告（ChatGPT「In-Page Agent 技术选型与研究方向」+ Doubao 的库清单）。
做法：先读候选库的 npm 包（dist 源码 / 类型 / README），再做一组可重复的定位实验（/tmp 里装着跑，
脚本已归档到 `docs/plans/2026-12-22-page-agent-addressing-exp/`），最后给出分层决策。
**本轮没有改任何产品代码。**

## 0. 结论（先看这三条）

1. **分层采纳，不做「一个包全包」**：Capability 自建 Registry（API 对齐 WebMCP，先不依赖浏览器原生 / polyfill）；
   Observations 用 **@smidge/sightline** 主导；Interaction（Locator / Resolver / Executor / Verifier）**自研**；
   Guidance 继续用 driver.js。`@page-agent/page-controller` **保留但不做架构中心**（快照不用它的了）。
2. **动态 index 必须退场**：实验里 PageController 的「旧 index + act 前 updateTree」在 6 个场景里
   **3 次误点到别的元素**（重排点错行、弹窗时点到「关闭」、异步插入后点到新按钮）。
3. **执行寻址要「条件」不要「元素」**：优先级 `data-agent-id` → `role + accessibleName (+ within)` →
   label/text/placeholder → 观察引用 Sightline ref（短命）→ CSS selector 兜底；**必须做唯一性校验**
   （Sightline 自带的 `find(name)` 多匹配时静默取第一个 → 重名按钮时点到别的卡片）。

## 1. 实证数据

### 1.1 定位对比实验（6 场景 × 策略）

- 夹具 + 脚本 + 原始结果：`docs/plans/2026-12-22-page-agent-addressing-exp/`（`harness.ts` 是浏览器侧 runner，
  `run.mjs` 用 playwright-core 起系统 Chrome / fixture.html / results.json）。
- 策略说明：
  - **PageController-index**：复刻我们 `page-bridge.ts` 的现状 —— `getBrowserState()` 取编号 → 页面变化 →
    `updateTree()` → `clickElement(旧编号)`。
  - **Sightline(resolve ref)**：快照给 `[ref=eN]` → 变化后用 `s.resolve(ref)` 再核一下可见性。
  - **Sightline(find name)**：变化后用 `s.find(name, role)`。
  - **Locator(...)**：自研语义 Locator —— 解析（agentId / role+name / within / text）→ 变化后**重解析** →
    0 个 not-found、1 个 found、多个 ambiguous（拒绝执行）、不可见 stale。

| 场景 | PageController-index | Sightline resolve(ref) | Sightline find(name) | 自研 Locator |
|---|---|---|---|---|
| S1 重挂载（同结构重建） | ✅ 成功 | ⚠️ stale（拒绝，安全） | ✅ 成功 | ✅ agentId / role+name |
| S2 列表重排 + 插入新行 | ❌ **点了 edit-C**（要 edit-B） | ✅ 成功（ref→edit-B） | ❌ **点 edit-D** | ✅ agentId；✅ within；role+name 初始就 ambiguous |
| S3 重名「删除」×2 | ✅ 成功 | ✅ 成功 | ❌ **点 del-1**（要 del-2） | role+name → ambiguous；加 within → ✅ |
| S4 弹窗（背景 aria-hidden） | ❌ **点了「关闭」** | ⚠️ stale（shown=false 拒绝） | ✅ not-found（安全） | agentId → stale；role+name → not-found |
| S5 异步插入新按钮 | ❌ **点了新按钮 new** | ✅ 成功 | ✅ 成功 | ✅ agentId / role+name |
| S6 无 role 的 div（onclick） | ✅ 成功 | —（Sightline 默认 capture=null） | infer=true 时 ✅ 列出「生成」 | ✅ agentId；✅ text；role+name 找不到 |

小计（能执行/安全拒绝）：

- PageController-index：6 场景 3 成功、**3 误定位**（没有一次是靠安全拒绝兜住）。
- Sightline resolve(ref)：3 成功、2 stale（安全）、1 缺失（S6 默认快照看不到）。
- Sightline find(name)：3 成功、2 误定位、1 安全 not-found（find 不查唯一）。
- 自研 Locator（agentId 有就有）：有 agentId 时全对；无 agentId 靠 role+name（唯一时对、重名时 ambiguous）、
  再加 within 语境后全对。

### 1.2 真实页面底噪（diy2 lab，`http://127.0.0.1:54315/`，1280×900）

| | 耗时 | 输出字符 |
|---|---:|---:|
| Sightline `capture()` | **9.1 ms** | **1,605**（a11y 大纲，预算内） |
| PageController `getBrowserState()` | 315.8 ms | 10,940（简化 DOM，带 id/type 等一堆属性） |

Sightline 输出样例（节选）：`button "上下文占用 0% 0%" [collapsed, opens dialog] [ref=e31]`、
`tabpanel → main → textbox "和这个实体对话…（@ 选 bot、粘贴/拖入图片）" [empty] [ref=e28]`。
**同一屏，字符少 6.8 倍、耗时少 35 倍。**

## 2. 候选库评估（读过源码 / 类型 / README）

| 包 | 版本/许可 | 实际是什么 | 判定 |
|---|---|---|---|
| `@smidge/sightline` | 0.2.1 / MIT，无依赖 | in-page a11y 大纲：`createSightline({skip,refs,infer,maxChars,annotate,…})` → `capture/resolve/find/highlight/watch/track`；`RefRegistry` 用 WeakMap+WeakRef（元素一换节点 ref 就失效=stale）；不读输入值；只显示打开的 dialog；watch 有 150ms/250ms settle；预算默认 6000 字 | **Observation 层采用**；`resolve` 只查 `isConnected`，**要自己补可见/唯一校验**；`find` 不做唯一性 |
| `@aralroca/gui-agent` | 0.7.0 / MIT | WebMCP：`defineTool({name,description,inputSchema,annotations,execute})` + polyfill 注册到 `document.modelContext`；自带 `GuiAgent` loop（LLM 驱动）、`DomSnapshotter`（refs）、`confirm`（HITL）、visualizer；DOM 工具 read_page/click/fill/select_option/wait_for_text | **借鉴** API 形状与 confirm/readOnlyHint 思路；**不整体引入**（有自己一套 LLM loop，WebMCP draft 还在变） |
| `@classic-homes/page-agent-core` | 0.5.2 / MIT，无依赖 | `registerAgentTarget` + `data-agent-id/label/kind/description` 扫描；`resolveTarget({id}｜{text,within,section})`（多个匹配返 `ambiguous`、最多 8 候选）；`measureVisibility`（sticky/弹窗/agent 自身 UI 遮挡，纯函数 `computeVisibility`）；`executePageCall` 单一入口校验 | **借鉴**：`data-agent-id` 约定 + `within` + `ambiguous` 语义 + 可见性/遮挡测量（我们的浮窗会挡目标） |
| `dom-to-locator` | 1.0.0 / BSD-3 | `generateLocator(el)` → Playwright 风格 selector 字符串（testid→role/name→placeholder→label→text→css） | **只当调试参考**，不进核心（存字符串不如存结构化 Locator） |
| `@w3c/webmcp-polyfill` | 0.2.2 | `document.modelContext.registerTool(...)`（仅 secure context） | 以后接浏览器原生 WebMCP 时用；**现在不依赖** |
| `dom-accessibility-api` | （上次调研） | `computeAccessibleName / getRole / isInaccessible / isDisabled` | **按需引入**（只对候选元素算）；不为整页打可访问名 |
| `aria-query` / `@medv/finder` | | 角色元数据表 / CSS selector 兜底 | **暂不引入**（两份报告也都降级处理） |
| `driver.js` | 在用 | 分步指引 + 高亮 | **继续用**（Guidance 层不动） |

## 3. 使用决策：四层各自「直接用 / 借鉴 / 自研」

| 层 | 做什么 | 决策 |
|---|---|---|
| **Capability** | 业务能力注册、发现、权限、确认、执行 | **自研最小 Registry**（`name/description/inputJsonSchema/annotations{readOnlyHint}/execute` + `confirm` 闸门）；形状对齐 WebMCP；不依赖 `document.modelContext`；以后加 adapter。（借鉴 gui-agent 的 defineTool/confirm、WebMCP 草案） |
| **Observation** | 页面理解、变化、用户交互 | **直接用 Sightline**（capture/watch/track）；`skip` 填 `[data-page-assistant-root]`；`annotate` 可选（补 disabled 原因）。**不再用 PageController 的快照给模型**。 |
| **Interaction** | 定位、解析、执行、验证 | **自研 Locator / Resolver / Executor**：Locator 是条件不是元素；`agentId → role+name(+within) → label/text → 观察 ref（短命）→ CSS`；**唯一性**（0 not-found / 1 found / >1 ambiguous）；**可见性/可操作校验**（aria-hidden、inert、getClientRects=0、disabled）；结果分 `executed` vs `verified`。执行原语可先用 PageController 的 `clickElement/inputText/selectOption/scroll` 或直接 DOM 事件（合成事件边界照旧：文件选择/剪贴板/权限走宿主适配）。 |
| **Guidance** | 高亮、指引、scroll、遮挡 | 继续 driver.js；借用 page-agent-core 的**遮挡/可见性测量**思路（sticky 头、被浮窗挡住、behind_dialog）。 |

**不要同时跑两套观察系统**：快照统一走 Sightline（PageController 只留动作原语）。

## 4. 下一步改造清单（等验收/拍板，还没动）

1. `data-agent-id` 约定落地：主壳关键动作先铺；动态列表用业务 id（`item:${id}:edit`），不用数组下标。
2. `page-bridge.ts`：`a11y.snapshot` 换 Sightline `capture()` 文本；`usePageBridge` 不再用 PageController 快照。
3. `act_page` / `page.act` 改 `target`（`agentId` | `role`+`name`+`within` | `text`），保留 `index` 兼容但降级；
   解析器做唯一性 + 可见性校验；返回 not-found / ambiguous / stale 语义。
4. 最小 `CapabilityRegistry`（defineTool + confirm + readOnlyHint）+ 页面助手会话里的页面能力出口。
5. 可选：`dom-accessibility-api` 只对候选元素算 accessible name（替换自研的简化 name 函数）。

## 5. 复现

- 夹具与结果：`docs/plans/2026-12-22-page-agent-addressing-exp/{fixture.html,harness.ts,run.mjs,results.json}`
  （依赖装在 `/tmp/lib-study`；`harness.ts` 用 esbuild 打成 IIFE 后 `node run.mjs`）。
- 真实页面对比脚本：`/tmp/lib-study/exp/real.mjs`（打开 lab 54315 → 注入 bundle → 各跑一次 capture/getBrowserState）。
