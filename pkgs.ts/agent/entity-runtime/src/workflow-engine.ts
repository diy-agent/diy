// workflow-engine.ts —— 把「定义 / 实例 / 结论 / 推进」接成一条能跑的线（2026-12-01）。
//
// 这一层只回答一个问题：**现在该谁说话、说什么**。它不碰网络、不碰 turn、不碰 UI：
//   · `startRun()`         → 建实例 + 步骤 bot，返回第一句该发给谁；
//   · `submitStepResult()` → 收一步的正文，判结论，推进游标，返回下一句该发给谁（或结束/卡住）。
//
// 宿主（server）拿到返回值只做一件事：把 `prompt` 发给 `botId` 那一轮 turn。
// 这样「自动接力」的规则全在可单测的纯逻辑里，server 侧没有第二份判断。
//
// ── 为什么返回值是「下一步动作」而不是写死副作用 ────────────────────────
// 发消息是 IO（要 room、要投递、要等 turn），而判结论/推游标是纯逻辑。分开之后：
//   · 引擎可以拿内存 store 跑完整一轮（含打回）—— 这就是集成测试；
//   · server 侧换实现（并发 / 队列 / 重试）时，规则不用跟着改。

import type { Store } from './db';
import {
    advanceRun,
    buildStepPrompt,
    DEFAULT_MAX_ROUNDS,
    ensureStepBots,
    nextStepOf,
    parseConclusion,
    previousStepOf,
    type GoalFacts,
    type StepConclusion,
    type WorkflowRun,
    type WorkflowRunStatus,
} from './workflow';

/** 引擎交回给宿主的一个动作 */
export type StepAction =
    /** 把 `prompt` 发给 `botId` 那一轮 turn */
    | {
          readonly kind: 'send';
          readonly runId: string;
          readonly stepId: string;
          readonly botId: string;
          readonly prompt: string;
          readonly round: number;
          readonly cursor: string;
          readonly status: WorkflowRunStatus;
      }
    /** 整个工作流跑完了 */
    | { readonly kind: 'done'; readonly runId: string; readonly cursor: string; readonly round: number; readonly status: 'done' }
    /** 卡住了：需要人看一眼（没写结论 / 状态不是 running / 找不到步骤 bot） */
    | { readonly kind: 'stuck'; readonly runId: string; readonly reason: string; readonly conclusion?: StepConclusion };

