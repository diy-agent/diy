// tool-host.ts —— 「房间工具集」的**域侧**宿主契约（只有类型）。
//
// 2026-12-20 审计 ①（端口搬家）：通用端口（`ChatToolsOptions` / `RunCodeHost` / `MountHost` /
// `BotPoster` / `CompressHost` / `SkillLookup` / `ReadImageOptions` /
// `ChatJobs` / `AdoptImage` / `VisionRead*` / `AskGate` 接口 …）已搬去中立契约包
// `@diy-agent/agent-tools-contracts`（纯类型）—— 工具包 `@diy-agent/chat-tools` 只依赖那个包，
// 不再为了类型拖上域运行时。
//
// 这里只留**域扩展的装配参数**与 `BotsHost`：
//   · `WorkItemHost` / `ArtifactHost` / `JournalKind` —— 2026-12-23（批 22 / u65）再搬到
//     中立契约包 `@diy-agent/work-contracts`（`work-tools` 因而不必依赖 entity-runtime）；
//     本文件从那里转手，既有 `from './tool-host'` 的 import 不用动；
//   · `BotsHost`        —— 跨 bot 发消息的宿主门面（`BotRuntimeDeps` 用）
//
// 为什么域扩展还在 core：`BotRuntimeDeps.buildTools` 的签名要用它，而核心**不 import 工具包的
// 实现**（`buildTools` 由装配方注入）。通用类型仍从本文件 re-export，纯类型、运行时零成本。

import type {
    BotBrief,
    ChatToolsOptions as BaseChatToolsOptions,
    PostMessageReceiptKind,
} from '@diy-agent/agent-tools-contracts';
import type { ArtifactHost, JournalKind, WorkItemHost, WorkStepHost, WorkWorkerHost } from '@diy-agent/work-contracts';

// ── 通用端口的转发（真源在 @diy-agent/agent-tools-contracts）─────────────

export type {
    AdoptImage,
    AskGate,
    AskInput,
    AskQuestionInput,
    BotBrief,
    BotPoster,
    PostMessageReceiptKind,
    ChatJobs,
    ChatToolsOptions as GenericChatToolsOptions,
    CompressHost,
    CompressOutcome,
    MountHost,
    ReadImageOptions,
    RunCodeHost,
    SkillHit,
    SkillLookup,
    VisionReadInput,
    VisionReadResult,
} from '@diy-agent/agent-tools-contracts';

// ── 域端口（真源已搬去 @diy-agent/work-contracts，这里转手）────────────────

export type { ArtifactHost, JournalKind, WorkItemHost, WorkStepHost, WorkWorkerHost } from '@diy-agent/work-contracts';

// ── 跨 bot 发消息的宿主门面（`BotRuntimeDeps.postMessage`）──────────────

/** 宿主侧的门面：列 bot + 把一条消息投进指定 bot 的会话 */
export interface BotsHost {
    /** 现在可投的 bot（`excludeBotId` = 自己，不列免得发给自己；可异步：u11 起 store 可能跨进程） */
    list(excludeBotId?: string): readonly BotBrief[] | Promise<readonly BotBrief[]>;
    /**
     * 以 `fromBotId` 的身份往 `toBotId` 投一条。
     * 失败要给人话（bot 不在 / 已删 / 不接受外来消息），不要返回 undefined。
     */
    post(input: {
        fromBotId: string;
        toBotId: string;
        text: string;
        /** 回复哪条消息（线程关联；委派请审回执用） */
        replyTo?: string;
        /** 委派回执种类（缺省 = review-request 请审；blocked 阻塞 / merged 按授权合入完成） */
        kind?: PostMessageReceiptKind;
        /** 实际复核的产物版本（委派回执带 artifactVersion） */
        artifactVersion?: number;
    }): Promise<{ ok: true; messageId: string } | { ok: false; error: string }>;
}

// ── 装配参数（域扩展）────────────────────────────────────────────
//
// 通用工具的宿主口全在 `BaseChatToolsOptions`（agent-tools-contracts）；这里追加**域工具**
// 的宿主口（由 `@diy-agent/work-tools` 的 `buildWorkTools` 消费，装配方拆开两边分别传）。

export interface ChatToolsOptions extends BaseChatToolsOptions {
    /** 任务日志写入口（workId = 工具显式传的 Work id）；不传 = 没有 journal 工具（可异步：u11 起 store 可能跨进程） */
    onJournal?: (input: {
        workId: string;
        kind: JournalKind;
        text: string;
        workitemId?: string;
    }) => void | Promise<void>;
    /**
     * 任务的WorkItem账本宿主；不传 = 没有 `workitem_*` / `flow_move` 工具。
     * 非 task 房间不该传：workitem 是 task 私有的，没有任务就没有图。
     */
    workItems?: WorkItemHost;
    /**
     * 产物清单的显式维护（`work_artifact` 工具：attach / update / drop）；不传 = 没这个工具。
     * 自动捕获在 `db.appendItem` 里，这条是「用户要求改/挂」时的结构化出口。
     */
    artifacts?: ArtifactHost;
    /** 执行者（worker）工具（`work_worker_*`，Work #281）；不传 = 没这些工具 */
    workers?: WorkWorkerHost;
    /** 动态步骤工具（`work_step_*`，Work #283 试验）；不传 = 没这些工具 */
    steps?: WorkStepHost;
}
