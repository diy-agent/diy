# UI 规范（ui-tokens）

> 主题：界面代码里什么能写、什么只能从组件层与语义变量里取。
> **「该长什么样」的真源是 [`design.md`](./design.md)**，这里只写**判据与自查动作**。
> 总纲见 [`README.md`](./README.md)。

## ui-tokens：只用语义变量与 Tailwind 刻度，不写任意值

**判据**：组件代码里出现**任意值** `xxx-[…]` 即违反：

- 任意颜色：`bg-[#888]` / `text-[#…]` / `border-[#…]` / `bg-white/5` / `bg-slate-800`（调色板名只许 design.md 规定的四档状态色）
- 任意尺寸：`text-[13px]` / `h-[38px]` / `w-[420px]` / `gap-[7px]` / `p-[10px]`
- 任意圆角：`rounded-[7px]`（只用 `rounded-sm|md|lg|xl|2xl|full`）

**不算违反**：

- **变体选择器** `data-[size=default]:h-8` / `min-[900px]:w-full` / `has-[.x]:` —— 方括号后面跟 `:`，那是「什么时候生效」，不是「用什么值」。
- **同色带透明度** `bg-foreground/5` —— 语义色的变形，不是任意值。
- 四档状态色（`emerald` / `sky` / `amber` / `destructive`）与 `h-8` 一族控件高度。

**为什么**：Tailwind 缺 `--color-*` 映射时**不报错、只是不生成规则** —— 任意色值绕过这套机制，暗色下就只剩你自己记得的那处是对的。
尺寸的任意值则是「同一个交互在两面各写一遍」的入口，改一处忘一处。

**正例**：`<div className="border border-border bg-card text-muted-foreground rounded-lg p-4">`。
**反例**：`<div className="border border-[#2a2a2a] bg-[#171717] text-[#888] rounded-[7px] p-[10px]">`。

### 白名单（唯一的整目录例外）

`pkgs.ts/ui/shadcn/src/components/ui/**` **整目录不判**（用户 2026-12-01 裁）。

那是上游 shadcn 组件，实测只有 7 处任意值，全是组件几何细节 —— 改成 token 会让外观失真：

| 文件 | 写法 | 是什么 |
|---|---|---|
| `switch.tsx` | `w-[32px]` `w-[24px]` `h-[14px]` | 开关轨道的精确几何（Base UI 规格） |
| `checkbox.tsx` | `rounded-[4px]` | 勾选框圆角（比 `rounded-sm` 6px 小） |
| `tooltip.tsx` | `rounded-[2px]` | 箭头小三角 |
| `tabs.tsx` | `p-[3px]` | tab 列表内衬（比 `p-1` 4px 紧） |
| `dropdown-menu.tsx` | `min-w-[96px]` | 菜单最小宽度 |

⚠️ 这是**唯一**的整目录例外 —— 总纲元规则 3 要求「存量一律棘轮，不做整文件豁免」。新增白名单必须过 review，
并在本表补一行理由与数量；不要拿它当「这批文件以后免检」的借口。

### 怎么查

```bash
node scripts/check-ui-tokens.mjs            # 判（超基线即 exit 1，已接 ./sha.sh check all）
node scripts/check-ui-tokens.mjs --list     # 只列：每处命中带 文件:行 与片段
node scripts/check-ui-tokens.mjs --by-file  # 刷新基线（改好了就调小）
node scripts/check-ui-tokens.mjs --self-test
```

**存量基线**：`scripts/ui-tokens-baseline.txt`，按文件钉数、**只许减**（2026-12-01 立项时 73 个文件 / 284 处）。
新文件命中一律红；同一文件涨了也红。确实必须是任意值的，加 `// ui-token-ok: <非空理由>`（本行或上一行），
与 `sync-io-ok` 同一套机制。

**扫描范围**：`apps/` + `pkgs.ts/ui`（排除 `dist` / `build` / `node_modules` / 测试文件 / 上面那个白名单目录）。

## ui-components：先用组件层，控件高度只改一起改

