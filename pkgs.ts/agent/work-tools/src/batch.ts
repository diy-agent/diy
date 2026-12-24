// tools/batch.ts —— 批次（需求批）的**唯一写入口**（2026-12-16：以批次为中心）。
//
// 用户 2026-12-16 裁：
//   · 批次是唯一容器：所有需求都在某批里；
//   · **验收是人点的**：bot 只标需求 `done`；`accept` 不在这里（人在界面上点 / `requirements.acceptBatch`）。
//   · 批的 `plan` / `todos` 是 bot 的内部记录（人只看批次与需求完成状态）；
//     遇到什么 / 定了什么写 journal（`memo` 字段 2026-12-22 已删：与 journal 重复）。
//
// 2026-12-20 用户裁（批 10 / u33、u34）：
//   · 批状态**按内容派生**（未开始 / 进行中 / 待验收 / 已收）—— 删 prep / active 手工二态与「唯一 active」；
//     没有 start 动作，多条批可同时进行中；
//   · 建批与需求分开：`requirement_upsert` 不再自动建批，新批由这里的 `create` 显式建。
//
// 为什么不拆成多个工具：参数几乎相同（batch + 字段），一个工具 + `action` 判别式就能把
// 「改批却给了批号外的参数」挡在 schema 外，模型也只用记一个名字。

import { tool, type ToolSet } from 'ai';
import { z } from 'zod';

import type { BatchRecord, RequirementTodo } from '@diy-agent/work/store';
import {
    batchFlowView,
    DEFAULT_BATCH_TYPE_ID,
    flowResetsOnTypeChange,
    nextFlowState,
    rejectFlowState,
    skipFlowState,
    statusWithFlow,
} from '@diy-agent/protocol';
import { ACCOUNT_FLOW } from './requirements';
import type { RequirementHost } from '@diy-agent/work-contracts';

/** 用户给的一列勾：只有 bot 的内部记录（`todos` 不再挡验收） */
function todosOf(items: readonly { text: string; done?: boolean; note?: string }[]): RequirementTodo[] {
    return items.map((todo, index) => ({
        id: `c${String(index + 1)}`,
        text: todo.text,
        done: todo.done === true,
        note: todo.note ?? '',
    }));
}

/** 回给模型的那一份：批摘要（全量在下一轮 system 的 `vars.batches` 里） */
async function summarize(
    batch: BatchRecord,
    statusOf: (id: string) => string | Promise<string>,
    flows: RequirementHost['flows'],
) {
    const view = batchFlowView(flows?.(), batch);
    return {
        id: batch.id,
        batch: `批 ${batch.id}`,
        title: batch.title,
        status: statusWithFlow(batch.status, view),
        ...(view.type === null ? {} : { type: view.type.id, typeName: view.type.name }),
        ...(view.flow === null
            ? {}
            : {
                  flow: {
                      id: view.flow.id,
                      name: view.flow.name,
                      steps: view.steps.map((step) => ({
                          id: step.id,
                          title: step.title,
                          done: step.done,
                          ...(step.skipped === true ? { skipped: true } : {}),
                      })),
                      current: view.current,
                      done: view.done,
                      ...(view.reject === undefined ? {} : { reject: view.reject }),
                  },
              }),
        requirements: await Promise.all(batch.requirements.map(async (id) => ({ id, status: await statusOf(id) }))),
        todos: batch.todos.map((todo) => ({ id: todo.id, text: todo.text, done: todo.done })),
        ...(batch.notes.filter((note) => note.state !== 'done').length === 0
            ? {}
            : {
                  notes: batch.notes
                      .filter((note) => note.state !== 'done')
                      .map((note) => ({ id: note.id, text: note.text, state: note.state })),
              }),
        ...(batch.plan === '' ? {} : { plan: batch.plan }),
        ...(batch.git.length === 0 ? {} : { git: batch.git }),
        closed: batch.status === 'closed',
    };
}

