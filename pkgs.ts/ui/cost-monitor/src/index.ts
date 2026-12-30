// @diy-agent/cost-monitor —— 花费监控包。
//
// 导出面：分析面板组件 + 数据契约 + 纯函数口径（过滤 / 聚合 / 格式化）。
// 数据来自宿主的 `/api/cost/analysis?scope=chat|all`（见 apps/diy/server/cost-analysis.ts）。

export { CostMonitorPanel } from './CostMonitorPanel';
export type { CostMonitorPanelProps } from './CostMonitorPanel';
export * from './derive';
export type {
    CostAnalysisData,
    CostAttr,
    CostContextCompaction,
    CostContextSegment,
    CostRequest,
    CostScope,
    CompactionBacktest,
    CompactionBacktestPolicyResult,
} from './types';
