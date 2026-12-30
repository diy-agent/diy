// work-contracts —— 域工具（`@diy-agent/work-tools`）的**宿主端口契约**（纯类型 / 接口，不放运行时代码）。
//
// 为什么有这个包（2026-12-23 批 22 / u65，依赖倒置）：
//   `WorkItemHost` / `ArtifactHost` / `JournalKind` 原来住在 `@diy-agent/entity-runtime`
//   的 `tool-host.ts`（域运行时）里 —— 于是域工具包 `work-tools` 为了拿类型只能声明依赖
//   `@diy-agent/entity-runtime`（虽然全是 `import type`，包级图上仍把工具拖在域运行时下面）。
//
// 分层后的依赖方向：
//   · 工具包（work-tools）      ──类型──▶ work-contracts
//   · 域运行时（entity-runtime）──实现──▶ 消费同一个端口（结构类型，AsyncStore 原样满足）
//   · 装配方（apps/diy）        ──实现──▶ 填 host（store + 注入项）
//
// 边界：这里只放「工具消费宿主要的那一面」（窄接口）—— 不引用 entity-runtime 的 AsyncStore /
// 整张 Store；宿主那边怎么实现（inline / worker / 远端）与本包无关。

import type { ApprovalMode, FlowCatalog, FlowMove } from '@diy-agent/protocol';
import type { Artifact, ArtifactKind } from '@diy-agent/work';
import type {
    WorkItemInput,
    WorkItemRecord,
    WorkerLeaseListFilter,
    WorkerLeaseRecord,
    WorkerLeaseWriteResult,
} from '@diy-agent/work/store';

export type {
    Artifact,
    ArtifactKind,
    WorkItemInput,
    WorkItemRecord,
    WorkerLeaseListFilter,
    WorkerLeaseRecord,
    WorkerLeaseWriteResult,
};

/** 可能同步也可能异步（inline store 是同步，AsyncStore 是 Promise） */
export type MaybePromise<T> = T | Promise<T>;

/** 任务日志的五种 kind（值清单在 entity-runtime 的 `JOURNAL_KINDS`，这里只要类型） */
export type JournalKind = 'decision' | 'pitfall' | 'review' | 'progress' | 'learn';

/**
 * WorkItem 账本工具（`workitem_*` / `flow_move`）真正用到的 **store 最小面**。
 *
 * 窄接口 = 依赖倒置的端口：宿主可以拿完整 `AsyncStore`（结构满足），也可以是测试里的假对象。
 */
export interface WorkItemPortStore {
    workItemOf(workId: string, workItemId: string): MaybePromise<WorkItemRecord | undefined>;
    listWorkItems(workId: string): MaybePromise<WorkItemRecord[]>;
    saveWorkItem(workitem: WorkItemInput): MaybePromise<WorkItemRecord>;
    removeWorkItem(workId: string, workItemId: string): MaybePromise<boolean>;
    appendJournal(
        chatId: string,
        input: { kind: JournalKind; text: string; at?: number; workitemId?: string },
    ): MaybePromise<unknown>;
}

/**
 * WorkItem 账本宿主（`workitem_*` / `flow_move` 工具用）。
 *
 * 2026-12-28：批退役后 flow 游标在 Work 级（`work_works.flow_current`）——
 * `flow_move` 工具需要宿主告诉它当前 flow 状态并执行阶段动作（统一落库 + 记事件由宿主做）。
 */
