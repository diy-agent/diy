# 输入框：键盘提交经验与组件化盘点

> 状态：定稿（2026-12-17）· 写任何带 `Enter` 提交的输入框前先看这一篇；视觉规范在 `docs/standards/design.md`，规范总表在 `docs/standards/README.md`（`ui-enter-ime`）。

## 硬约定：Enter 提交必须排除输入法组合态

**中文拼音选词时按下的回车（`isComposing === true`）是「上屏」，不是「提交」。**

- 根因：`onKeyDown` 只判 `event.key === 'Enter'`，拼音选完词那一下回车落进提交分支 → 半截话被自动提交、输入框清空收起（2026-12-17 用户实测，PR #1049 修的是批次修改要求输入框）。
- 修法：普通输入框统一用 `@diy-agent/agent-ui` 的 `useEnterSubmit`（`pkgs.ts/ui/agent-ui/src/enter.ts`）：`const enter = useEnterSubmit({ onSubmit, onCancel?, multiline?, modifierOnly? }); <Input {...enter} />`。它返回 `onKeyDown` / `onCompositionStart` / `onCompositionEnd`，自动排除 IME 组合态（`isImeComposing(event)` 看 `nativeEvent.isComposing`，并记 compositionstart..end）。
- 对话输入区用 `useComposer`（内部是 `isSubmitKey`，`pkgs.ts/ui/agent-ui/src/composer.tsx:10`）；Lexical 输入框（`Surface.tsx::handleKey`）走原生事件，自己写 `if (event.isComposing) return;`。
- 行为约定：
  - 对话大输入框（composer）：`Enter` 发送 / `Shift+Enter` 换行；
  - 一句话的单行输入 / 行内改名：`Enter` 提交 / `Esc` 取消 / 失焦提交；
  - 多行表单（修改要求、回答）：`Enter` 提交 / `Shift+Enter` 换行（`multiline: true`）；只认修饰键的用 `modifierOnly: true`（`Cmd/Ctrl+Enter`）。
- 验收：组合态（`KeyboardEvent('keydown', { key: 'Enter', isComposing: true })`）回车不许触发提交、输入框与草稿要保留；非组合态回车提交一次并收起。现成测试：`pkgs.ts/ui/agent-ui/tests/composer.test.tsx`、`pkgs.ts/ui/agent-ui/tests/enter.test.tsx`、`pkgs.ts/ui/entity-chat/tests/dialogEnterIme.test.tsx`、`pkgs.ts/ui/entity-chat/tests/batchNotesIme.test.tsx`。

## 怎么查（改输入框前后各跑一遍）

```bash
rg -n "'Enter'" pkgs.ts apps -g '*.tsx' -g '*.ts' -g '!**/*.test.*'
rg -n "isComposing|useEnterSubmit" pkgs.ts apps -g '*.tsx' -g '*.ts'
```

出现 `event.key === 'Enter'` 而没有同文件的 `isComposing` / `useEnterSubmit` / `isSubmitKey`，就是可疑点。

## 全仓盘点（2026-12-17，main）

### 有 Enter 提交行为的输入框

| 位置 | 控件 / 场景 | 键盘行为 | IME 守护 | 说明 |
|---|---|---|---|---|
| `pkgs.ts/ui/agent-ui/src/composer.tsx:10,37,83` | `useComposer` + `AgentComposer`（无皮肤对话输入区） | `Enter` 发送 / `Shift+Enter` 换行 | ✓ | 公共实现；`isSubmitKey` 也在这里 |
| `pkgs.ts/ui/agent-ui-shadcn/src/composer.tsx:34` | `AgentComposerShadcn` | 复用 `useComposer` | ✓ | 只换外观，行为同一份 |
| `pkgs.ts/ui/entity-chat/src/surfaces/shadcn/Surface.tsx:1574,1627` | Lexical 对话输入框（`handleKey`） | `Enter` 发送 / `Shift+Enter` 换行；slash 菜单开着时 Enter/Tab 是选菜单项 | ✓（`event.isComposing`） | 走 Lexical 原生事件命令，不复用 `useComposer` |
| `pkgs.ts/ui/entity-chat/src/components/ChatName.tsx:107-113` | `EditableName` 就地改名（`Input`） | `Enter` 提交 / `Esc` 取消 / 失焦提交 | ✓（`useEnterSubmit`） | 与 `ModelConfigView::RenameInput` 同一口径 |
| `pkgs.ts/ui/entity-chat/src/components/Dialogs.tsx:160-165` | 新建任务弹窗的任务名（`Input`） | `Enter` 提交 | ✓（`useEnterSubmit`） | 有 `dialogEnterIme.test.tsx` |
| `pkgs.ts/ui/entity-chat/src/components/BatchPanel.tsx:263-266` | 批次「提修改要求」（`Textarea`） | `Enter` 提交 / `Shift+Enter` 换行 | ✓（`useEnterSubmit({ multiline: true })`） | PR #1049 修的就是这里，有 `batchNotesIme.test.tsx` |
| `pkgs.ts/ui/entity-chat/src/components/BatchPanel.tsx:316-320` | 需求现场编辑（原生 `textarea`） | `Esc` 取消 / `Cmd(Ctrl)+Enter` 保存 | ✓（`useEnterSubmit({ modifierOnly: true })`） | 原生 `textarea` 未走组件层 |
| `apps/diy2/src/workbench/ModelConfigView.tsx:745-754` | 账号改名 `RenameInput`（原生 `input`） | `Enter` 提交 / `Esc` 取消 / 失焦提交 | ✓（`useEnterSubmit`） | 本轮补上守卫（原先缺） |

