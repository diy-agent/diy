// tools/batch.ts —— 批次（需求批）的**唯一写入口**（2026-12-16：以批次为中心）。
//
// 用户 2026-12-16 裁：
//   · 批次是唯一容器：所有需求都在某批里；
//   · **验收是人点的**：bot 只标需求 `done`；`accept` 不在这里（人在界面上点 / `requirements.acceptBatch`）。
//   · 批的 `plan` / `todos` / `memo` 是 bot 的内部记录（人只看批次与需求完成状态）。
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
import { ACCOUNT_FLOW } from './requirements';
import type { RequirementHost } from '@diy-agent/entity-runtime';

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
async function summarize(batch: BatchRecord, statusOf: (id: string) => string | Promise<string>) {
    return {
        id: batch.id,
        batch: `批 ${batch.id}`,
        title: batch.title,
        status: batch.status,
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
        ...(batch.memo === '' ? {} : { memo: batch.memo }),
        ...(batch.accept === '' ? {} : { accept: batch.accept }),
        ...(batch.invariant === '' ? {} : { invariant: batch.invariant }),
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
        ...(await summarize(next, statusOf)),
        ...(hint === undefined ? {} : { next: hint }),
    });

    return {
        batch: tool({
            description: [
                '**何时用**：建 / 改 / 开始 / 放弃一个批次，或回应人的修改要求时用（批级内容的唯一写入口）。',
                '**别拿它干什么**：不要在这里写需求正文（那是 `requirement_upsert`）；也不要收批 / 验收（那是人点的）。',
                '',
                ACCOUNT_FLOW,
                '',
                '**批状态是派生的**（按内容算：未开始 / 进行中 / 待验收 / 已收）—— 没有「开始」动作，也没有单独的状态字段。',
                '**你的内部记录（人只看批次）**：`plan`（怎么做）/ `todos`（步骤勾，不挡验收）/ `memo`（**记事本** —— 压缩会忘事，关键结论 / 卡点 / 下一步随时写）。',
                '**人的修改要求（notes）**：人写在批上的修改要求 `state: "todo"` 归你改；改完 `action: "reply"`（`noteId` + 「改在哪」）盖章。',
                '',
                '`action`：',
                '· `create` —— 建一批：`title` 必填（一句话说清这批是什么）。',
                '· `update` —— 改这批的字段（`title` / `requirements` / `plan` / `todos` / `accept` / `invariant` / `git` / `memo`）；`git` 是**现场列表**（每项 `worktree` / `branch` / `pr`，可多条跨仓库；传了整列替换）；',
                '· `reply`  —— 回应人写的修改要求：`noteId` + 一句「改在哪」；',
                '· `close`  —— 取消这批（成员留在批上不动）。',
                '· `restore`—— 恢复取消的批（要 `batch`，成员原样还在）。',
            ].join('\n'),
            inputSchema: z.object({
                action: z.enum(['create', 'update', 'reply', 'close', 'restore']),
                batch: z
                    .string()
                    .optional()
                    .describe('批号（必填：没有「当前批」了；create 时不用）'),
                title: z.string().optional().describe('这批的一句话'),
                requirements: z
                    .array(z.string())
                    .optional()
                    .describe('这批是哪几条需求（id，**有序 = 做的顺序**；整列替换）'),
                plan: z.string().optional().describe('这几条怎么做（整批一份：步骤 / 改哪片代码 / 怎么验）'),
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
                accept: z.string().optional().describe('验收场景（怎么做才算过）'),
                invariant: z.string().optional().describe('跨条硬约束：这批里任何一条都不能破的那句'),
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
                memo: z.string().optional().describe('bot 的记事本：关键结论 / 卡点 / 下一步（防压缩忘事）'),
                noteId: z.string().optional().describe('`reply` 用：要回应的修改要求 id'),
                reply: z.string().optional().describe('`reply` 用：一句「改在哪 / 怎么改的」'),
            }),
            execute: async (input) => {
                const { action } = input;
                if (action === 'create') {
                    const title = (input.title ?? '').trim();
                    if (title === '') throw new Error('create 要给 title（一句话说清这批是什么）');
                    const created = await host.store.saveBatch({
                        taskId: host.taskId,
                        title,
                        ...(input.requirements === undefined ? {} : { requirements: input.requirements }),
                        ...(input.plan === undefined ? {} : { plan: input.plan }),
                        ...(input.todos === undefined ? {} : { todos: todosOf(input.todos) }),
                        ...(input.accept === undefined ? {} : { accept: input.accept }),
                        ...(input.invariant === undefined ? {} : { invariant: input.invariant }),
                        ...(input.git === undefined ? {} : { git: input.git }),
                        ...(input.memo === undefined ? {} : { memo: input.memo }),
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
                        ...(input.accept === undefined ? {} : { accept: input.accept }),
                        ...(input.invariant === undefined ? {} : { invariant: input.invariant }),
                        ...(input.git === undefined ? {} : { git: input.git }),
                        ...(input.memo === undefined ? {} : { memo: input.memo }),
                    });
                    return after(updated);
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