export interface WorkItemHost {
    store: WorkItemPortStore;
    /**
     * 解析并校验调用方**显式传入**的 workId（2026-12-28：不再有「当前聚焦 Work」默认值）。
     * 宿主按房间范围校验（task 房只能是自己；dir bot 房只能是自己项目下的 Work；worker 房只能是
     * 租约领的 Work），不合法 / 空 → 抛可读错误，返回值就是落库用的 Work id。
     */
    workIdOf: (input: unknown) => MaybePromise<string>;
    /**
     * C 档提醒（`workItems-remind.ts` 的 `toolReminder(remindMode)`）的**现成文案**：
     * 宿主算好传进来，工具层只管拼上去。空 / 不传 = 不提醒。
     */
    toolReminder?: string;
    /**
     * 这条 WorkItem 来自哪句人话（**宿主盖章**）。模型根本看不到 message id ——
     * 所以由房间在「本轮触发消息」上取，`workitem_upsert` 落库时自动带上。
     */
    sourceOf?: () => string | undefined;
    /** 工作规范 + 工作流目录（`<home>/flow/` 读出来的）；不传 = 工具不知道模板 */
    catalog?: () => FlowCatalog | undefined;
    /** 某个 Work 当前的 flow：flowId（null = 普通态）+ 游标 flowCurrent（阶段 | '__assess__' | null） */
    workFlow?: (workId: string) => MaybePromise<{ flowId: string | null; flowCurrent: string | null } | undefined>;
    /** 推进某个 Work 的 flow 阶段（宿主落库 + 记事件）；返回新游标 + 一句人话 */
    moveFlow?: (
        workId: string,
        action: FlowMove,
        opts: { target?: string; reason?: string },
    ) => MaybePromise<{ flowCurrent: string | null; message: string } | undefined>;
    /** 某个 Work 生效的审批挡（Work 覆写 → 全局默认）；不传 = auto（默认自动挡） */
    approvalMode?: (workId: string) => MaybePromise<ApprovalMode>;
    /**
     * worker 房的受限视图（u78，租约 = Work 级）：租约覆盖的 Work，但 worker **只能把已有条目标 done**
     * （不能新建 / 改正文 / 删；不能 flow_move）。只读 `workitem_list` / `workitem_get` 照常。
     */
    workerScope?: boolean;
}

/**
 * worker 租约工具（`worker_lease_*`）用到的 store 最小面（批 11 / u42）。
 * 宿主可以拿完整 AsyncStore（结构满足），也可以是测试里的假对象。
 */
export interface WorkerLeasePortStore {
    acquireWorkerLease(input: {
        workId: string;
        parentBotId?: string;
    }): MaybePromise<WorkerLeaseRecord>;
    heartbeatWorkerLease(input: {
        leaseId: string;
        token: number;
        callerBotId?: string;
    }): MaybePromise<WorkerLeaseRecord>;
    releaseWorkerLease(input: {
        leaseId: string;
        token?: number;
        callerBotId?: string;
    }): MaybePromise<WorkerLeaseRecord>;
    revokeWorkerLease(input: {
        leaseId: string;
        reason?: string;
        callerBotId?: string;
    }): MaybePromise<WorkerLeaseRecord>;
    listWorkerLeases(filter?: WorkerLeaseListFilter): MaybePromise<WorkerLeaseRecord[]>;
    writeWorkerOutput(input: {
        workId: string;
        workitemId: string;
        workerBotId: string;
        fencingToken: number;
        deliverable?: string;
        receipt?: string;
    }): MaybePromise<WorkerLeaseWriteResult>;
}

/**
 * worker 租约宿主（`worker_lease_*` 工具用）。
 *
 * `botId` = 调用者自己（worker 写时 = workerBotId；owner 派活时 = parentBotId）；
 * `workIdOf` = 校验并解析工具**显式传入**的 workId（与 `WorkItemHost.workIdOf` 同一口径）。
 */
export interface WorkerLeaseHost {
    store: WorkerLeasePortStore;
    botId: string;
    workIdOf: (input: unknown) => MaybePromise<string>;
}

/** 产物清单工具（`work_artifact`）真正用到的 store 最小面 */
export interface ArtifactPortStore {
    attachArtifact(
        chatId: string,
        input: { url: string; kind?: ArtifactKind; label?: string; title?: string; workItemId?: string },
    ): MaybePromise<Artifact>;
    updateArtifact(
        chatId: string,
        input: {
            url: string;
            newUrl?: string;
            label?: string;
            title?: string;
            workItemId?: string;
            status?: 'live' | 'gone';
        },
    ): MaybePromise<boolean>;
    listArtifacts(chatId: string, workItemId?: string): MaybePromise<Artifact[]>;
    dropArtifact(chatId: string, url: string): MaybePromise<boolean>;
}

/** 产物清单的显式出口宿主（`work_artifact` 用） */
export interface ArtifactHost {
    store: ArtifactPortStore;
    /** 校验并解析工具**显式传入**的 workId（产物挂在某个 Work 下，按 Work id 存 chat_id 列） */
    workIdOf: (input: unknown) => MaybePromise<string>;
}