### 不处理 Enter 的输入框（按钮 / 表单提交，无需 IME 判定）

- `pkgs.ts/ui/entity-chat/src/components/AskCard.tsx:485,508,592,612`（`Textarea` / `Input` 回答表单）
- `pkgs.ts/ui/agent-ui/src/chat.tsx:264,288,303,311` 与 `pkgs.ts/ui/agent-ui-shadcn/src/agent-chat.tsx:242,258,266`（ask 区表单）
- `pkgs.ts/ui/a2ui/src/A2uiRichView.tsx:277,550,557,572,593,786`（A2UI 表单 / 搜索过滤框）
- `pkgs.ts/ui/entity-chat/src/components/ChaosPanel.tsx:141`（自定义剧本，按钮提交）
- `pkgs.ts/ui/entity-chat/src/components/Dialogs.tsx:63,73`（新建项目弹窗）
- `pkgs.ts/ui/entity-chat/src/components/BatchPanel.tsx:123`（git 现场字段）
- `pkgs.ts/ui/entity-chat/src/components/ModelSelectPanel.tsx:446`（搜索过滤）
- `pkgs.ts/ui/entity-chat/src/surfaces/shadcn/Surface.tsx:1821`（自定义工作规范 `Textarea`，按钮保存）、`:1932`（技能过滤框）
- `apps/diy2/src/workbench/CompactConfigView.tsx:93,112`（数字输入，按钮保存）
- `apps/diy2/src/workbench/ModelConfigView.tsx:258,923,1292`（搜索 / 筛选 / 表单字段）

### 不是输入框的键盘处理（`role="button"` / 行：`Enter`/`Space` 切换，不过 IME）

`JobsChip.tsx:270`、`ListRow.tsx:71`、`TraceLedger.tsx:1687`、`BatchPanel.tsx:516`。

## 抽象结论（能抽什么、不放哪）

1. **已抽好（普通输入框）**：`@diy-agent/agent-ui` 的 `useEnterSubmit` + `isImeComposing`（`src/enter.ts`）—— 收「Enter 提交 / Esc 取消 / IME 组合态不提交」；`ChatName` / `Dialogs` / `BatchPanel`×2 / `ModelConfigView::RenameInput` 都改用它，单行 / 多行 / `modifierOnly` 三种口径由参数区分。**不放 `@diy-agent/ui-shadcn`** —— 那个包只收原样 registry 组件（`docs/standards/design.md` §6），带键盘约定的组合件不属于它。
2. **已抽好（对话输入区）**：`useComposer` + `isSubmitKey`，shadcn 皮肤 `AgentComposerShadcn` 复用同一 hook。新写对话输入区直接用它，别再手写 Enter/IME 判定。
3. **不建议抽整个输入框组件**：各处行为差异是真实的（单行改名 Enter/Esc/blur、弹窗 Enter only、多行修改要求 Enter 提交 + Shift 换行、需求编辑 Esc + Cmd/Ctrl+Enter、Lexical 富文本带 slash 菜单），硬抽一种只会到处传布尔开关。
4. **遗留（不属输入框键盘范围）**：手写原生 `<input>` / `<textarea>` 仍有多处（`CompactConfigView`、`ModelConfigView`、`ModelSelectPanel:446`、`Surface:1932`、`BatchPanel:316`、`A2uiRichView`），与 `docs/standards/design.md` §8「不手写 input」不符；留给后续清理。
