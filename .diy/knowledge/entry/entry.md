---
desc: 实例三态（**先问：操作谁的数据 / 谁看 UI**）
updated: 2026-12-20
---

## choose

**先问「操作谁的数据、谁看 UI」**：

- 真实生产数据（`~/.diy`）→ 只读走 `run_code` 的 `api.*` / `diy` 运维命令；不改数据根、不杀进程，重启留给用户。
- worktree 开发 / 实验 → `./sha.sh lab --app diy`（隔离数据根 `run/diy/lab`）；示例数据用 `./sha.sh seed`。
- 「某能力怎么调」→ `apiHelp()`（RPC 全量签名，唯一真源）或 `diy --help`（运维面）。

## entry

现行入口：`diy`（统一命令：`diy app` 起 Electron 窗口 · `diy web` 起服务 · 运维子命令 list / stop / port / home / web / migrate-home / runs / usage / sessions / traces / ops / service）· `./sha.sh lab --app diy`（开发实例）· `run_code` 的 `api.*`（功能主面）。**命令名已统一 `diy`（2026-12-24）；diy1 旧客户端 `./diy.sh` 已删（#73，2026-12）**——以它们为口径的文档一律过期。

## prod

生产 = 全局 `diy`（数据根 `~/.diy`）：`diy home` 看数据根 · `diy list` 列本机实例 · `diy port` 取当前数据根端口 · `diy web` 前台起服务（已有实例→复用）。

## dev

`./sha.sh lab --app diy`（= `apps/diy/sha.sh dev`）：单端口、无 Electron，浏览器开 `app.port`；数据根 `run/diy/lab`（本 worktree 内，`.gitignore` 排除）；`./sha.sh sync` 建数据根并投影真配置。

**一句话 `lab` = 起 lab 并只回三样**（①地址 ②用途 ③怎么停）；不顺手排障 / 不改数据（日志警示附一句就够）。

**lab 数据是临时实验数据**：随时可 clean、可用生产数据覆盖（拷 `~/.diy` 库到 lab 数据根）—— 不为 lab 数据惜命、不犹豫清理重建（动之前报一声）。

## data-root

数据根只认显式值：生产 `~/.diy`；lab `<worktree>/run/<app>/<label>`。别把 `~/.diy` 传给 lab（也不要把 lab 数据根当生产）；反向可以 —— 把生产数据拷进 lab 做实验（lab 是可弃的副本）。

## permission

`test` / `lab` 由 agent 自由起停；**生产实例（`~/.diy`）不动**：不杀、不重启、不改数据根（判据与例外见 `rule/dev#instance-lifecycle`）。

## verify

lab 起来后看 `app.port`；`diy home` / `diy port` 可确认本数据根的实例。数据根/变体验证别靠猜，读 `rule/dev#instance-lifecycle`。
