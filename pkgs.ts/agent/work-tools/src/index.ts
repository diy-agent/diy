// work-tools/src/index.ts —— diy 域工具集（任务日志 / WorkItem账本 / 批次 / 产物）的装配面。
//
// 为什么从 chat-tools 搬出来（2026-12-20 审计 ②）：这 4 个工具是**域**概念（要 `Store` /
// `WorkItemHost`），以前和通用工具挤在 `@diy-agent/chat-tools` 同一个 barrel 里 ——
// 于是 `import('@diy-agent/chat-tools')` 会把 `node:sqlite` 和 5 个域包一起拖进来。
//
// 现在拆成两个包、一个装配方：
//   · `@diy-agent/chat-tools` —— 通用工具（ask / run_code / read_image / compress / mounts /
//     post_message / skills / delivery / shell …），只依赖 `agent-tools-contracts`；
//   · `@diy-agent/work-tools`（本包）—— 域工具，宿主端口是 `WorkItemHost` / `ArtifactHost`；
//   · 装配方（apps/diy / 测试 harness）把两个 `build*` 拼成一个 ToolSet，并把域枚举注入进来
//     （`journalKinds` = `JOURNAL_KINDS`、`artifactKinds` = `ARTIFACT_KINDS`）。
//
// 「4 个域值导入去值依赖」（审计 ②）：
//   · `JOURNAL_KINDS` / `ARTIFACT_KINDS` —— 宿主注入（下面的 `journalKinds` / `artifactKinds`）；
//   · `toolReminder` —— 走 `WorkItemHost.toolReminder`（宿主已经把 `remind` 传进来了）；
//   · `workItemLabel` —— 归调用方（`workItems.ts` 里自持同口径截断）。

import type { ToolSet } from 'ai';

import type { ArtifactKind } from '@diy-agent/work';
import type { ArtifactHost, JournalKind, WorkItemHost, WorkStepHost, WorkWorkerHost } from '@diy-agent/work-contracts';

import { workArtifactTool, type ArtifactKindList } from './artifacts';
import { flowTools } from './flow';
import { journalTool, type JournalKindList } from './journal';
import { workItemTools } from './workItems';
import { stepTools } from './steps';
import { workerTools } from './worker';

export interface WorkToolsOptions {
    /** 任务日志写入口（workId = 工具显式传的 Work id）；不传 = 没有 journal 工具 */
    onJournal?: (input: { workId: string; kind: JournalKind; text: string; workitemId?: string }) => void | Promise<void>;
    /**
     * 日志种类枚举（宿主注入：entity-runtime 的 `JOURNAL_KINDS`）。
     * 传了 `onJournal` 就必须一并传它（缺了会抛错，免得静默少一个工具）。
     */
    journalKinds?: JournalKindList;
    /** 任务的WorkItem账本宿主；不传 = 没有 `workitem_*` 与 `flow_move` 工具 */
    workItems?: WorkItemHost;
    /** 产物清单的显式维护宿主；不传 = 没有 `work_artifact` 工具 */
    artifacts?: ArtifactHost;
    /** 产物种类枚举（宿主注入：`@diy-agent/work` 的 `ARTIFACT_KINDS`）；传了 `artifacts` 必须一并传 */
    artifactKinds?: ArtifactKindList;
    /** 执行者（worker）宿主（Work #281）；不传 = 没有 `work_worker_*` 工具 */
    workers?: WorkWorkerHost;
    /** 动态步骤（work_steps；Work #283 试验）宿主；不传 = 没有 `work_step_*` 工具 */
    steps?: WorkStepHost;
}

/**
 * 装配域工具：与 `@diy-agent/chat-tools` 的 `buildChatTools` 拼在同一个 ToolSet 里。
 *
 * 返回值只含域工具（journal / workitem_* / flow_move / work_artifact / work_worker_*），通用工具不在这里。
 */
export function buildWorkTools(options: WorkToolsOptions): ToolSet {
    const extra: ToolSet = {};

    if (options.onJournal !== undefined) {
        if (options.journalKinds === undefined) {
            throw new Error('buildWorkTools：传了 onJournal 就要一并注入 journalKinds（如 JOURNAL_KINDS）');
        }
        extra['journal'] = journalTool(options.onJournal, options.journalKinds);
    }
    if (options.workItems !== undefined) {
        Object.assign(extra, workItemTools(options.workItems));
        // Work 级 flow 阶段动作（2026-12-28 批退役后从 batch 工具拆出）：flow 游标在 work_works.flow_current。
        // worker 房的受限视图（u78）不给 flow_move（worker 只许把条目标 done）。
        if (options.workItems.workerScope !== true) Object.assign(extra, flowTools(options.workItems));
    }
    if (options.artifacts !== undefined) {
        if (options.artifactKinds === undefined) {
            throw new Error('buildWorkTools：传了 artifacts 就要一并注入 artifactKinds（如 ARTIFACT_KINDS）');
        }
        extra['work_artifact'] = workArtifactTool(options.artifacts, options.artifactKinds);
    }
    if (options.workers !== undefined) {
        Object.assign(extra, workerTools(options.workers));
    }
    if (options.steps !== undefined) {
        Object.assign(extra, stepTools(options.steps));
    }
    return extra;
}

export { journalTool, type JournalKindList } from './journal';
export { workItemTools, ACCOUNT_FLOW } from './workItems';
export { flowTools } from './flow';
export { workerTools } from './worker';
export { stepTools } from './steps';
export { ARTIFACT_TOOL_HINT, workArtifactTool, type ArtifactHost, type ArtifactKindList } from './artifacts';
export type { ArtifactKind };