**判据**（两条，都靠 review）：

1. **不许手写**已有组件：`button` / `input` / `textarea` / `select` / 弹窗 / 菜单 / tab 一律用 `@diy-agent/ui-shadcn`。
   手写 = 一份要单独维护的焦点管理与 aria。
2. **控件高度 32px 一族**：`h-8` / `size-8`（图标）/ `size-7`（小）/ `size-9`（大）。要改就一起改 ——
   `button.tsx` / `input.tsx` / `select.tsx` / `tabs.tsx` 是同一个数，只改一处会让表单错位。

**为什么**：这两条是 design.md §4 / §6 的机器视角。控件高度散落在多个组件文件里，靠人记必然漏。

**按钮层级**（review，口径见 design.md §1.5）：`default` 主行动只给「一屏/一行唯一的那颗」
（对话框确认、修改要求行的「收掉」）；列表项一般动作走 `outline`；放弃类（取消/收起）走 `ghost`。
**不要给 `outline` / `ghost` 按钮叠 `text-muted-foreground`** —— 叠了字被压灰，看起来像禁用；
低权重靠 variant 本身表达（ghost 已带 hover 变深）。

**正例**：`<Button size="sm">`；行内辅助动作 `size-5`（20px 热区）。
**反例**：`<div onClick={…} className="h-9 px-3 rounded border">`（手写按钮，没有 focus-visible 环、没有 aria）。

**怎么查**（review 动作）：

```bash
# 改控件高度前，先看全
rg -n '\bh-8\b|\bsize-8\b|\bsize-7\b|\bsize-9\b' pkgs.ts/ui/shadcn/src/components/ui/
# 找手写可交互元素（div/span 带 onClick）
rg -n '<(div|span)[^>]*onClick' apps/ pkgs.ts/ui --glob '!**/dist/**'
```

拿到命中后逐条问：这个元素有焦点环、键盘可达、aria 吗？没有就换成组件层的东西。

## ui-enter-ime：输入框 Enter 提交必须排除 IME 组合态

**判据**（靠 review）：输入框的 `onKeyDown` 用 `Enter` 提交（含 `Esc` 取消、`Cmd/Ctrl+Enter` 保存）时，必须先排除输入法组合态 —— 用公共 hook `useEnterSubmit`（`@diy-agent/agent-ui`）。
手写的 `if (event.key === 'Enter') submit()` 而不判 `isComposing` 即违反：中文拼音选词时的回车是「上屏」，会被当成提交，半截话被自动发出 / 输入框收起（2026-12-17 用户实测，PR #1049）。

行为约定：对话输入区用 `useComposer`（Enter 发送 / Shift+Enter 换行）；单行输入 / 行内改名 Enter 提交 / Esc 取消 / 失焦提交；多行修改要求 Enter 提交 / Shift+Enter 换行（`multiline: true`）；只认修饰键的用 `modifierOnly: true`（`Cmd/Ctrl+Enter`）。全仓盘点与抽象结论见 [`docs/ui-inputs.md`](../ui-inputs.md)。

**正例**：

```tsx
const enter = useEnterSubmit({ onSubmit: commit, onCancel: cancel });
<Input {...enter} />;
```

**反例**：

```tsx
<Input onKeyDown={(event) => { if (event.key === 'Enter') submit(); }} />
```

**怎么查**（review 动作）：

```bash
# 所有 Enter 处理点，逐个看有没有 IME 守护（useEnterSubmit / isSubmitKey / isComposing）
rg -n "'Enter'" pkgs.ts apps -g '*.tsx' -g '*.ts' -g '!**/*.test.*'
# 已用公共判定的地方
rg -n "useEnterSubmit|isComposing|isSubmitKey" pkgs.ts apps -g '*.tsx' -g '*.ts'
```

验收测试的写法与现成样例（`composer.test.tsx` / `enter.test.tsx` / `dialogEnterIme.test.tsx` / `batchNotesIme.test.tsx`）都在 `docs/ui-inputs.md`。
