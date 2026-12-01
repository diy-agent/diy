# UI 规范（ui-tokens）

> 主题：界面代码里什么能写、什么只能从组件层与语义变量里取。
> **「该长什么样」的真源是 [`DESIGN.md`](../../DESIGN.md)**，这里只写**判据与自查动作**。
> 总纲见 [`README.md`](./README.md)。

## ui-tokens：只用语义变量与 Tailwind 刻度，不写任意值

**判据**：组件代码里出现下列任一形态即违反（`pkgs.ts/ui/shadcn/src/components/ui/**` 的官方组件在
存量清理前白名单豁免，见下）：

- 任意颜色：`bg-[#…]` / `text-[#…]` / `border-[#…]` / `bg-white/5` / `bg-slate-800`（调色板名只许 DESIGN.md 规定的四档状态色）
- 任意尺寸：`text-[13px]` / `h-[38px]` / `w-[420px]` / `gap-[7px]` / `p-[10px]`
- 任意圆角：`rounded-[7px]`（只用 `rounded-sm|md|lg|xl|2xl|full`）

允许：语义角色（`bg-background` / `text-muted-foreground` / `border-border` / `ring-ring` / `bg-destructive`）、
**同色带透明度**（`bg-foreground/5` —— 语义色的变形，不是任意值）、四档状态色（`emerald` / `sky` / `amber` / `destructive`）、
`h-8` 一族控件高度。

**为什么**：Tailwind 缺 `--color-*` 映射时**不报错、只是不生成规则** —— 任意色值绕过这套机制，暗色下就只剩你自己记得的那处是对的。
尺寸的任意值则是「同一个交互在两面各写一遍」的入口，改一处忘一处。

**正例**：`<div className="border border-border bg-card text-muted-foreground rounded-lg p-4">`。
**反例**：`<div className="border border-[#2a2a2a] bg-[#171717] text-[#888] rounded-[7px] p-[10px]">`。

**怎么查**（review 动作；正式判据待接入 `check-standards`）：

```bash
# 只看业务代码，跳过 shadcn 官方组件（它内部有合法任意值，一次性审计过）
rg -n 'bg-\[#|text-\[#|border-\[#|text-\[[0-9]+px\]|h-\[[0-9]+px\]|w-\[[0-9]+px\]|gap-\[[0-9]+px\]|rounded-\[[0-9]+px\]' \
   apps/ pkgs.ts/ui --glob '!pkgs.ts/ui/shadcn/src/components/ui/**' --glob '!**/dist/**'
```

存量（2026-12-01 快照）：全仓约 160 处，其中大部分在 shadcn 官方组件与历史页面。清理策略同其它棘轮规范：
新代码不许新增，存量按文件递减；全清零后再把这条升成 `机器强判` 并接进 `./sha.sh check`。

## ui-components：先用组件层，控件高度只改一起改

**判据**（两条，都靠 review）：

1. **不许手写**已有组件：`button` / `input` / `textarea` / `select` / 弹窗 / 菜单 / tab 一律用 `@diy-agent/ui-shadcn`。
   手写 = 一份要单独维护的焦点管理与 aria。
2. **控件高度 32px 一族**：`h-8` / `size-8`（图标）/ `size-7`（小）/ `size-9`（大）。要改就一起改 ——
   `button.tsx` / `input.tsx` / `select.tsx` / `tabs.tsx` 是同一个数，只改一处会让表单错位。

**为什么**：这两条是 DESIGN.md §4 / §6 的机器视角。控件高度散落在多个组件文件里，靠人记必然漏。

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
