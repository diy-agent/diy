---
name: diy-agent-guard
description: 保命契约（diy 生产实例绝不可杀 / 判据看数据根 / 禁止无差别 pkill）—— 动进程、重启、清理实例前必读。
---

# diy-agent-guard —— 保命契约

diy 的界面与服务进程和本地 agent 跑在同一台机器上。生产实例（数据根 `~/.diy`）等于宿主，绝不可杀 ——
杀了就是自杀：界面白屏、进程被 SIGKILL 不留日志。

你自己 agent 起的实例（dev / 测试，数据根指向 worktree 或 `/tmp`）尽管收 —— 按精确 pid 杀，连它的子进程一起；
别的 agent 起的实例不归你动。

判据看数据根（`ps eww -p <pid> | grep -o 'DIY_HOME=[^ ]*'`），别按命令行 / 路径判（同一个 build/lab 既可能是生产也可能是自建）。

禁 `pkill -9 -f electron` / `killall` 这类无差别指令（会捎带生产实例）；需重启生产 diy 时交用户手动操作。
