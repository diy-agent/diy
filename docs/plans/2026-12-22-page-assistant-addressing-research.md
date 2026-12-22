# 页面寻址调研：关键 lib 范例 + astryx 的 agent 适配（2026-12-22）

> 状态：草稿（调研 / 决策记录，结论随批 15 实现再验）

调研对象：ChatGPT 建议里点名 / 我们页面上寻址会用到的几个库（@page-agent/page-controller 1.12.4、
dom-accessibility-api、aria-query、@medv/finder），以及 `/Users/ccc/git-ref/astryx`（HEAD 7245e6a6）
里与 agent 相关的适配。**只读了源码 / README / 类型，没有改代码。**

## 一句话结论

1. **@page-agent/page-controller 已是最贴合 in-page 场景的那一层**：文本化 DOM + 编号 index + 可配属性白名单；
   但它**默认不读 `data-testid` / `data-agent-id`**（`DEFAULT_INCLUDE_ATTRIBUTES` 里没有）—— 要读得从
   `new PageController({ includeAttributes: [...] })` 传。
2. **dom-accessibility-api / aria-query 是「可访问名 / 角色」的标准实现**（W3C accname，WPT 153/159 通过），
   能补上 page-controller 没有算的东西；体量偏大（node_modules 472K / 668K，含 map）。
   **@medv/finder 是纯 CSS selector 兜底**（28K），给不了稳定 ID。
3. **astryx 的 agent 适配不是「给 DOM 打 agent id」那一类**：它把力气花在给 agent 的文档 / CLI / skill
   （AGENTS.md + `~/.agents/skills/astryx/SKILL.md` + MCP）、Chat 组件族、Comments 里的 agent 作者与
   `/` 命令、以及 `@astryxdesign/a11y-spec` 的可访问性契约与 `spoken.ts`（WCAG 2.5.3）。全仓**没有**
   `data-agent-id` 之类约定；`data-testid` 是组件可选 prop（测试用）。

## 1. 库的范例与能用的接口

### @page-agent/page-controller@1.12.4（已在用）

`PageController.d.ts` / `page-controller.js` 读到的关键事实：

- `PageControllerConfig extends DomConfig`：
  `viewportExpansion` / `interactiveBlacklist`（元素或函数） / `interactiveWhitelist` /
  `includeAttributes` / `highlightOpacity` / `highlightLabelOpacity` / `keepSemanticTags` /
  `enableMask`。
- `flatTreeToString` 的 `DEFAULT_INCLUDE_ATTRIBUTES`（约 21 个）：
  `title,type,checked,name,role,value,placeholder,data-date-format,alt,aria-label,aria-expanded,data-state,
  aria-checked,id,for,target,aria-haspopup,aria-controls,aria-owns,contenteditable`
  → **里面没有 `data-testid` / `data-agent-id`**。要让它进快照：`includeAttributes: ['data-agent-id']`。
- 快照输出形状（`flatTreeToString`）：
  `[3]<a role=button>文档 />` 缩进表示父子；**`*[n]` 前缀 = 上次快照之后新出现的元素**（`node.isNew`）。
  普通文本直接列出，只出不带 `highlightIndex` 的文本节点。
- 可交互判定 `isInteractiveElement`：标签白名单（a/button/input/select/textarea/details/summary/label/option/
  optgroup/fieldset/legend）∪ 交互 cursor（pointer/…）∪ 启发式；`data-browser-use-ignore="true"` /
  `data-page-agent-ignore="true"` 的节点整枝跳过（我们目前是靠 `visibility:hidden` 藏助手浮窗）。
- 执行：`clickElement(index)` / `inputText(index, text)` / `selectOption(index, option)` /
  `scroll({down,numPages})`；`updateTree()` 重算树（**每次都会重新按文档顺序编号**），
  `getBrowserState()` = `{url,title,header,content,footer}`。
- 导出的底层件：`dom.getFlatTree` / `dom.flatTreeToString` / `dom.getSelectorMap` /
  `getElementByIndex(index)`（按 index 拿回 HTMLElement，可再读属性）、`clickElement(element)`（按元素）→
  **我们想自己按稳定锚解析，可以拿 selectorMap / getElementByIndex 的 ref 做桥，不必改库。**
- 合成事件：库内 `clickElement(element)` 按 W3C 顺序模拟 pointerover → pointerdown → mousedown →
  focus → pointerup → mouseup → click，仍是 isTrusted=false 的合成事件。

### dom-accessibility-api

- 导出：`computeAccessibleName`、`computeAccessibleDescription`、`getRole`（default）、
  `isInaccessible`、`isDisabled`（`dist/index.d.ts`）。
- 定位：`https://w3c.github.io/accname/` 的 JS 实现（用于测试）。
- 已知缺口（README 自报）：Chrome 153/159 WPT；jsdom 138/159（15 条 `::before { content }` 相关）。
- 用法示例：

```ts
import { computeAccessibleName, getRole } from 'dom-accessibility-api';
const btn = document.querySelector('[data-agent-id="save-document"]')!;
computeAccessibleName(btn); // "保存"
getRole(btn); // "button"
```

### aria-query

- 数据表：`roles` / `aria` / `dom` / `elementRoles` / `roleElements`（`lib/…Map.js`）。
- 读 ARIA 1.2 角色模型：`roles.get('button')` → `{requiredProps, props, …}`；
  `elementRoles.get([{name:'button',attributes:[]}])` → 隐含角色。**不计算名字**，只给模型/映射。

