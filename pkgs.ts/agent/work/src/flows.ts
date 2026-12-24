// flows.ts —— 纯 flow 判据的转发（真源已并进 @diy-agent/protocol 的 flows.ts）。
//
// 为什么搬去 protocol（批 22 / u65，依赖倒置）：`work-tools` 的 barrel 也要值导入这些纯函数
// （`batch action=step` 算步骤、摘要带 flow），而工具包 barrel 的值导入闭包不许经过域包
// （`@diy-agent/work` 在 check-barrel-closure 的域包名单里）。搬到中立契约包后：
//   · 形状 + 纯判据 → @diy-agent/protocol（protocol/flows.ts）
//   · 存储 + 闸门接线 → @diy-agent/work（store.ts 从这里取 flowGateError）
//   · 文件读写 → @diy-agent/diy2-runtime
export {
    batchFlowView,
    batchTypeOf,
    BUILTIN_BATCH_TYPE_IDS,
    BUILTIN_FLOW_IDS,
    DEFAULT_BATCH_TYPE_ID,
    defaultFlowsConfig,
    deriveBatchStatus,
    flowDefOf,
    flowGateError,
    flowIdOfBatchType,
    flowResetsOnTypeChange,
    gatePendingSteps,
    isBuiltinBatchTypeId,
    isBuiltinFlowId,
    isValidFlowId,
    nextFlowState,
    parseFlowsConfig,
    rejectFlowState,
    rejectTargets,
    skipFlowState,
    statusWithFlow,
} from '@diy-agent/protocol';
export type { BatchFlowFacts, BatchStatus, FlowRejectRecord } from '@diy-agent/protocol';
