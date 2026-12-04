// workflow-engine.ts —— 把「定义 / 实例」接成一条能跑的线（2026-12-01；2026-12-04 简化）。
//
// ── 2026-12-04 用户定的简化 ─────────────────────────────────────
// 去掉拆合（split / join）：模板只描述「每个工作项走一遍」，工作项在**启动时手给 N 条**。
// 于是这一层只剩一件事：**启动一次运行**（建实例 + 步骤 bot + 平铺工作项）。
// 推进一步到底由谁说话，全在 server 的 `tick` 里（一张平铺的循环表），不再有第二个推进器。
//
// 这里不再有 `submitStepResult` / `advanceRun` —— 它们是「单线模板按 cursor 走」那条旧路，
// 与新模型统一成「工作项 × 节点」二维表之后没有存在意义了。

import type { Store } from './db';
import { ensureStepBots, type GoalFacts, type WorkItem, type WorkflowBrief } from './workflow';

/**
 * 从账本读目标与它下面的需求（拼提示词用）。
 *
 * 工作流与目标解耦（2026-12-02）：`goalId` 为 null 时用 `speech`（启动时人写的那段话）顶替标题，
 * 没有可列的需求 —— 不报错，也不猜一个目标出来。
 */
export function goalFactsOf(
    store: Store,
    taskId: string,
    goalId: string | null,
    speech?: string | null,
): GoalFacts {
    if (goalId === null) {
        return { title: (speech ?? '').trim() === '' ? '（未命名工作）' : String(speech).trim(), accept: '', needs: [] };
    }
    const goal = store.unitOf(taskId, goalId);
    if (goal === undefined) throw new Error(`目标不存在：${goalId}（task=${taskId}）`);
    const needs = store
        .listUnits(taskId)
        .filter((unit) => unit.parent === goalId)
        .map((unit) => ({ title: unit.title, accept: unit.accept }));
    return { title: goal.title, accept: goal.accept, needs };
}

/** 引擎交回给宿主：建好的一次运行 */
export interface StartedRun {
    readonly runId: string;
}

/** 新实例 id：`wf-<时间戳36><随机>`。不占 #号（那是任务的），也不与 unit id 冲突。 */
function newRunId(): string {
    return `wf-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * 一个工作项的草稿：字符串 = 「标题即指令」；对象 = 标题与指令分开给（bot 的 `start_workflow` 用这个）。
 */
export type WorkItemDraft =
    | string
    | {
          readonly title: string;
          readonly instruction: string;
          /** 服务哪几条需求（`brief.requirements[].id`） */
          readonly covers?: readonly string[];
      };

/** 把启动输入拆成工作项：显式 units 优先；否则按**换行**拆 speech（多行 = 多个工作项）。 */
export function itemsOf(input: {
    readonly units?: readonly WorkItemDraft[];
    readonly speech?: string | null;
}): WorkItem[] {
    const raw: WorkItemDraft[] =
        input.units !== undefined && input.units.length > 0 ? [...input.units] : (input.speech ?? '').split(/\r?\n/);
    const drafts = raw
        .map((item) => (typeof item === 'string' ? { title: item, instruction: item } : item))
        .map((item) => ({
            title: item.title.trim(),
            instruction: item.instruction.trim(),
            covers: (item.covers ?? []).map((id) => id.trim()).filter((id) => id !== ''),
        }))
        .filter((item) => item.title !== '' && item.instruction !== '');
    return drafts.map((item, index) => ({
        id: `w${String(index + 1)}`,
        title: item.title.length > 60 ? `${item.title.slice(0, 60)}…` : item.title,
        instruction: item.instruction,
        ...(item.covers.length === 0 ? {} : { covers: item.covers }),
    }));
}

/**
 * 启动一次工作流：建实例、建步骤 bot。
 *
 * `roomId` 由宿主给（工作流自己的 room）—— 引擎不知道 room 怎么建，也不该知道。
 * 工作项一定是**非空**的：启动指令本身就是第一条（或人显式给的那几条）。
 */
export function startRun(
    store: Store,
    input: {
        taskId: string;
        /** 短标题（列表展示）；不传 = 从 speech / 第一条工作项截 20 字 */
        title?: string;
        /** 绑定的目标；null = 解耦 run（输入是 speech / units） */
        goalId?: string | null;
        /** 启动时人写的那段话（空行分隔 = 多个工作项） */
        speech?: string | null;
        /** 显式给的工作项（字符串 = 标题即指令；对象 = 标题/指令分开）；优先于 speech 拆行 */
        units?: readonly WorkItemDraft[];
        /** 需求边界（目的 + 需求清单）；不传 = 老式 run（只有 speech） */
        brief?: WorkflowBrief | null;
        templateId: string;
        roomId: string;
    },
): StartedRun {
    const template = store.workflowTemplateOf(input.templateId);
    if (template === undefined) throw new Error(`工作流模板不存在：${input.templateId}`);
    const items = itemsOf(input);
    if (items.length === 0) throw new Error('工作流需要一个输入：一段描述（speech），或工作项列表（units）');
    const runId = newRunId();
    const stepBots = store.ensureWorkflowStepBots({ taskId: input.taskId, runId, steps: template.steps });
    const first = template.steps[0];
    if (first === undefined) throw new Error(`模板 ${template.id} 没有步骤`);
    store.saveWorkflowRun({
        id: runId,
        taskId: input.taskId,
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.brief === undefined || input.brief === null ? {} : { brief: input.brief }),
        goalId: input.goalId ?? null,
        speech: input.speech ?? null,
        templateId: template.id,
        items,
        steps: template.steps,
        stepBots,
        cursor: first.id,
        round: 0,
        status: 'running',
        roomId: input.roomId,
    });
    return { runId };
}

/** 这个实例的当前位置（导航 / 界面显示「到哪了」用；不推进任何东西） */
export function runPosition(
    store: Store,
    runId: string,
): {
    readonly status: string;
    readonly cursor: string | null;
    readonly round: number;
    readonly index: number;
    readonly total: number;
} | null {
    const run = store.workflowRunOf(runId);
    if (run === undefined) return null;
    const index = run.cursor === null ? -1 : run.steps.findIndex((step) => step.id === run.cursor);
    return {
        status: run.status,
        cursor: run.cursor,
        round: run.round,
        index,
        total: run.steps.length,
    };
}