/**
 * 从账本读目标与它下面的需求（拼提示词用）。
 *
 * 2026-12-02 起工作流与目标解耦：`goalId` 为 null 时用 `speech`（启动时人写的那段话）顶替标题，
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

/** 新实例 id：`wf-<时间戳36><随机>`。不占 #号（那是任务的），也不与 unit id 冲突。 */
function newRunId(): string {
    return `wf-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * 启动一次工作流：建实例、建步骤 bot、返回第一句该发给谁。
 *
 * `roomId` 由宿主给（工作流自己的 room）—— 引擎不知道 room 怎么建，也不该知道。
 */
export function startRun(
    store: Store,
    input: {
        taskId: string;
        /** 绑定的目标；null = 解耦 run（输入是 speech） */
        goalId?: string | null;
        /** 启动时人写的那段话（首节点 / 挖掘节点的输入） */
        speech?: string | null;
        templateId: string;
        roomId: string;
    },
): StepAction {
    const template = store.workflowTemplateOf(input.templateId);
    if (template === undefined) throw new Error(`工作流模板不存在：${input.templateId}`);
    const goal = goalFactsOf(store, input.taskId, input.goalId ?? null, input.speech ?? null);
    const runId = newRunId();
    const stepBots = store.ensureWorkflowStepBots({ taskId: input.taskId, runId, steps: template.steps });
    const first = template.steps[0];
    /**
     * **触发即工作单元**（用户 2026-12-02）：
     * 模板里没有 plan（不拆分）时，启动那句话本身就是唯一的工作单元 w1 —— 后续每个节点
     * 都是对它的操作。这样「一切围绕 workSet/workItem 转」在单线模板上也成立，
     * 页面不会出现「跑着但一个单元都没有」。
     *
     * 有 plan 的模板不预置单元：plan 的职责就是把这一句话拆成多个，它产出的才是 workSet。
     */
    const trigger = (input.speech ?? '').trim();
    const hasPlan = template.steps.some((step) => step.kind === 'plan');
    const workSet =
        hasPlan || trigger === ''
            ? null
            : {
                  status: 'sealed' as const,
                  items: [
                      {
                          id: 'w1',
                          title: trigger.length > 30 ? `${trigger.slice(0, 30)}…` : trigger,
                          instruction: trigger,
                      },
                  ],
              };
    const run = store.saveWorkflowRun({
        id: runId,
        taskId: input.taskId,
        goalId: input.goalId ?? null,
        speech: input.speech ?? null,
        templateId: template.id,
        ...(workSet === null ? {} : { workSet }),
        steps: template.steps,
        stepBots,
        cursor: first.id,
        round: 0,
        status: 'running',
        roomId: input.roomId,
    });
    const botId = run.stepBots[first.id];
    if (botId === undefined) {
        return { kind: 'stuck', runId, reason: `步骤 ${first.id} 没有对应的 bot（step_bots 里缺）` };
    }
    return {
        kind: 'send',
        runId,
        stepId: first.id,
        botId,
        prompt: buildStepPrompt({ step: first, index: 0, total: template.steps.length, goal }),
        round: 0,
        cursor: first.id,
        status: 'running',
    };
}

/**
 * 收一步的正文，判结论并推进 —— 宿主在**当前步骤那一轮 turn.end** 时调它。
 *
 * 三条分支：
 *   · 通过 → 下一步（末步 = done）；打回 → 回上一步且轮次 +1，**不设上限**；
 *   · 没写结论行 → `stuck`（不自动重试：无限重试等于烧钱，让人看一眼更快）；
 *   · 实例不在 running（已 done / 已中止）→ `stuck` 并说明原因，不静默吞。
 */
export function submitStepResult(
    store: Store,
    input: { runId: string; text?: string; verdict?: 'pass' | 'reject'; reason?: string },
): StepAction {
    const run = store.workflowRunOf(input.runId);
    if (run === undefined) return { kind: 'stuck', runId: input.runId, reason: '实例不存在' };
    if (run.status !== 'running') {
        return { kind: 'stuck', runId: run.id, reason: `实例当前状态是 ${run.status}，不再推进` };
    }
    const stepId = run.cursor;
    if (stepId === null) return { kind: 'stuck', runId: run.id, reason: '实例还没进入任何步骤' };
    const index = run.steps.findIndex((step) => step.id === stepId);
    if (index < 0) return { kind: 'stuck', runId: run.id, reason: `游标指向不存在的步骤：${stepId}` };

    // 结构化优先（2026-12-01 用户裁决：一步的结局是工具参数，不是正文）：
    // 有 verdict 就用它；没有才退回解析文本（兼容旧调用方 / 测试）。
    const conclusion: StepConclusion =
        input.verdict === undefined
            ? parseConclusion(input.text ?? '')
            : input.verdict === 'pass'
              ? { kind: 'pass', reasons: [] }
              : {
                    kind: 'reject',
                    reasons: (input.reason ?? '')
                        .split(/\n|；|;/)
                        .map((item) => item.trim())
                        .filter((item) => item !== ''),
                };
    if (conclusion.kind === 'unknown') {
        return {
            kind: 'stuck',
            runId: run.id,
            reason: '这一步没写结论行（结论：通过 / 结论：打回（原因））—— 停下等人看一眼',
            conclusion,
        };
    }

    const patch = advanceRun(run, conclusion, { maxRounds: DEFAULT_MAX_ROUNDS });
    const saved = store.saveWorkflowRun({
        id: run.id,
        taskId: run.taskId,
        goalId: run.goalId,
        templateId: run.templateId,
        steps: run.steps,
        stepBots: run.stepBots,
        cursor: patch.cursor,
        round: patch.round,
        status: patch.status,
        roomId: run.roomId,
        startedAt: run.startedAt,
        updatedAt: Date.now(),
    });

    if (saved.status === 'paused') {
        // 打回上限到了（不是错，是“两个 bot 没谈成”）：停下让人看，而不是继续烧钱
        return {
            kind: 'stuck',
            runId: saved.id,
            reason: `打回 ${String(saved.round)} 次仍未通过 —— 已暂停，等人看一眼（继续 / 开会 / 中止）`,
        };
    }
    if (saved.status === 'done') {
        return { kind: 'done', runId: saved.id, cursor: saved.cursor ?? '', round: saved.round, status: 'done' };
    }
    return sendFor(store, saved, conclusion);
}

/** 给「当前步」拼下一句（打回时带上原因） */
function sendFor(store: Store, run: WorkflowRun, conclusion: StepConclusion): StepAction {
    const stepId = run.cursor;
    if (stepId === null) return { kind: 'stuck', runId: run.id, reason: '推进后游标为空' };
    const step = run.steps.find((item) => item.id === stepId);
    if (step === undefined) return { kind: 'stuck', runId: run.id, reason: `推进后游标指向不存在的步骤：${stepId}` };
    const botId = run.stepBots[step.id];
    if (botId === undefined) return { kind: 'stuck', runId: run.id, reason: `步骤 ${step.id} 没有对应的 bot` };
    const goal = goalFactsOf(store, run.taskId, run.goalId, run.speech);
    const index = run.steps.findIndex((item) => item.id === step.id);
    const prompt = buildStepPrompt({
        step,
        index,
        total: run.steps.length,
        goal,
        ...(conclusion.kind === 'reject' ? { lastReject: conclusion.reasons } : {}),
    });
    return {
        kind: 'send',
        runId: run.id,
        stepId: step.id,
        botId,
        prompt,
        round: run.round,
        cursor: step.id,
        status: run.status,
    };
}

/** 这个实例的下一步在哪（导航 / 界面要显示「到哪了」时用；不推进任何东西） */
export function runPosition(store: Store, runId: string): {
    status: WorkflowRunStatus;
    cursor: string | null;
    round: number;
    index: number;
    total: number;
    next: string | null;
    previous: string | null;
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
        next: nextStepOf(run),
        previous: previousStepOf(run),
    };
}
