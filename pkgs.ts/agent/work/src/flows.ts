// flows.ts —— 纯 flow 判据的转发（真源在 @diy-agent/protocol 的 flows.ts）。
//
// 批 22 / u65 起：形状 + 纯判据都放中立契约包（工具包 barrel 也值导入这些纯函数，见 check-barrel-closure）；
// 批 24：批次类型（types）退役 → 工作形式（workForms）+ 工作流（flows，task 级）；批只记当前阶段。
// 这里只做 `@diy-agent/work` 侧的再导出（work / entity-runtime 的历史引用面）。
export {
    ASSESS_STAGE,
    assessTargets,
    batchFlowView,
    BUILTIN_FLOW_IDS,
    defaultFlowCatalog,
    deriveBatchStatus,
    flowById,
    flowGateError,
    isBuiltinFlowId,
    isValidFlowId,
    legacyToCatalog,
    legacyTypeToFlowMap,
    parseBatchFlowState,
    parseLegacyFlowsConfig,
    rejectTargets,
    statusWithFlow,
    transitionFlow,
} from '@diy-agent/protocol';
export type {
    BatchFlowState,
    BatchFlowStepView,
    BatchFlowView,
    BatchStatus,
    FlowCatalog,
    FlowDef,
    FlowEventKind,
    FlowEventRecord,
    FlowIndexFile,
    FlowMove,
    FlowScopeDef,
    FlowStepDef,
    LegacyBatchTypeDef,
    LegacyFlowDef,
    LegacyFlowsConfig,
    WorkFormDef,
} from '@diy-agent/protocol';
