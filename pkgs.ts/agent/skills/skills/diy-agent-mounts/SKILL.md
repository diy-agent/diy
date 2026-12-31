---
name: diy-agent-mounts
description: 可挂载上下文资源（mount / unmount / mount_list）：怎么把现成资源（如 skill:<名>）挂进 vars.mounts 随增量投递。
---

# diy-agent-mounts —— 可挂载上下文资源

要把现成的资源（如 `skill:<名>`）挂进上下文时：

1. 先 `mount_list` 看可挂什么（**别猜 id**）；
2. 再用 `mount` / `unmount`；
3. 挂上的项进 `vars.mounts`，随下一步增量投递，不要自己拼路径读文件。

单条挂载值有大小上限（同 read 工具 64KB / 2000 行）：超限会被截断并带截断说明 ——
要全文用 `read` 读源文件，别硬挂大文件。

技能 frontmatter 写 `auto-mount: true` 的技能在注册后会默认自动挂上（用户仍可显式 unmount）。
