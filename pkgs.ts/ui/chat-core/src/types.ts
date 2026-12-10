// types.ts —— 协议层再导出（保持 surface 的 import 路径稳定）。
//
// 真正的定义在 @diy-agent/protocol：后端 runtime 与前端消费的是同一份类型。

export type {
    ActivityFrame,
    AnsweredAsk,
    AskAnswer,
    AskField,
    AskOption,
    AskQuestion,
    AskQuestionAnswer,
    AskRequest,
    AttachmentRef,
    Author,
    Bot,
    Capabilities,
    Command,
    CompactEstimate,
    CompactNotice,
    Delivery,
    DeliveryState,
    ErrorFacts,
    EventSource,
    Room,
    Item,
    ItemStatus,
    JobNotice,
    ProgressStage,
    Snapshot,
    StreamEvent,
    TurnEndReason,
    TurnPricing,
    TurnRetries,
    TurnRetry,
    TurnUsage,
    ToolOutputRef,
} from '@diy-agent/protocol';
export { DEFAULT_CAPABILITIES } from '@diy-agent/protocol';
