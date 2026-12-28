// flows.ts —— 纯 flow 判据的转发（真源在 @diy-agent/protocol 的 flows.ts）。
//
// 2026-12-28 批（work_batches）彻底退役：flow 游标迁到 Work 级（`work_tasks.flow_current`），
// 批相关的 `BatchFlowState` / `deriveBatchStatus` / `statusWithFlow` 随批退场。
export {
    ASSESS_STAGE,
    assessTargets,
    flowView,
    BUILTIN_FLOW_IDS,
    DEFAULT_APPROVAL_MODE,
    DEFAULT_SPEC_ID,
    defaultFlowCatalog,
    effectiveApprovalMode,
    flowById,
    flowGateError,
    flowInSpec,
    isBuiltinFlowId,
    isValidFlowId,
    legacyToCatalog,
    legacyTypeToFlowMap,
    parseLegacyFlowsConfig,
    rejectTargets,
    specById,
    specOfProject,
    transitionFlow,
} from '@diy-agent/protocol';
export type {
    ApprovalMode,
    FlowCatalog,
    FlowDef,
    FlowEventKind,
    FlowEventRecord,
    FlowIndexFile,
    FlowMove,
    FlowScopeDef,
    FlowSettings,
    FlowStepDef,
    FlowStepView,
    FlowView,
    LegacyBatchTypeDef,
    LegacyFlowDef,
    LegacyFlowsConfig,
    WorkSpecDef,
} from '@diy-agent/protocol';
