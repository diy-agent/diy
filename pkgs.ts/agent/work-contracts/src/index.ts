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

import type { ApprovalMode, FlowCatalog, FlowEventRecord } from '@diy-agent/protocol';
import type { Artifact, ArtifactKind } from '@diy-agent/work';
import type {
    BatchInput,
    BatchRecord,
    WorkItemInput,
    WorkItemRecord,
    WorkerLeaseListFilter,
    WorkerLeaseRecord,
    WorkerLeaseWriteResult,
} from '@diy-agent/work/store';

export type {
    Artifact,
    ArtifactKind,
    BatchInput,
    BatchRecord,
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
 * WorkItem账本工具（`workitem_*` / `batch`）真正用到的 **store 最小面**。
 *
 * 窄接口 = 依赖倒置的端口：宿主可以拿完整 `AsyncStore`（结构满足），也可以是测试里的假对象。
 */
export interface WorkItemPortStore {
    workItemOf(taskId: string, workItemId: string): MaybePromise<WorkItemRecord | undefined>;
    listWorkItems(taskId: string): MaybePromise<WorkItemRecord[]>;
    saveWorkItem(workitem: WorkItemInput): MaybePromise<WorkItemRecord>;
    removeWorkItem(taskId: string, workItemId: string): MaybePromise<boolean>;
    batchOf(taskId: string, batchId: string): MaybePromise<BatchRecord | undefined>;
    listBatches(taskId: string): MaybePromise<BatchRecord[]>;
    saveBatch(input: BatchInput): MaybePromise<BatchRecord>;
    replyBatchNote(taskId: string, noteId: string, reply: string, batchId?: string): MaybePromise<BatchRecord>;
    /** 追加一条执行事件（`work_flow_events`，批 24；只追加历史，不作闸门） */
    appendFlowEvent?(event: FlowEventRecord): MaybePromise<void>;
    /** 验收收批（批 24 v3：自动挡下 bot 也可以收批） */
    acceptBatch?(
        taskId: string,
        batchId?: string,
        flow?: { catalog: FlowCatalog | null | undefined; taskFlowId: string | null | undefined },
    ): MaybePromise<{ batch: BatchRecord; closed: string[] }>;
    appendJournal(
        chatId: string,
        input: { kind: JournalKind; text: string; at?: number; workitemId?: string },
    ): MaybePromise<unknown>;
}

/**
 * WorkItem账本宿主（`workitem_*` / `batch` 工具用）。
 *
 * 2026-12-23：`flows` 注入给 `batch` 工具（`action: 'step'` 要知道当前 flow 模板的步骤清单；
 * 宿主给一份现读的配置，配置改了立刻生效 —— 工具不碰 `flows.json`）。
 */
export interface WorkItemHost {
    store: WorkItemPortStore;
    /** 这个房间对应的任务 id；workitem 都挂它 */
    taskId: string;
    /**
     * C 档提醒（`workItems-remind.ts` 的 `toolReminder(remindMode)`）的**现成文案**：
     * 宿主算好传进来，工具层只管拼上去。空 / 不传 = 不提醒。
     */
    toolReminder?: string;
    /**
     * 这条WorkItem来自哪句人话（**宿主盖章**）。模型根本看不到 message id ——
     * 所以由房间在「本轮触发消息」上取，`workitem_upsert` 落库时自动带上。
     */
    sourceOf?: () => string | undefined;
    /** 工作规范 + 工作流目录（`<home>/flow/` 读出来的）；不传 = 工具不知道模板（只读批上的 current） */
    catalog?: () => FlowCatalog | undefined;
    /** 这个任务当前的 flowId（task 级统一；null = 普通态） */
    taskFlowId?: () => string | null;
    /** 这个任务生效的审批挡（任务覆写 → 全局默认）；不传 = auto（默认自动挡） */
    approvalMode?: () => ApprovalMode;
}

/**
 * worker 租约工具（`worker_lease_*`）用到的 store 最小面（批 11 / u42）。
 * 宿主可以拿完整 AsyncStore（结构满足），也可以是测试里的假对象。
 */
export interface WorkerLeasePortStore {
    acquireWorkerLease(input: {
        workId: string;
        workitemId: string;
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
 * `workId` = 当前房间对应的 Work（任务房 = 任务 id）；worker 的 Session 房没有 Work，不给。
 */
export interface WorkerLeaseHost {
    store: WorkerLeasePortStore;
    botId: string;
    workId?: string;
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
    /** 产物住在哪个房（任务/项目） */
    chatId: string;
}
