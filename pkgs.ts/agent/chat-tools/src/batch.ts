// tools/batch.ts —— 批次（需求批）的**唯一写入口**（2026-12-16：以批次为中心）。
//
// 用户 2026-12-16 裁：
//   · 批次是唯一容器：所有需求都在某批里（含还没开始的准备批 prep）；
//   · 批次三态：`prep`（准备，可多条）→ `active`（进行中，同时只能一条）→ `closed`（已收）；
//   · **验收是人点的**：bot 只标需求 `done`；`accept` 不在这里（人在界面上点 / `units.acceptBatch`）。
//   · 批的 `plan` / `todos` / `memo` 是 bot 的内部记录（人只看批次与需求完成状态）。
//
// 为什么不拆成多个工具：参数几乎相同（batch + 字段），一个工具 + `action` 判别式就能把
// 「改批却给了批号外的参数」挡在 schema 外，模型也只用记一个名字。

import { tool, type ToolSet } from 'ai';
import { z } from 'zod';

import type { BatchRecord, UnitTodo } from '@diy-agent/work/store';
import { ACCOUNT_FLOW } from './units';
import type { UnitHost } from '@diy-agent/entity-runtime';

/** 用户给的一列勾：只有 bot 的内部记录（`todos` 不再挡验收） */
function todosOf(items: readonly { text: string; done?: boolean; note?: string }[]): UnitTodo[] {
    return items.map((todo, index) => ({
        id: `c${String(index + 1)}`,
        text: todo.text,
        done: todo.done === true,
        note: todo.note ?? '',
    }));
}

/** 回给模型的那一份：批摘要（全量在下一轮 system 的 `vars.batches` 里） */
function summarize(batch: BatchRecord, statusOf: (id: string) => string) {
    return {
        id: batch.id,
        batch: `批 ${batch.id}`,
        title: batch.title,
        status: batch.status,
        requirements: batch.requirements.map((id) => ({ id, status: statusOf(id) })),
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
        ...(batch.git.worktree === '' && batch.git.branch === '' && batch.git.pr === '' ? {} : { git: batch.git }),
        closed: batch.status === 'closed',
    };
}