### @medv/finder

- 一个函数 `finder(element, options?)`：最短且**全页唯一**的 CSS selector；
  可配 `root` / `timeoutMs` / `idName` / `className` / `attr` 等。
- 生成的是位置性 selector（`blog > article:nth-of-type(3) .add-comment`）——
  **适合当兜底，不适合当长期 ID**（DOM 结构动了就变）。

## 2. astryx 的 agent 适配（读了哪些、讲了什么）

| 位置 | 是什么 | 我们能借鉴 |
|---|---|---|
| `packages/cli/foundation/agent-docs/*`、`packages/cli/assets/docs/tree/agent-guidance.doc.mjs` | `astryx init` 往 AGENTS.md / CLAUDE.md / GEMINI.md / .cursorrules… 写一个**托管块**（markers + hash 判改动），`init --user` 再写 `~/.agents/skills/astryx/SKILL.md` 并软链到各家 skill 目录 | 给 agent 的提示要「一份渲染源」+ 可检测是否被手改；技能文件写成「不绑版本、只点入口命令」 |
| `plugins/astryx/skills/astryx/SKILL.md` | 技能正文就 3 段：库在这、先 `astryx search`、模板起步不手搭 | skill 写「入口」，不写文档正文（防过期） |
| `packages/cli`（agent 是唯一受众） | CLI 输出按「可导航图」设计（AST-047）、批量 lookup（AST-053）、`astryx mcp` 把所有命令暴露为 MCP tool | 命令面给 agent 用时：结构化 JSON、可定位、一次问多目标 |
| `packages/core/src/Chat/*`（69 文件） | agent 聊天 UI 全套：ChatMessage（user/assistant/system）/ ChatToolCalls（pending/running/complete/error + 耗时 + diff 统计）/ ChatComposer / ChatLayout / ChatMessageStatus | 「agent 在 UI 里长什么样」有现成设计（我们主 app 的 step 卡片可对照） |
| `packages/lab/src/Comments/*` | 评论作者可为 `kind: 'agent'`（方头像 + Agent 徽标）；`CommentComposer` 的 `agentCommands`：输入 `/` 列出可召唤的 agent，发出的评论带 agent chip | 我们 26-12-22 批 12 的页面助手对「agent 出现在用户 UI 里」也可沿用这类身份约定（身份徽标、命令触发） |
| `internal/a11y-spec/` | 内部可访问性契约：按 widget 模式一份规范（`patterns/*.ts`），jsdom/chromium 两套 harness；`spoken.ts` 实现 WCAG 2.5.3（label-in-name）：「可见文字 → 词表（去大小写/标点）→ **按词序整词匹配**，不做子串」 | **我们按可见文字找目标时直接学 `spokenWords` / `saysInOrder`**：`"Sync"` 不该匹配 `"Syncing photos"` |
| `docs/design/agentic-states.md` | 草案（draft）：agent 状态复用既有 user-states / system-states，不新增一套；「不暴露隐藏推理」 | 页面助手状态展示沿用现有状态语汇 |
| 全仓 | 无 `data-agent-id`、`data-astryx-agent` 等 agent 寻址属性；`data-testid` 是组件可选 prop（测试用），`data-astryx-*` 是主题/状态样式钩子 | astryx 没走「应用声明 agent 目标」这条路，这一步还得我们自己定 |

## 3. 对照我们批 12 的现状（读代码后的对照）

- `pkgs.ts/ui/agent-ui/src/page-bridge.ts:111`：`new PageController({})` —— 用默认配置，**快照里没有
  `data-testid` / 任何自定义属性**；<br>要呈现 `data-agent-id` 必须显式 `includeAttributes`。
- `page-bridge.ts:85`：`act` 前先 `await controller.updateTree()` → 编号按文档顺序重排；
  read_page 与 act_page 之间页面一变（弹窗、列表新增），`index` 指的就可能不是同一个元素（漂移）。
- `page-bridge.ts:40-56`：助手浮窗靠 `visibility:hidden` 挡在快照外；page-controller 自己支持
  `data-page-agent-ignore="true"`（整枝跳过，更干净）。
- 指路 `page-guide.ts`（driver.js）：按可见文字 / aria-label / placeholder 找 —— 可换用 astryx 的整词匹配。
- 结构化能力缺口：page-controller **不算 accessible name / role**（只有 HTML 里的 `aria-label` 原文），
  要「Role + Accessible Name」定位需自算 —— 就是 dom-accessibility-api 的 `computeAccessibleName` + `getRole`。

## 4. 若要做「稳定锚」（未定，等拍板）

1. 约定 `data-agent-id`（动态列表用 `item:${id}:edit`），先从主壳关键动作铺。
2. `new PageController({ includeAttributes: ['data-agent-id'], interactiveBlacklist: [...] })`，
   快照里元素就带上 `data-agent-id`。
3. `act_page` 支持 `target`：`agentId` → role+name → 可见文字整词匹配 → 最后才 `index`。
4. 可选：in-page 用 `dom-accessibility-api`（`computeAccessibleName` / `getRole`）补名字和角色。

代价备忘：dom-accessibility-api 472K、aria-query 668K（node_modules 含 map），@medv/finder 28K；
page-controller 本身已有依赖 `ai-motion`。若只做 agentId + 文字匹配，不一定需要引入这些库。