export function batchTools(host: RequirementHost): ToolSet {
    const statusOf = async (requirementId: string): Promise<string> =>
        (await host.store.requirementOf(host.taskId, requirementId))?.status ?? 'missing';
    const batchOr = async (batchId: string | undefined): Promise<BatchRecord> => {
        if (batchId === undefined) throw new Error('要给 batch：哪一批（现在可以有多批同时进行，没有「当前批」了）');
        const batch = await host.store.batchOf(host.taskId, batchId);
        if (batch === undefined) throw new Error(`批次不存在：${batchId}`);
        return batch;
    };
    const after = async (next: BatchRecord, hint?: string) => ({
        ok: true,
        ...(await summarize(next, statusOf, host.flows)),
        ...(hint === undefined ? {} : { next: hint }),
    });
    /** 校验 / 缺省类型：有 flows 配置时按它校验（没配 = 宿主老测试，不拦） */
    const typeOf = (input: string | undefined, fallbackToDefault: boolean): string | undefined => {
        const config = host.flows?.();
        if (input === undefined) {
            if (!fallbackToDefault || config === undefined) return undefined;
            return config.types.some((type) => type.id === DEFAULT_BATCH_TYPE_ID) ? DEFAULT_BATCH_TYPE_ID : undefined;
        }
        if (config !== undefined && !config.types.some((type) => type.id === input)) {
            throw new Error(`批次类型不存在：${input}（可用：${config.types.map((type) => type.id).join(' / ')}）`);
        }
        return input;
    };

    return {
        batch: tool({
            description: [
                '**何时用**：建 / 改 / 开始 / 放弃一个批次，或回应人的修改要求时用（批级内容的唯一写入口）。',
                '**别拿它干什么**：不要在这里写需求正文（那是 `requirement_upsert`）；也不要收批 / 验收（那是人点的）。',
                '',
                ACCOUNT_FLOW,
                '',
                '**批状态是派生的**（按内容算：未开始 / 进行中 / 待验收 / 已收）—— 没有「开始」动作，也没有单独的状态字段。',
                '**你的内部记录（人只看批次）**：`plan`（怎么做）/ `todos`（步骤勾，不挡验收）。要记下来的是非（决策 / 踩坑 / 里程碑 / 学到什么）写 `journal` 工具（2026-12-22：`memo` 字段已删，它与 journal 重复）。',
                '**人的修改要求（notes）**：人写在批上的修改要求 `state: "todo"` 归你改；改完 `action: "reply"`（`noteId` + 「改在哪」）盖章。',
                '',
                '`action`：',
                '· `create` —— 建一批：`title` 必填（一句话说清这批是什么）；可带 `type`（批次类型，如 dev / bug / chat，不传用缺省 dev —— dev / bug 带 flow 步骤，一次性 / 非仓库 / 不用提交的活选 `chat` 无 flow；人也能在批卡上换类型）。',
                '· `update` —— 改这批的字段（`title` / `type` / `requirements` / `plan` / `todos` / `git`）；`git` 是**现场列表**（每项 `worktree` / `branch` / `pr`，可多条跨仓库；传了整列替换）；',
                '· `step`   —— 把 flow 的**当前步**标完成（`step` = 当前步 id；只能按顺序推进，跳步会报错）；有 flow 的批必须把可做步骤做完才能验收（末步由「人点验收」补勾），按步骤 hint 推进；',
                '· `skip`   —— 把 flow 的**当前步**标「不适用 / 跳过」（`step` = 当前步 id）：不适用步骤不算未完成、不挡验收（如没走 lab / 无 PR 项目）；',
                '· `reject` —— **打回**到某个更早的阶段（`to` = 目标步骤 id，只能选**当前步之前**的；flow 全 done 时任意步；可带 `reason`）：一次调用把 `to` 及之后的勾全部清掉（级联），并记下这次打回（时间 / 从哪步 / 到哪步 / 原因）；要回退用这个，不要逐步 `step`；',
                '· `reply`  —— 回应人写的修改要求：`noteId` + 一句「改在哪」；',
                '· `close`  —— 取消这批（成员留在批上不动）。',
                '· `restore`—— 恢复取消的批（要 `batch`，成员原样还在）。',
            ].join('\n'),
            inputSchema: z.object({
                action: z.enum(['create', 'update', 'step', 'skip', 'reject', 'reply', 'close', 'restore']),
                batch: z
                    .string()
                    .optional()
                    .describe('批号（必填：没有「当前批」了；create 时不用）'),
                title: z.string().optional().describe('这批的一句话'),
                requirements: z
                    .array(z.string())
                    .optional()
                    .describe('这批是哪几条需求（id，**有序 = 做的顺序**；整列替换）'),
                plan: z.string().optional().describe('这几条怎么做（整批一份：步骤 / 改哪片代码 / 怎么验 / 验收场景 / 约束）'),
                todos: z
                    .array(
                        z.object({
                            text: z.string().describe('一件要做的事，粒度到「能勾掉」'),
                            done: z.boolean().optional().describe('做完了没有（内部记录）'),
                            note: z.string().optional(),
                        }),
                    )
                    .optional()
                    .describe('bot 的内部待办（整列替换）—— 不挡验收'),
                git: z
                    .array(
                        z.object({
                            worktree: z.string().optional(),
                            branch: z.string().optional(),
                            pr: z.string().optional(),
                        }),
                    )
                    .optional()
                    .describe('这批活落在哪些 git 现场（每项 worktree / branch / pr，可多条；整列替换）'),
                type: z.string().optional().describe('批次类型 id（如 dev / bug / chat；create 不传 = 缺省 dev）。dev / bug 带 flow；一次性 / 非仓库 / 不用提交的活选 chat（无 flow）；人也能在批卡上换类型'),
                step: z.string().optional().describe('`step` 用：要标的 flow 当前步 id（步骤清单见回包 flow.steps）'),
                done: z.boolean().optional().describe('`step` 用：只许 true / 缺省（回退 / 打回用 action=reject）'),
                to: z.string().optional().describe('`reject` 用：打回到哪个步骤 id（flow.steps 里的，如 dev）'),
                reason: z.string().optional().describe('`reject` 用：为什么打回（一句话，可选）'),
                noteId: z.string().optional().describe('`reply` 用：要回应的修改要求 id'),
                reply: z.string().optional().describe('`reply` 用：一句「改在哪 / 怎么改的」'),
            }),
            execute: async (input) => {
                const { action } = input;
                if (action === 'create') {
                    const title = (input.title ?? '').trim();
                    if (title === '') throw new Error('create 要给 title（一句话说清这批是什么）');
                    const type = typeOf(input.type, true);
                    const created = await host.store.saveBatch({
                        taskId: host.taskId,
                        title,
                        ...(type === undefined ? {} : { type }),
                        ...(input.requirements === undefined ? {} : { requirements: input.requirements }),
                        ...(input.plan === undefined ? {} : { plan: input.plan }),
                        ...(input.todos === undefined ? {} : { todos: todosOf(input.todos) }),
                        ...(input.git === undefined ? {} : { git: input.git }),
                    });
                    return after(created);
                }

                if (action === 'update') {
                    const current = await batchOr(input.batch);
                    const type = typeOf(input.type, false);
                    // 批 22 / u85：换到另一个 flow 模板时清掉旧打勾（按 step id 继承会错序）
                    const resetFlow =
                        type !== undefined && flowResetsOnTypeChange(host.flows?.(), current.type, type);
                    const updated = await host.store.saveBatch({
                        taskId: host.taskId,
                        id: current.id,
                        ...(input.title === undefined ? {} : { title: input.title }),
                        ...(type === undefined ? {} : { type }),
                        ...(resetFlow ? { flow: null } : {}),
                        ...(input.requirements === undefined ? {} : { requirements: input.requirements }),
                        ...(input.plan === undefined ? {} : { plan: input.plan }),
                        ...(input.todos === undefined ? {} : { todos: todosOf(input.todos) }),
                        ...(input.git === undefined ? {} : { git: input.git }),
                    });
                    return after(updated, resetFlow ? '已换批次类型：旧 flow 的步骤勾选已清空（按新模板从头走）' : undefined);
                }

                if (action === 'step') {
                    if (input.step === undefined || input.step === '') throw new Error('step 要给 step：标哪个步骤');
                    const current = await batchOr(input.batch);
                    const view = batchFlowView(host.flows?.(), current);
                    if (view.flow === null) {
                        throw new Error(
                            `批 ${current.id} 没有 flow（type 没设 / 普通聊天类型 / 模板缺）——没有步骤可标`,
                        );
                    }
                    const step = view.steps.find((item) => item.id === input.step);
                    if (step === undefined) {
                        const ids = view.steps.map((item) => `${item.id}（${item.title}）`).join(' / ');
                        throw new Error(`批 ${current.id} 的 flow 没有步骤 ${input.step}（可用：${ids}）`);
                    }
                    const done = input.done !== false;
                    if (!done) {
                        throw new Error(
                            `step 只能按顺序标当前步完成；要回退 / 打回用 action="reject"（batch=${current.id}，to=${step.id}）`,
                        );
                    }
                    if (view.current !== step.id) {
                        const currentTitle = view.current === null
                            ? null
                            : (view.steps.find((item) => item.id === view.current)?.title ?? view.current);
                        throw new Error(
                            currentTitle === null
                                ? `这个批的 flow 已经全部完成（没有当前步）——要重做用 action="reject"（to=${step.id}）`
                                : `步骤「${step.title}」不是当前步（当前步是「${currentTitle}」）——按顺序先标当前步；要退回到这一步用 action="reject"（to=${step.id}）`,
                        );
                    }
                    const next = nextFlowState(current.flow, step.id, true, Date.now());
                    const updated = await host.store.saveBatch({ taskId: host.taskId, id: current.id, flow: next });
                    return after(updated, `步骤「${step.title}」已标完成`);
                }

                if (action === 'skip') {
                    if (input.step === undefined || input.step === '') throw new Error('skip 要给 step：标哪个步骤为不适用');
                    const current = await batchOr(input.batch);
                    const view = batchFlowView(host.flows?.(), current);
                    if (view.flow === null) {
                        throw new Error(
                            `批 ${current.id} 没有 flow（type 没设 / 普通聊天类型 / 模板缺）——没有步骤可标不适用`,
                        );
                    }
                    const step = view.steps.find((item) => item.id === input.step);
                    if (step === undefined) {
                        const ids = view.steps.map((item) => `${item.id}（${item.title}）`).join(' / ');
                        throw new Error(`批 ${current.id} 的 flow 没有步骤 ${input.step}（可用：${ids}）`);
                    }
                    if (view.current !== step.id) {
                        const currentTitle = view.current === null
                            ? null
                            : (view.steps.find((item) => item.id === view.current)?.title ?? view.current);
                        throw new Error(
                            currentTitle === null
                                ? `这个批的 flow 已经全部完成（没有当前步）——要重做用 action="reject"（to=${step.id}）`
                                : `步骤「${step.title}」不是当前步（当前步是「${currentTitle}」）——按顺序只标当前步；要退回到这一步用 action="reject"（to=${step.id}）`,
                        );
                    }
                    const next = skipFlowState(current.flow, step.id, Date.now());
                    const updated = await host.store.saveBatch({ taskId: host.taskId, id: current.id, flow: next });
                    return after(updated, `步骤「${step.title}」已标不适用（跳过）`);
                }

                if (action === 'reject') {
                    if (input.to === undefined || input.to === '') {
                        throw new Error('reject 要给 to：打回到哪个步骤（步骤清单见 flow.steps，如 dev）');
                    }
                    const current = await batchOr(input.batch);
                    const view = batchFlowView(host.flows?.(), current);
                    if (view.flow === null) {
                        throw new Error(`批 ${current.id} 没有 flow —— 没有可打回的阶段`);
                    }
                    const next = rejectFlowState(current.flow, view, input.to, Date.now(), {
                        ...(input.reason === undefined ? {} : { reason: input.reason }),
                        by: 'bot',
                    });
                    const index = view.steps.findIndex((item) => item.id === input.to);
                    const cleared = view.steps.slice(index).filter((item) => item.done).length;
                    const updated = await host.store.saveBatch({ taskId: host.taskId, id: current.id, flow: next });
                    const title = view.steps[index]?.title ?? input.to;
                    return after(updated, `已打回到「${title}」（清掉 ${String(cleared)} 个已勾步骤）`);
                }

                if (action === 'reply') {
                    if (input.noteId === undefined || input.noteId === '') throw new Error('reply 要给 noteId：回哪一条修改要求');
                    if ((input.reply ?? '').trim() === '') throw new Error('reply 要写一句「改在哪」');
                    const updated = await host.store.replyBatchNote(host.taskId, input.noteId, input.reply ?? '', input.batch);
                    return after(updated);
                }

                if (action === 'restore') {
                    if (input.batch === undefined || input.batch === '') throw new Error('restore 要给 batch：恢复哪一批');
                    const current = await batchOr(input.batch);
                    if (current.status !== 'closed') throw new Error(`批 ${current.id} 还没取消（只有取消的批可以恢复）`);
                    const restored = await host.store.saveBatch({ taskId: host.taskId, id: current.id, closedAt: null });
                    return after(restored, '已恢复（未关闭）');
                }

                // close：取消这批（prep / active 都能取消）—— 成员留在批上不动（可恢复）
                const current = await batchOr(input.batch);
                if (current.status === 'closed') throw new Error(`批 ${current.id} 已经收过了`);
                const closed = await host.store.saveBatch({
                    taskId: host.taskId,
                    id: current.id,
                    closedAt: Date.now(),
                });
                return after(closed, '这批已取消');
            },
        }),
    };
}