export function batchTools(host: UnitHost): ToolSet {
    const statusOf = (unitId: string): string => host.store.unitOf(host.taskId, unitId)?.status ?? 'missing';
    const activeOf = (): BatchRecord => {
        const batch = host.store.activeBatchOf(host.taskId);
        if (batch === undefined) {
            throw new Error('这个任务现在没有进行中的批（active）：建一批（start）或把准备批 start 再动手');
        }
        return batch;
    };
    const batchOr = (batchId: string | undefined): BatchRecord => {
        if (batchId === undefined) return activeOf();
        const batch = host.store.batchOf(host.taskId, batchId);
        if (batch === undefined) throw new Error(`批次不存在：${batchId}`);
        return batch;
    };
    const after = (next: BatchRecord, hint?: string) => ({
        ok: true,
        ...summarize(next, statusOf),
        ...(hint === undefined ? {} : { next: hint }),
    });

    return {
        batch: tool({
            description: [
                '**何时用**：建 / 改 / 开始 / 放弃一个批次，或回应人的批注时用（批级内容的唯一写入口）。',
                '**别拿它干什么**：不要在这里写需求正文（那是 `requirement_upsert`）；也不要收批 / 验收（那是人点的）。',
                '',
                ACCOUNT_FLOW,
                '',
                '**批三态**：`prep`（准备，可多条，bot 可先写 plan / memo）→ `active`（进行中，同时只能一条）→ `closed`（已收 / 放弃）。',
                '**你的内部记录（人只看批次）**：`plan`（怎么做）/ `todos`（步骤勾，不挡验收）/ `memo`（**记事本** —— 压缩会忘事，关键结论 / 卡点 / 下一步随时写）。',
                '**人的意见（notes）**：人写在批上的批注 `state: "todo"` 归你改；改完 `action: "reply"`（`noteId` + 「改在哪」）盖章。',
                '',
                '`action`：',
                '· `create` —— 建一批：`title` 必填（一句话说清这批是什么）；默认 `prep`（可传 `status: "active"`）。',
                '· `update` —— 改这批的字段（`title` / `requirements` / `plan` / `todos` / `accept` / `invariant` / `git` / `memo` / `status`）；',
                '· `start`  —— 把准备批改成进行中（`prep → active`；同一任务同时只能一条 active）；',
                '· `reply`  —— 回应人写的批注：`noteId` + 一句「改在哪」；',
                '· `close`  —— 放弃这批（还 open 的需求会挪进准备批「收件箱」，不删）。',
            ].join('\n'),
            inputSchema: z.object({
                action: z.enum(['create', 'update', 'start', 'reply', 'close']),
                batch: z
                    .string()
                    .optional()
                    .describe('批号；不给 = 当前 active 批（create 时不用）'),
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
                    .object({
                        worktree: z.string().optional(),
                        branch: z.string().optional(),
                        pr: z.string().optional(),
                    })
                    .optional()
                    .describe('这批活落在哪个 git 现场（缺省的部分沿用旧值）'),
                memo: z.string().optional().describe('bot 的记事本：关键结论 / 卡点 / 下一步（防压缩忘事）'),
                status: z
                    .enum(['prep', 'active'])
                    .optional()
                    .describe('只用于 create（默认 prep）/ update（prep ↔ active）；收口只能人验收或 close'),
                noteId: z.string().optional().describe('`reply` 用：要回应的批注 id'),
                reply: z.string().optional().describe('`reply` 用：一句「改在哪 / 怎么改的」'),
            }),
            execute: async (input) => {
                const { action } = input;
                if (action === 'create') {
                    const title = (input.title ?? '').trim();
                    if (title === '') throw new Error('create 要给 title（一句话说清这批是什么）');
                    const created = host.store.saveBatch({
                        taskId: host.taskId,
                        title,
                        status: input.status ?? 'prep',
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
                    const current = batchOr(input.batch);
                    const updated = host.store.saveBatch({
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
                        ...(input.status === undefined ? {} : { status: input.status }),
                    });
                    return after(updated);
                }

                if (action === 'start') {
                    const current = batchOr(input.batch);
                    if (current.status === 'closed') throw new Error(`批 ${current.id} 已经收了，不能再 start`);
                    const updated = host.store.saveBatch({ taskId: host.taskId, id: current.id, status: 'active' });
                    return after(updated);
                }

                if (action === 'reply') {
                    if (input.noteId === undefined || input.noteId === '') throw new Error('reply 要给 noteId：回哪一条批注');
                    if ((input.reply ?? '').trim() === '') throw new Error('reply 要写一句「改在哪」');
                    const updated = host.store.replyBatchNote(host.taskId, input.noteId, input.reply ?? '', input.batch);
                    return after(updated);
                }

                // close：放弃这批 —— 还 open 的需求挪进准备批「收件箱」（不删、不关）
                const current = batchOr(input.batch);
                if (current.status === 'closed') throw new Error(`批 ${current.id} 已经收过了`);
                const remaining = current.requirements.filter((id) => {
                    const unit = host.store.unitOf(host.taskId, id);
                    return unit !== undefined && unit.status !== 'closed';
                });
                let movedTo: string | undefined;
                if (remaining.length > 0) {
                    const batches = host.store.listBatches(host.taskId);
                    let inbox = batches.find((b) => b.status === 'prep' && b.title === '收件箱' && b.id !== current.id);
                    if (inbox === undefined) {
                        inbox = host.store.saveBatch({ taskId: host.taskId, title: '收件箱', status: 'prep' });
                    }
                    const add = remaining.filter((id) => !inbox.requirements.includes(id));
                    if (add.length > 0) {
                        host.store.saveBatch({
                            taskId: host.taskId,
                            id: inbox.id,
                            requirements: [...inbox.requirements, ...add],
                        });
                    }
                    movedTo = inbox.id;
                }
                const closed = host.store.saveBatch({
                    taskId: host.taskId,
                    id: current.id,
                    status: 'closed',
                    closedAt: Date.now(),
                    ...(remaining.length > 0 ? { requirements: [] } : {}),
                });
                return after(
                    closed,
                    movedTo === undefined
                        ? '这批放弃了'
                        : `这批放弃了；还 open 的需求挪到了准备批「收件箱」（批 ${movedTo}）`,
                );
            },
        }),
    };
}
