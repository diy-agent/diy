// tools/batch.ts —— 批次（需求批）的**唯一写入口**（2026-12-16：以批次为中心；批 24 改 flow 模型）。
//
// 批 24（2026-12-24 用户裁）：
//   · 工作流挂 task 级（task.flowId）；批不再有 type（批次类型退役）；
//   · 批的 flow **只记当前阶段** `{ current: stageId | '__assess__' | null }`（不做步骤打勾集合）；
//   · 阶段动作：advance（推进）/ skip（跳过）/ reject（打回，只能往回）/ assess（待评估 → 选阶段）；
//     每次动作落一条执行事件（work_flow_events，只追加历史，不作闸门）；
//   · 验收闸 flow 侧只看 current === null（走完）；需求 / 修改要求两道闸照旧。
//
// 为什么不拆成多个工具：参数几乎相同（batch + 字段），一个工具 + `action` 判别式就能把
// 「改批却给了批号外的参数」挡在 schema 外，模型也只用记一个名字。

import { tool, type ToolSet } from 'ai';
import { z } from 'zod';

import type { BatchRecord, RequirementTodo } from '@diy-agent/work/store';
import {
    batchFlowView,
    flowById,
    rejectTargets,
    statusWithFlow,
    transitionFlow,
    type FlowCatalog,
    type FlowMove,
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

type FlowCtx = { catalog: FlowCatalog | undefined; taskFlowId: string | null };

function flowView(ctx: FlowCtx, batch: BatchRecord) {
    return batchFlowView(ctx.catalog, ctx.taskFlowId, batch.flow);
}

/** 回给模型的那一份：批摘要（全量在下一轮 system 的 `vars.batches` 里） */
async function summarize(
    batch: BatchRecord,
    statusOf: (id: string) => string | Promise<string>,
    ctx: FlowCtx,
) {
    const view = flowView(ctx, batch);
    return {
        id: batch.id,
        batch: `批 ${batch.id}`,
        title: batch.title,
        status: statusWithFlow(batch.status, view),
        ...(view.flow === null
            ? {}
            : {
                  flow: {
                      id: view.flow.id,
                      name: view.flow.name,
                      steps: view.steps.map((step) => ({
                          id: step.id,
                          title: step.title,
                          state: step.state,
                      })),
                      current: view.current,
                      assess: view.assess,
                      done: view.done,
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

const MOVE_LABEL: Record<FlowMove, string> = { advance: '推进', skip: '跳过', reject: '打回', assess: '评估' };

export function batchTools(host: RequirementHost): ToolSet {
    const statusOf = async (requirementId: string): Promise<string> =>
        (await host.store.requirementOf(host.taskId, requirementId))?.status ?? 'missing';
    const batchOr = async (batchId: string | undefined): Promise<BatchRecord> => {
        if (batchId === undefined) throw new Error('要给 batch：哪一批（现在可以有多批同时进行，没有「当前批」了）');
        const batch = await host.store.batchOf(host.taskId, batchId);
        if (batch === undefined) throw new Error(`批次不存在：${batchId}`);
        return batch;
    };
    const ctxOf = (): FlowCtx => ({ catalog: host.catalog?.(), taskFlowId: host.taskFlowId?.() ?? null });
    const after = async (next: BatchRecord, hint?: string) => ({
        ok: true,
        ...(await summarize(next, statusOf, ctxOf())),
        ...(hint === undefined ? {} : { next: hint }),
    });

    /** 阶段动作：纯判据 transitionFlow 算出新 current → 落库 + 追加执行事件 */
    const move = async (current: BatchRecord, action: FlowMove, opts: { target?: string; reason?: string }) => {
        const ctx = ctxOf();
        const flow = flowById(ctx.catalog, ctx.taskFlowId);
        if (flow === undefined) {
            throw new Error(
                `批 ${current.id} 没有 flow（任务处于普通需求态：没选工作流）——普通需求不用推阶段；要流程化先在任务上选一条工作流`,
            );
        }
        const before = flowView(ctx, current);
        const next = transitionFlow(flow, current.flow, action, opts.target);
        const updated = await host.store.saveBatch({ taskId: host.taskId, id: current.id, flow: { current: next } });
        await host.store.appendFlowEvent?.({
            taskId: host.taskId,
            batchId: current.id,
            at: Date.now(),
            kind: action,
            from: before.current,
            to: next,
            flowId: flow.id,
            by: 'bot',
            ...(opts.reason === undefined || opts.reason === '' ? {} : { reason: opts.reason }),
        });
        const name = (id: string | null) =>
            id === null ? '已走完' : id === '__assess__' ? '待评估' : (before.steps.find((s) => s.id === id)?.title ?? id);
        return { updated, message: `已${MOVE_LABEL[action]}：${name(before.current)} → ${name(next)}` };
    };

    return {
        batch: tool({
            description: [
                '**何时用**：建 / 改 / 推进一个批次、验收收批，或回应人的修改要求时用（批级内容的唯一写入口）。',
                '**别拿它干什么**：不要在这里写需求正文（那是 `requirement_upsert`）。',
                '',
                ACCOUNT_FLOW,
                '',
                '**批状态是派生的**（按内容算：未开始 / 进行中 / 待验收 / 已收）—— 没有「开始」动作，也没有单独的状态字段。',
                '**你的内部记录（人只看批次）**：`plan`（怎么做）/ `todos`（步骤勾，不挡验收）。要记下来的是非（决策 / 踩坑 / 里程碑 / 学到什么）写 `journal` 工具。',
                '**人的修改要求（notes）**：人写在批上的修改要求 `state: "todo"` 归你改；改完 `action: "reply"`（`noteId` + 「改在哪」）盖章。',
                '',
                '`action`（干什么 + 效果）：',
                '· `create` —— 建批：`title` 必填；**效果**：任务工作流态时新批 current = 第一阶段，普通需求态建无 flow 批，回包带 `id`（之后 requirement_upsert 的 batch 用它）。',
                '· `update` —— 改批字段（`title` / `requirements` / `plan` / `todos` / `git`，传的整列替换）——**效果**：只改这批，不动需求状态。',
                '· `advance` —— 当前阶段做完 → 下一阶段（末阶段 → 走完 null）——**效果**：记一条 advance 执行事件（by 按调用者）；批状态跟着派生（flow 走完才可能待验收）。',
                '· `skip`   —— 当前阶段不做 → 跳过（同推进但不代表做过）——**效果**：记一条 skip 执行事件，该阶段不算未完成。',
                '· `reject` —— 打回到更早阶段（`to` 必填：只能选当前阶段**之前**的；走完后可选任一阶段；可带 `reason`）——**效果**：记一条 reject 执行事件，current 退回 `to`。',
                '· `assess` —— 待评估（换流 / 改模板 / 启用工作后）→ 选一个实际阶段；不给 `batch` = 把任务下**全部待评估批一次重设**（`to` 缺省 = 当前流第一步；你握有全部上下文，可自行规划重设到哪步）——**效果**：记 assess 事件，批回到正常阶段。',
                '· `reply`  —— 回应人写的修改要求：`noteId` + 一句「改在哪」——**效果**：该修改要求从 todo 变 check（仍挡验收，等人复查收掉）。',
                '· `accept` —— 自行验收收批（仅自动挡）——**效果**：需求全 closed + 批 closed；需要 需求全 done + 修改要求全收掉 + flow 走完（current=null）才过，否则报错说明差什么；人参与挡会被拒。',
                '· `close`  —— 取消这批——**效果**：只打 closed 标记（成员留在批上不动，可 restore）。',
                '· `restore`—— 恢复取消的批（要 `batch`）——**效果**：重新打开，成员原样还在。',
                '**验收闸**：需求全标 done + 修改要求全收掉 + flow 走完（current 为 null）才能验收；自动挡（默认）由你 `action: "accept"` 收批，人参与挡由人点。',
            ].join('\n'),
            inputSchema: z.object({
                action: z.enum(['create', 'update', 'advance', 'skip', 'reject', 'assess', 'reply', 'accept', 'close', 'restore']),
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
                to: z.string().optional().describe('`reject` / `assess` 用：目标阶段 id（flow 步骤，如 dev）'),
                reason: z.string().optional().describe('`reject` 用：为什么打回（一句话，可选）'),
                noteId: z.string().optional().describe('`reply` 用：要回应的修改要求 id'),
                reply: z.string().optional().describe('`reply` 用：一句「改在哪 / 怎么改的」'),
            }),
            execute: async (input) => {
                const { action } = input;
                if (action === 'create') {
                    const title = (input.title ?? '').trim();
                    if (title === '') throw new Error('create 要给 title（一句话说清这批是什么）');
                    const ctx = ctxOf();
                    const flow = flowById(ctx.catalog, ctx.taskFlowId);
                    // 批 24 v3：默认工作态 —— 任务没选流 = 普通需求态，也能建批（不流程化）；选了流 = 工作流态（从第一阶开始）
                    const created = await host.store.saveBatch({
                        taskId: host.taskId,
                        title,
                        ...(flow === undefined ? {} : { flow: { current: flow.steps[0]!.id } }),
                        ...(input.requirements === undefined ? {} : { requirements: input.requirements }),
                        ...(input.plan === undefined ? {} : { plan: input.plan }),
                        ...(input.todos === undefined ? {} : { todos: todosOf(input.todos) }),
                        ...(input.git === undefined ? {} : { git: input.git }),
                    });
                    return after(created);
                }

                if (action === 'update') {
                    const current = await batchOr(input.batch);
                    const updated = await host.store.saveBatch({
                        taskId: host.taskId,
                        id: current.id,
                        ...(input.title === undefined ? {} : { title: input.title }),
                        ...(input.requirements === undefined ? {} : { requirements: input.requirements }),
                        ...(input.plan === undefined ? {} : { plan: input.plan }),
                        ...(input.todos === undefined ? {} : { todos: todosOf(input.todos) }),
                        ...(input.git === undefined ? {} : { git: input.git }),
                    });
                    return after(updated);
                }

                if (action === 'advance' || action === 'skip') {
                    const current = await batchOr(input.batch);
                    const { updated, message } = await move(current, action, {});
                    return after(updated, message);
                }

                if (action === 'assess') {
                    const ctx = ctxOf();
                    const flow = flowById(ctx.catalog, ctx.taskFlowId);
                    if (flow === undefined) {
                        throw new Error('任务处于普通需求态（没选工作流）——没有待评估的批');
                    }
                    // to 缺省 = 当前流第一步（一键重设）
                    const to = input.to !== undefined && input.to !== '' ? input.to : flow.steps[0]!.id;
                    if (input.batch === undefined || input.batch === '') {
                        // 不给 batch：把任务下全部待评估的未收批一起评估到 to（一键重设）
                        const all = await host.store.listBatches(host.taskId);
                        const pending = all.filter((item) => item.status !== 'closed' && flowView(ctx, item).assess);
                        if (pending.length === 0) {
                            return { ok: true, assessed: [], count: 0, next: `没有待评估的批（都还在正常阶段里）` };
                        }
                        const assessed = [];
                        for (const item of pending) {
                            const { updated, message } = await move(item, 'assess', { target: to });
                            assessed.push({ ...(await summarize(updated, statusOf, ctx)), message });
                        }
                        return {
                            ok: true,
                            count: assessed.length,
                            assessed,
                            next: `已批量评估 ${String(assessed.length)} 个待评估批 → ${to}`,
                        };
                    }
                    const current = await batchOr(input.batch);
                    const { updated, message } = await move(current, 'assess', { target: to });
                    return after(updated, message);
                }

                if (action === 'reject') {
                    if (input.to === undefined || input.to === '') {
                        throw new Error('reject 要给 to：打回到哪个阶段（步骤清单见 flow.steps，如 dev）');
                    }
                    const current = await batchOr(input.batch);
                    const ctx = ctxOf();
                    const view = flowView(ctx, current);
                    if (view.flow === null) throw new Error(`批 ${current.id} 没有 flow —— 没有可打回的阶段`);
                    const targets = rejectTargets(view).map((step) => step.id);
                    if (!targets.includes(input.to)) {
                        throw new Error(
                            targets.length === 0
                                ? `批 ${current.id} 现在没有可打回的更早阶段（当前是第一阶段或待评估）`
                                : `只能打回到更早的阶段（可选：${targets.join(' / ')}）`,
                        );
                    }
                    const { updated, message } = await move(current, 'reject', {
                        target: input.to,
                        ...(input.reason === undefined ? {} : { reason: input.reason }),
                    });
                    return after(updated, message);
                }

                if (action === 'reply') {
                    if (input.noteId === undefined || input.noteId === '') throw new Error('reply 要给 noteId：回哪一条修改要求');
                    if ((input.reply ?? '').trim() === '') throw new Error('reply 要写一句「改在哪」');
                    const updated = await host.store.replyBatchNote(host.taskId, input.noteId, input.reply ?? '', input.batch);
                    return after(updated);
                }

                if (action === 'accept') {
                    const current = await batchOr(input.batch);
                    const mode = host.approvalMode?.() ?? 'auto';
                    if (mode !== 'auto') {
                        throw new Error('当前是「人参与」挡：批验收由人点（`batch` 不能替人收批）');
                    }
                    if (host.store.acceptBatch === undefined) {
                        throw new Error('当前宿主不支持自动验收（缺 acceptBatch 端口）');
                    }
                    const ctx = ctxOf();
                    const accepted = await host.store.acceptBatch(host.taskId, current.id, {
                        catalog: ctx.catalog,
                        taskFlowId: ctx.taskFlowId,
                    });
                    return after(accepted.batch, '已验收收批（自动挡）');
                }

                if (action === 'restore') {
                    if (input.batch === undefined || input.batch === '') throw new Error('restore 要给 batch：恢复哪一批');
                    const current = await batchOr(input.batch);
                    if (current.status !== 'closed') throw new Error(`批 ${current.id} 还没取消（只有取消的批可以恢复）`);
                    if (current.closedReason !== 'cancel') {
                        throw new Error(
                            current.closedReason === 'accept'
                                ? `批 ${current.id} 已经验收收口了，不能恢复（只有取消的批可以恢复）`
                                : `批 ${current.id} 是旧的已收批（没有取消记录，按已收口处理），不能恢复`,
                        );
                    }
                    const restored = await host.store.saveBatch({
                        taskId: host.taskId,
                        id: current.id,
                        closedAt: null,
                        closedReason: null,
                    });
                    return after(restored, '已恢复（未关闭）');
                }

                // close：取消这批（成员留在批上不动，可恢复）
                const current = await batchOr(input.batch);
                if (current.status === 'closed') throw new Error(`批 ${current.id} 已经收过了`);
                const closed = await host.store.saveBatch({
                    taskId: host.taskId,
                    id: current.id,
                    closedAt: Date.now(),
                    closedReason: 'cancel',
                });
                return after(closed, '这批已取消');
            },
        }),
    };
}
