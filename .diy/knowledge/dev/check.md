---
desc: 提交前唯一检查入口
updated: 2026-12-20
---

## entry

`./sha.sh check` 是父子命令：`check all` 全量 / `check std` 规范类 / `check fast` 快速（tsc + lint + 廉价护栏，跳过迁移产物 e2e 与规范总表）；**不带组只打印用法**。

`check all` = 同步检查 → `tsc -b` 全仓 → oxlint → rpc 浏览器安全 → 一串护栏 → 规范索引。护栏清单看 `sha.sh` 的 `_check_full_body()`（唯一真源，别在这里抄数字 —— 会漂）与 `docs/standards/README.md`（规范表）。

