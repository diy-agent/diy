# 输入框：键盘提交经验与组件化盘点

> 状态：定稿（2026-12-17）· 写任何带 `Enter` 提交的输入框前先看这一篇；视觉规范在 `DESIGN.md`。

## 硬约定：Enter 提交必须排除输入法组合态

**中文拼音选词时按下的回车（`isComposing === true`）是「上屏」，不是「提交」。**

- 根因：`onKeyDown` 只判 `event.key === 'Enter'`，拼音选完词那一下回车落进提交分支 → 半截话被自动提交、输入框清空收起（2026-12-17 用户实测，PR #1049 修的是批次意见输入框）。
- 修法：进键盘处理先 `if (event.nativeEvent.isComposing) return;`（Lexical 的原生事件写 `event.isComposing`）。公共判定 `isSubmitKey` 在 `pkgs.ts/ui/agent-ui/src/composer.tsx:10`。
- 行为约定：
  - 对话大输入框（composer）：`Enter` 发送 / `Shift+Enter` 换行；
  - 一句话的单行输入 / 行内改名：`Enter` 提交 / `Esc` 取消 / 失焦提交；
  - 多行表单（意见、回答）：`Shift+Enter` 换行，提交用按钮（或明确写了 `Cmd/Ctrl+Enter` 的地方）。
- 验收：组合态（`KeyboardEvent('keydown', { key: 'Enter', isComposing: true })`）回车不许触发提交、输入框与草稿要保留；非组合态回车提交一次并收起。现成测试：`pkgs.ts/ui/agent-ui/tests/composer.test.tsx`、`pkgs.ts/ui/entity-chat/tests/dialogEnterIme.test.tsx`、`pkgs.ts/ui/entity-chat/tests/batchNotesIme.test.tsx`。

## 怎么查（改输入框前后各跑一遍）

```bash
rg -n "'Enter'" pkgs.ts apps -g '*.tsx' -g '*.ts' -g '!**/*.test.*'
rg -n "isComposing" pkgs.ts apps -g '*.tsx' -g '*.ts'
```

出现 `event.key === 'Enter'` 而没有同文件的 `isComposing` 判定，就是可疑点。

## 全仓盘点（2026-12-17，main）

### 有 Enter 提交行为的输入框

| 位置 | 控件 / 场景 | 键盘行为 | IME 守护 | 说明 |
|---|---|---|---|---|
| `pkgs.ts/ui/agent-ui/src/composer.tsx:10,37,83` | `useComposer` + `AgentComposer`（无皮肤对话输入区） | `Enter` 发送 / `Shift+Enter` 换行 | ✓（`composing` ref + `nativeEvent.isComposing`） | 公共实现；`isSubmitKey` 也在这里 |
| `pkgs.ts/ui/agent-ui-shadcn/src/composer.tsx:34` | `AgentComposerShadcn` | 复用 `useComposer` | ✓ | 只换外观，行为同一份 |
| `pkgs.ts/ui/entity-chat/src/surfaces/shadcn/Surface.tsx:1574,1627` | Lexical 对话输入框（`handleKey`） | `Enter` 发送 / `Shift+Enter` 换行；slash 菜单开着时 Enter/Tab 是选菜单项 | ✓（`event.isComposing`） | 走 Lexical 原生事件命令，不复用 `useComposer` |
| `pkgs.ts/ui/entity-chat/src/components/ChatName.tsx:103-120` | `EditableName` 就地改名（`Input`） | `Enter` 提交 / `Esc` 取消 / 失焦提交 | ✓ | 行为与 `ModelConfigView::RenameInput` 相同 |
| `pkgs.ts/ui/entity-chat/src/components/Dialogs.tsx:157-167` | 新建任务弹窗的任务名（`Input`） | `Enter` 提交 | ✓ | 有 `dialogEnterIme.test.tsx` |
| `pkgs.ts/ui/entity-chat/src/components/BatchPanel.tsx:260-271` | 批次「提意见」（`Textarea`） | `Enter` 提交 / `Shift+Enter` 换行 | ✓ | PR #1049 修的就是这里，有 `batchNotesIme.test.tsx` |
| `pkgs.ts/ui/entity-chat/src/components/BatchPanel.tsx:319-332` | 批次字段编辑（原生 `textarea`） | `Esc` 取消 / `Cmd(Ctrl)+Enter` 保存 | ✗（未判；带修饰键，风险低） | 原生 `textarea` 未走组件层 |
| `apps/diy2/src/workbench/ModelConfigView.tsx:736-752` | 账号改名 `RenameInput`（原生 `input`） | `Enter` 提交 / `Esc` 取消 / 失焦提交 | **✗ 缺守卫** | **同 PR #1049 的坑，建议补 `if (event.nativeEvent.isComposing) return;`** |

