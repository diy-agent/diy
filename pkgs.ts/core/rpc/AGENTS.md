# @diy-agent/rpc — RPC 协议内核

> 全仓契约见**仓库根 `AGENTS.md`**。npm 发布名 `@diy-agent/rpc`（发布流程见根 `tool.publish`）。
>
> 需求真源是测试：`test/*.test.ts`。

## 正文在知识库，本节只留目录

原先写在下面的 8 条正文已整体迁进**项目知识库**（真源 `.diy/knowledge/rpc/`，多级 markdown；
旧 yaml 事实库 2026-11-19 已退役）。本文件 2.0 KB → 1.3 KB。

| 主题       | 是什么                                                                            | 文件           |
| ---------- | --------------------------------------------------------------------------------- | -------------- |
| `rpc.find` | 包内定位：根入口与子路径 exports / 核 `src/core` / 传输三件套 / CLI 桥 / 发布形态 | `rpc/find.md`  |
| `rpc.rule` | 硬约束：ESM `.js` 扩展名 / **浏览器安全边界（核安全、传输不承诺）** / 发布流程    | `rpc/rule.md`  |

**取法**（知识库挂在 `vars.docs` 的 `.diy/knowledge` 根；用 `fd` / `rg` / `read`）：

- `fd .diy/knowledge/rpc -e md` — 该目录下全部知识
- `read .diy/knowledge/rpc/rule.md` — 看正文（`browser` 一节）
- `rg 关键词 .diy/knowledge` — 跨主题搜

⚠️ **改 `src/core/**`前至少看一次 `read .diy/knowledge/rpc/rule.md`**。最容易破的是两条：
`browser`（Node API 只准进 `transport/**`与`cli/**`——`check-browser`**不覆盖传输层**，写错了它不报）
和`esm-ext`（相对 import 漏 `.js` 时 vite/vitest 绿、`tsc -p tsconfig.build.json` 才红）。
