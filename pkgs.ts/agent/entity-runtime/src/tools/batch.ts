// tools/batch.ts —— 当前工作包（批次）的**唯一写入口**：批级内容只写在这里。
//
// 为什么单开一个工具而不是往 `unit_update` 上加参数（2026-12-12 用户定，方案见
// `docs/plans/2026-12-12-batch-workpack.md`）：
//   · unit 只回答「要什么」（一句需求 + 状态 + 谁在做 + 人的批注）；
//   · 「这批怎么做 / 一起勾的 todo / 一次验完的场景 / 跨条不变量 / worktree 与 PR」
//     天然是**整批一份**的，挂在某一条 unit 上就必然抄成几份、迟早漂。
// 所以：unit 上没有 plan / todos / accept，写它们只能走这里。
//
// 只保留「现在这一批」：不给排队、优先级、多批并行 —— 那属于排期，账本不排期。
//
// 为什么不拆成六个工具：六个名字要模型记六次「哪个是我现在要的」，而它们的参数几乎一样；
// 一个工具 + `action` 判别式联合，schema 校验就能把「开批却给了 id」这类错挡在门外。

import { tool, type ToolSet } from 'ai';
import { z } from 'zod';

import type { BatchRecord, UnitTodo } from '../db';
import type { UnitHost } from './units';

/** 工具写在档案里的动作名（`task.batch.*`，与 `task.unit.*` 同一套命名） */
const EVENT = {
    opened: 'task.batch.opened',
    updated: 'task.batch.updated',
    accepted: 'task.batch.accepted',
    closed: 'task.batch.closed',
} as const;

/**
 * 用户给的一列勾：只有 bot 的勾（2026-12-10 用户裁 —— 人不再逐条点，
 * 「验收」是人在批次卡上点一次）。缺 `id` 按序号补 `c1` / `c2`。
 */
function todosOf(items: readonly { text: string; done?: boolean; note?: string }[]): UnitTodo[] {
    return items.map((todo, index) => ({
        id: `c${String(index + 1)}`,
        text: todo.text,
        done: todo.done === true,
        note: todo.note ?? '',
    }));
}

/**
 * 回给模型的那一份：只给「这批是哪几条、各自什么状态、还差几项勾」——
 * 全量树在下一轮 system 上下文里（`units` 节），这里不重复搬。
 */
function summarize(batch: BatchRecord, statusOf: (id: string) => string) {
    return {
        id: batch.id,
        batch: `批 ${batch.id}`,
        title: batch.title,
        status: batch.status,
        requirements: batch.requirements.map((id) => ({ id, status: statusOf(id) })),
        todos: batch.todos.map((todo) => ({ id: todo.id, text: todo.text, done: todo.done })),
        ...(batch.plan === '' ? {} : { plan: batch.plan }),
        ...(batch.accept === '' ? {} : { accept: batch.accept }),
        ...(batch.invariant === '' ? {} : { invariant: batch.invariant }),
        ...(batch.git.worktree === '' && batch.git.branch === '' && batch.git.pr === ''
            ? {}
            : { git: batch.git }),
        closed: batch.status === 'closed',
    };
}

