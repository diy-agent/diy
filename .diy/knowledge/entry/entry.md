---
desc: 实例三态（**先问：操作谁的数据 / 谁看 UI**）
updated: 2026-12-20
---

## choose

**先问「操作谁的数据、谁看 UI」**：

- 真实生产数据（`~/.diy2`）→ 只读走 `run_code` 的 `api.*` / `diy2` 运维命令；不改数据根、不杀进程，重启留给用户。
- worktree 开发 / 实验 → `./sha.sh lab --app diy2`（隔离数据根 `run/diy2/lab`）；示例数据用 `./sha.sh seed`。
- 「某能力怎么调」→ `apiHelp()`（RPC 全量签名，唯一真源）或 `diy2 --help`（运维面）。

## entry

现行入口：`diy2`（运维 CLI：list / stop / port / home / web / facts / runs / usage / sessions / traces / ops / service）· `./sha.sh lab --app diy2`（开发实例）· `run_code` 的 `api.*`（功能主面）。**旧客户端 `diy` / `./diy.sh` 已删（#73，2026-12）**——以它们为口径的文档一律过期。

## prod

生产 = 全局 `diy2`（数据根 `~/.diy2`）：`diy2 home` 看数据根 · `diy2 list` 列本机实例 · `diy2 port` 取当前数据根端口 · `diy2 web` 前台起服务（已有实例→复用）。

## dev

`./sha.sh lab --app diy2`（= `apps/diy2/sha.sh dev`）：单端口、无 Electron，浏览器开 `app.port`；数据根 `run/diy2/lab`（本 worktree 内，`.gitignore` 排除）；`./sha.sh sync` 建数据根并投影真配置。

## data-root

数据根只认显式值：生产 `~/.diy2`；lab `<worktree>/run/<app>/<label>`。别把 `~/.diy2` 传给 lab（也不要把 lab 数据根当生产）。

## permission

`test` / `lab` 由 agent 自由起停；**生产实例（`~/.diy2`）不动**：不杀、不重启、不改数据根（判据与例外见 `rule/dev#instance-lifecycle`）。

## verify

lab 起来后看 `app.port`；`diy2 home` / `diy2 port` 可确认本数据根的实例。数据根/变体验证别靠猜，读 `rule/dev#instance-lifecycle`。
