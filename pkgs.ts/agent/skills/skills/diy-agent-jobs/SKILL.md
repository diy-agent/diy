---
name: diy-agent-jobs
description: 后台作业（bash background / job 账本）的取舍判据 —— 要不要 background、何时前台同步等，调 bash/job 前读。
---

# diy-agent-jobs —— 要不要 background（进 job 账本）看一条

**本轮下一步要不要用它的输出？**

- **要 → 前台同步等**：`./sha.sh check` / `test` / `tsc` / `build` / `npm ci` / `git push` / `gh pr …`
  都是**轮次内的工具步骤**，不是后台任务 —— 后台化只会让 job 结束通知刷屏、状态分散到 job status，
  而你反正要等它的结果才能继续。
- **不要、且它会一直活着 → 才 `background: true`**：起服务给人开窗口看的 `lab` / `staging` / `dev`、
  用户会离开的超长跑、跨轮次才收口的活。