export function batchTools(host: UnitHost): ToolSet {
    /** 一批里某条的状态（给回包用：人一眼看得出这批还剩哪几条没关） */
    const statusOf = (unitId: string): string => host.store.unitOf(host.taskId, unitId)?.status ?? 'missing';
    const active = (): BatchRecord => {
        const batch = host.store.activeBatchOf(host.taskId);
        if (batch === undefined) {
            throw new Error('这个任务现在没有当前批次：先 unit_batch({ action: "open", title, requirements }) 开一批');
        }
        return batch;
    };
    const emit = (event: string, data: unknown): void => {
        host.store.appendUnitEvent({ taskId: host.taskId, event, data });
    };
    /** 收完 / 放弃之后给一句下一步：不然模型就停在「批没了」这件事上 */
    const afterBatch = (next: BatchRecord, hint: string): Record<string, unknown> => {
        const board = host.store.listUnits(host.taskId);
        /*
         * 池子 = 还 open 且**不在当前批**里的那些（同一条不在两处出现）。
         * 注意取的是 `activeBatchOf` 而不是 `next`：收批 / 放弃之后这批已经 closed，
         * 它的 requirements 全回池子 —— 拿 `next` 算会把它们当「还在批里」而算丢。
         */
        const members = new Set(host.store.activeBatchOf(host.taskId)?.requirements ?? []);
        const pool = board
            .filter((unit) => unit.status === 'open' && !members.has(unit.id))
            .map((unit) => unit.id);
        return {
            ok: true,
            ...summarize(next, statusOf),
            pool,
            ...(next.status === 'closed' ? { next: hint } : {}),
        };
    };

    return {
        unit_batch: tool({
            description: [
                '当前工作包（批次）：**批级内容的唯一写入口**（做法 / 统一的勾 / 一次验完的场景 / 跨条不变量 / git 现场）。',
                '',
                '一条 unit 只是「一句要求」—— **不要在 unit 上写计划或 todo**：',
                '同一批几条一起做时，做法与勾都写在批次里一份；只有一批做完收掉，才开下一批。',
                '',
                '`action`：',
                '· `open`  —— 开一批：`title` 一句话说这批是什么，`requirements` 给全**这批是哪几条**（有序 = 做的顺序）；',
                '· `update`—— 改这批的字段（`plan` / `todos` / `accept` / `invariant` / `git` / `title` / `requirements`），只写要改的那几个；',
                '· `add`   —— 把几条 unit 加进这批（给 `requirements`）；',
                '· `kick`  —— 把一条踢出去（那条回待选池，自己没被关）：给 `unit`；',
                '· `accept`—— 收批：本批 todo 全勾完时，把这几条里还 open 的一次关掉；',
                '· `close` —— 放弃这批（条目回池、不关）。',
                '',
                '`todos` 是**整批统一的勾**：一条一行，bot 做完就把它勾上（`done: true`）——',
                '人看的是一张批次卡上的进度，而不是每条 unit 各自的清单。',
                '收批后批次卡消失；**下一批要重新 open**，不要试图加回已收的批。',
            ].join('\n'),
            inputSchema: z.object({
                action: z.enum(['open', 'update', 'add', 'kick', 'accept', 'close']),
                title: z.string().optional().describe('这批的一句话（开批时给；update 也能改）'),
                requirements: z
                    .array(z.string())
                    .optional()
                    .describe('这一批是哪几条 unit（id，**有序 = 做的顺序**）。open 时给全；add 时是新增的那几条'),
                plan: z
                    .string()
                    .optional()
                    .describe('这几条怎么做（整批一份：步骤 / 改哪片代码 / 怎么验）—— 只写在批次里，不要写进 unit'),
                todos: z
                    .array(
                        z.object({
                            text: z.string().describe('一件要做的事，粒度到「能勾掉」'),
                            done: z.boolean().optional().describe('你（bot）勾的「这件做完了」；缺省未勾'),
                            note: z.string().optional(),
                        }),
                    )
                    .optional()
                    .describe('整批统一的勾（整列替换：一条一行，只勾你自己做完的）'),
                accept: z.string().optional().describe('一次把这几条都验掉的那段操作（可空）'),
                invariant: z.string().optional().describe('跨条硬约束：这批里任何一条都不能破的那句（可空）'),
                git: z
                    .object({
                        worktree: z.string().optional(),
                        branch: z.string().optional(),
                        pr: z.string().optional(),
                    })
                    .optional()
                    .describe('这批活落在哪个 git 现场（可空，边做边填）'),
                unit: z.string().optional().describe('`kick` 用：要踢出去的那条 unit id'),
            }),
            execute: async ({ action, title, requirements, plan, todos, accept, invariant, git, unit }) => {
                if (action === 'open') {
                    const title0 = (title ?? '').trim();
                    if (title0 === '') throw new Error('开批要给 title（一句话说清这批是什么）');
                    if ((requirements ?? []).length === 0) {
                        throw new Error('开批要给 requirements：这批是哪几条（先 unit_list / 看上下文里的待选池挑）');
                    }
                    const opened = host.store.saveBatch({
                        taskId: host.taskId,
                        title: title0,
                        requirements: requirements ?? [],
                        ...(plan === undefined ? {} : { plan }),
                        ...(todos === undefined ? {} : { todos: todosOf(todos) }),
                        ...(accept === undefined ? {} : { accept }),
                        ...(invariant === undefined ? {} : { invariant }),
                        ...(git === undefined ? {} : { git }),
                    });
                    emit(EVENT.opened, {
                        id: opened.id,
                        title: opened.title,
                        requirements: opened.requirements,
                    });
                    return afterBatch(opened, '');
                }

                if (action === 'update') {
                    const current = active();
                    const updated = host.store.saveBatch({
                        taskId: host.taskId,
                        id: current.id,
                        ...(title === undefined ? {} : { title }),
                        ...(requirements === undefined ? {} : { requirements }),
                        ...(plan === undefined ? {} : { plan }),
                        ...(todos === undefined ? {} : { todos: todosOf(todos) }),
                        ...(accept === undefined ? {} : { accept }),
                        ...(invariant === undefined ? {} : { invariant }),
                        ...(git === undefined ? {} : { git }),
                    });
                    emit(EVENT.updated, {
                        id: updated.id,
                        fields: {
                            ...(title === undefined ? {} : { title }),
                            ...(requirements === undefined ? {} : { requirements }),
                            ...(plan === undefined ? {} : { plan }),
                            ...(todos === undefined ? {} : { todos: updated.todos }),
                            ...(accept === undefined ? {} : { accept }),
                            ...(invariant === undefined ? {} : { invariant }),
                            ...(git === undefined ? {} : { git }),
                        },
                    });
                    return afterBatch(updated, '');
                }

                if (action === 'add') {
                    const current = active();
                    const add = (requirements ?? []).filter((id) => !current.requirements.includes(id));
                    if (add.length === 0) throw new Error('add 要给 requirements：加哪几条（且不能已经在这批里）');
                    const updated = host.store.saveBatch({
                        taskId: host.taskId,
                        id: current.id,
                        requirements: [...current.requirements, ...add],
                    });
                    emit(EVENT.updated, { id: updated.id, fields: { added: add } });
                    return afterBatch(updated, '');
                }

                if (action === 'kick') {
                    if (unit === undefined || unit === '') throw new Error('kick 要给 unit：踢哪一条');
                    const updated = host.store.dropBatchRequirement(host.taskId, unit);
                    emit(EVENT.updated, { id: updated.id, fields: { kicked: unit } });
                    return afterBatch(updated, '');
                }

                if (action === 'accept') {
                    const current = active();
                    const result = host.store.acceptBatch(host.taskId);
                    emit(EVENT.accepted, { id: current.id, closed: result.closed });
                    return afterBatch(result.batch, '这批已收口 —— 挑下一批（先看待选池里哪几条是一件事，再 open）');
                }

                // close：放弃这批（条目回池、不关）—— 与「收批」是两件事
                const current = active();
                const closed = host.store.saveBatch({
                    taskId: host.taskId,
                    id: current.id,
                    status: 'closed',
                    closedAt: Date.now(),
                });
                emit(EVENT.closed, { id: closed.id, title: closed.title });
                return afterBatch(closed, '这批放弃了（条目都还在待选池里，没被关）—— 挑下一批');
            },
        }),
    };
}