### 不处理 Enter 的输入框（按钮 / 表单提交，无需 IME 判定）

- `pkgs.ts/ui/entity-chat/src/components/AskCard.tsx:485,508,592,612`（`Textarea` / `Input` 回答表单）
- `pkgs.ts/ui/agent-ui/src/chat.tsx:264,288,303,311` 与 `pkgs.ts/ui/agent-ui-shadcn/src/agent-chat.tsx:242,258,266`（ask 区表单）
- `pkgs.ts/ui/a2ui/src/A2uiRichView.tsx:277,550,557,572,593,786`（A2UI 表单 / 搜索过滤框）
- `pkgs.ts/ui/entity-chat/src/components/ChaosPanel.tsx:141`（自定义剧本，按钮提交）
- `pkgs.ts/ui/entity-chat/src/components/Dialogs.tsx:62,72`（新建项目弹窗）
- `pkgs.ts/ui/entity-chat/src/components/BatchPanel.tsx:122`（git 现场字段）
- `pkgs.ts/ui/entity-chat/src/components/ModelSelectPanel.tsx:446`（搜索过滤）
- `pkgs.ts/ui/entity-chat/src/surfaces/shadcn/Surface.tsx:1821`（自定义工作规范 `Textarea`，按钮保存）、`:1932`（技能过滤框）
- `apps/diy2/src/workbench/CompactConfigView.tsx:93,112`（数字输入，按钮保存）
- `apps/diy2/src/workbench/ModelConfigView.tsx:257,921,1290`（搜索 / 筛选 / 表单字段）

### 不是输入框的键盘处理（`role="button"` / 行：`Enter`/`Space` 切换，不过 IME）

`JobsChip.tsx:270`、`ListRow.tsx:71`、`TraceLedger.tsx:1687`、`BatchPanel.tsx:516`。

## 抽象结论（能抽什么、不放哪）

1. **已经抽好的**：对话输入区 —— `@diy-agent/agent-ui` 的 `useComposer` + `isSubmitKey`，shadcn 皮肤 `AgentComposerShadcn` 复用同一 hook。新写对话输入区直接用它，别再手写 Enter/IME 判定。
2. **值得抽（还没抽）**：「Enter 提交判定 + IME 守护」这句话在 4 处各写了一遍（`ChatName` / `Dialogs` / `BatchPanel` / `Surface`），加上 `agent-ui` 的 `isSubmitKey` 共 5 份。建议在 `@diy-agent/agent-ui` 加一个 headless hook（如 `useEnterSubmit({ onSubmit, onCancel?, multiline? })`，返回带 `isComposing` 判定的 `onKeyDown`），`agent-ui` 与 `entity-chat` 都能用；**不放 `@diy-agent/ui-shadcn`** —— 那个包只收原样 registry 组件（`DESIGN.md` §6），带键盘约定的组合件不属于它。
3. **不建议抽整个输入框组件**：各处行为差异是真实的（单行改名 Enter/Esc/blur、弹窗 Enter only、多行意见 Enter 提交 + Shift 换行、批次编辑 Esc + Cmd/Ctrl+Enter、Lexical 富文本带 slash 菜单），硬抽一种只会到处传布尔开关。真要再收一层，只有「行内改名」一种行为高度一致（`EditableName` 与 `ModelConfigView::RenameInput`），但跨包共用要挪到 `agent-ui`，收益有限。
4. **顺手发现、未改**：
   - `apps/diy2/src/workbench/ModelConfigView.tsx:745` 的 `RenameInput` 缺 IME 守护（见上表）；
   - 手写原生 `<input>` / `<textarea>` 仍有多处（`CompactConfigView`、`ModelConfigView`、`ModelSelectPanel:446`、`Surface:1932`、`BatchPanel:319`、`A2uiRichView`），与 `DESIGN.md` §8「不手写 input」不符；不属本次范围，留给后续清理。
