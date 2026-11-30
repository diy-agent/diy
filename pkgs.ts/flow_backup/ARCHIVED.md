# 已存档（2026-11-30）

这个包原叫 `@diy-agent/flow`，是 diy1 时代的工作流内核：定义 DSL + 泳道容器（单指针 / 打回）
+ 插件槽 + guard 求值 + 转移执行器 + 轨迹折线投影。

**用户 2026-11-30：「可以新做，老 flow 先改名 flow_backup，作为参考」。**

所以：
- 它**不再是新工作流的实现基础** —— 新的工作流在 `pkgs.ts/workflow`（数据蓝图，节点是 bot）
- 但 `apps/diy-app`（Electron）里还有旧接入（`src/main/workflows/*`），所以它仍然参与构建
- 包名改成 `@diy-agent/flow-backup`，避免新代码误 import

## 留作参考的部分

| 文件 | 值得抄的 |
|---|---|
| `src/define.ts` | 定义 DSL 的形状（节点 / 转移 / guard） |
| `src/container.ts` | 泳道容器：单指针推进 + 打回 |
| `src/eval.ts` | guard 数组求值（与 / 或） |
| `src/execute.ts` | 转移执行器的边界（不碰存储 / 不渲染 / 不调度） |

新工作流 v1 刻意**不做**折线 / 画布 / 条件分支 —— 见 `docs/plans/2026-11-30-workflow-v1-research.md`。
