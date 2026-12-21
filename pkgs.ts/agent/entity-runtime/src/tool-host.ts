// tool-host.ts —— 「房间工具集」的**域侧**宿主契约（只有类型）。
//
// 2026-12-20 审计 ①（端口搬家）：通用端口（`ChatToolsOptions` / `RunCodeHost` / `MountHost` /
// `BotPoster` / `CompressHost` / `LoopReportHost` / `SkillLookup` / `ReadImageOptions` /
// `ChatJobs` / `AdoptImage` / `VisionRead*` / `AskGate` 接口 …）已搬去中立契约包
// `@diy-agent/agent-tools-contracts`（纯类型）—— 工具包 `@diy-agent/chat-tools` 只依赖那个包，
// 不再为了类型拖上域运行时。
//
// 这里只留**域端口**（引用域存储 `Store` 的宿主口）与域扩展的 `ChatToolsOptions`：
//   · `RequirementHost` —— 任务需求账本（`work-tools` 的 requirement_* / batch 用）
//   · `ArtifactHost`    —— 产物清单（`work-tools` 的 work_artifact 用）
//   · `BotsHost`        —— 跨 bot 发消息的宿主门面（`BotRuntimeDeps` 用）
//
// 为什么域扩展还在 core：`BotRuntimeDeps.buildTools` 的签名要用它，而核心**不 import 工具包的
// 实现**（`buildTools` 由装配方注入）。通用类型仍从本文件 re-export，既有 `from './tool-host'`
// 的 import 不用动；纯类型、运行时零成本。

import type { BotBrief, ChatToolsOptions as BaseChatToolsOptions } from '@diy-agent/agent-tools-contracts';
import type { JournalKind } from './db';
import type { AsyncStore } from './async-store';

// ── 通用端口的转发（真源在 @diy-agent/agent-tools-contracts）─────────────

export type {
    AdoptImage,
    AskGate,
    AskInput,
    AskQuestionInput,
    BotBrief,
    BotPoster,
    ChatJobs,
    ChatToolsOptions as GenericChatToolsOptions,
    CompressHost,
    CompressOutcome,
    LoopReportHost,
    LoopReportInput,
    LoopReportOutcome,
    MountHost,
    ReadImageOptions,
    RunCodeHost,
    SkillHit,
    SkillLookup,
    VisionReadInput,
    VisionReadResult,
} from '@diy-agent/agent-tools-contracts';

// ── 需求账本（requirement_*）────────────────────────────────────────

export interface RequirementHost {
    store: AsyncStore;
    /** 这个房间对应的任务 id；requirement 都挂它 */
    taskId: string;
    /**
     * C 档提醒（`requirements-remind.ts` 的 `toolReminder(remindMode)`）的**现成文案**：
     * 宿主算好传进来，工具层（work-tools 的 `requirement_upsert` 描述）只管拼上去。
     *
     * 为什么不传 RemindMode 让工具自己算：提醒函数住在 entity-runtime（域运行时），
     * 工具包要值导入它就又绕回域依赖了（审计 ②「toolReminder 走 RequirementHost 注入」）。
     * 空 / 不传 = 不提醒（实验里的 `off` / `a` / `b` 档）。
     */
    toolReminder?: string;
    /**
     * 这条需求来自哪句人话（**宿主盖章**）。模型根本看不到 message id，让它填只会编错 ——
     * 所以由房间在「本轮触发消息」上取，`requirement_upsert` 落库时自动带上。
     */
    sourceOf?: () => string | undefined;
}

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
    }): Promise<{ ok: true; messageId: string } | { ok: false; error: string }>;
}

// ── 产物清单（work_artifact）────────────────────────────────────

/** 产物清单的显式出口宿主（`work-tools` 的 `work_artifact` 用） */
export interface ArtifactHost {
    store: AsyncStore;
    /** 产物住在哪个房（任务/项目） */
    chatId: string;
}

// ── 装配参数（域扩展）────────────────────────────────────────────
//
// 通用工具的宿主口全在 `BaseChatToolsOptions`（agent-tools-contracts）；这里追加**域工具**
// 的宿主口（由 `@diy-agent/work-tools` 的 `buildWorkTools` 消费，装配方拆开两边分别传）。

export interface ChatToolsOptions extends BaseChatToolsOptions {
    /** 任务日志写入口；不传 = 没有 journal 工具（可异步：u11 起 store 可能跨进程） */
    onJournal?: (input: { kind: JournalKind; text: string }) => void | Promise<void>;
    /**
     * 任务的需求账本宿主；不传 = 没有 `requirement_*` / `batch` 工具。
     * 非 task 房间不该传：requirement 是 task 私有的，没有任务就没有图。
     */
    requirements?: RequirementHost;
    /**
     * 产物清单的显式维护（`work_artifact` 工具：attach / update / drop）；不传 = 没这个工具。
     * 自动捕获在 `db.appendItem` 里，这条是「用户要求改/挂」时的结构化出口。
     */
    artifacts?: ArtifactHost;
}
