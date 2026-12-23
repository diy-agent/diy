---
desc: 历史档案：yaml 事实库已退役（内核 @diy-agent/facts 代码暂留、无数据消费者）
updated: 2026-12-23
---

## retired

yaml 事实库（`knowledge/facts/*.yaml`）已于 2026-11-19 退役；知识真源是 `.diy/knowledge/**/*.md`（读：`vars.docs` + `fd` / `rg` / `read`；写：直接改 md + `writeIndex`，见 `facts/cli.md`）。

内核代码仍在 `pkgs.ts/core/facts/`（维护时才看：`claim` / `env-axis` / `single-impl` / `tasklib-inherit` / `generated` 等规则见其 AGENTS.md 与测试）。
