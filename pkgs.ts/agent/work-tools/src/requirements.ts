// tools/requirements.ts —— 任务「需求」账本的读写工具（2026-12-16 改名：requirement_* → requirement_*）。
//
// 用户 2026-12-16 裁（批次为中心 + 多值操作）：
//   · `requirement_*` 改名为 `requirement_*`；**一次能操作多条 item**（`requirement_upsert` 取代逐条 add/update）；
//   · **每条需求必属某一批**：`requirement_upsert` 的 `batch` 必填（2026-12-20 用户裁：**不再自动建批**，
//     建批与需求分开 —— 新批由 `batch({ action: "create" })` 显式建）；
//   · 查询也能一次多条（`requirement_get({ ids })` / 按批取）。
//
// 需求只有 `requirement`（需求全文）+ `status`：`open` → `done`（**bot 标注完成**）→ `closed`（验收收批时关：自动挡 bot / 人参与挡人点）。
// 做法 / 步骤 / todos 是批次上的内部记录（`batch` 工具）—— 不写进需求。
//
// 与 journal 的分工（用户 2026-11-24 裁）：需求变更走事件（`task.requirement.*`）不进 journal ——
// journal 最近 24 条要进 system 上下文，需求变更频率高，塞进去会把真决策挤出去。

import { tool, type ToolSet } from 'ai';
import { z } from 'zod';

import { batchFlowView, statusWithFlow } from '@diy-agent/protocol';
import type { RequirementHost } from '@diy-agent/work-contracts';
import type { RequirementRecord, RequirementStatus } from '@diy-agent/work/store';

/**
 * 需求短名：全文第一行、截到 `max` 字（超出加省略号）。
 *
 * 「`requirementLabel` 归调用方」（审计 ②）：字典式的截断归工具层自持，不再值导入 `@diy-agent/work`；
 * 口径与 `@diy-agent/work` 的同名 helper 一致（不存第二份 title，按视图宽度现截）。
 */
function requirementLabel(requirement: string, max: number): string {
    const firstLine = requirement.trim().split('\n')[0] ?? '';
    const text = firstLine.trim();
    return text.length > max ? `${text.slice(0, max)}…` : text;
}

async function findBatchOfRequirement(
    host: RequirementHost,
    requirementId: string,
): Promise<string | undefined> {
    for (const batch of await host.store.listBatches(host.taskId)) {
        if (batch.requirements.includes(requirementId)) return batch.id;
    }
    return undefined;
}

async function batchIdOfRequirement(
    host: RequirementHost,
    requirementId: string,
): Promise<string | undefined> {
    return findBatchOfRequirement(host, requirementId);
}

/**
 * 账本的四步用法 —— `requirement_*` 与 `batch` 工具的描述共用这一段。
 * 为什么整段共用而不是各写一份：工具描述是模型**唯一**会认真读的说明书，两处写两遍迟早分叉。
 */
export const ACCOUNT_FLOW = [
    '**账本怎么用（批次为中心）**',
    '1. `batch({ action: "create", title })` —— 先显式建一批（**不会自动建批**）；',
    '2. `requirement_upsert({ batch, items })` —— 落「要做成哪些东西」：一条 = 一件能被验收的产出，**batch 必填**；',
    '3. 做活时每做完一条**立刻** `requirement_upsert({ items: [{ id, status: "done" }] })` 标完成（可一次多条）——',
    '   **需求勾选只有 AI 能做，人界面没有打勾按钮，人只写修改要求（notes）+ 打回**；',
    '   批的 `plan` / `todos` 是你自己的内部记录（`batch update`）；',
    '   任务处于**工作流态**（选了 flow）时，批的 flow **只记当前阶段**（current）：做完当前阶段用 `batch({ action: "advance", batch })` 推进到下一阶段；不做这步用 `batch({ action: "skip", batch })`；退回到更早阶段用 `batch({ action: "reject", batch, to, reason? })`（只能往回）；待评估（换流 / 模板改版后）先 `batch({ action: "assess", batch, to })` 选阶段；阶段有 hint 告诉你要做到什么；**flow 没走完不算待验收**（批状态是进行中，验收闸要求 current 走完为 null）。',
    '4. 验收收批：需求全标 done **且 flow 走完（无 flow 的批跳过）**、修改要求全收掉才过。**审批挡**：自动挡（默认）→ 你自己 `batch({ action: "accept", batch })` 收批（批 closed、需求 closed）；人参与挡 → 在正文说一句「批 N 等你验收」，人点验收（你调不了）；',
    '   人写修改要求后你改完用 `batch({ action: "reply", noteId, reply })` 盖章；没标 done / flow 没收完前不要说「等你验收」。',
    '5. 批状态是**派生的**（未开始 / 进行中 / 待验收 / 已收：需求全 done 且 flow 走完才待验收）：没有手工「开始」动作，多条批可同时进行中；任务默认工作态（普通需求态 / 工作流态两种，账本常驻）。',
].join('\n');

async function requireRequirement(host: RequirementHost, id: string): Promise<RequirementRecord> {
    const requirement = await host.store.requirementOf(host.taskId, id);
    if (requirement === undefined) throw new Error(`需求不存在：${id}（先 requirement_list 看现在的账本）`);
    return requirement;
}

async function itemOf(
    host: RequirementHost,
    requirement: RequirementRecord,
): Promise<{
    id: string;
    number: number;
    requirement: string;
    status: RequirementStatus;
    batch: string | null;
    source: string;
}> {
    return {
        id: requirement.id,
        number: requirement.number,
        requirement: requirement.requirement,
        status: requirement.status,
        batch: (await batchIdOfRequirement(host, requirement.id)) ?? null,
        source: requirement.source,
    };
}

/**
 * 四类工具：upsert（多值新建/修改）/ get（多值查）/ list（全账本）/ drop（多值删）。
 * 返回给模型的都只是**确认 + 变化**，不回整棵树 —— 下一步 system 的 `vars.batches` 已经有全量。
 */
export function requirementTools(host: RequirementHost): ToolSet {
    return {
        /**
         * 需求新建 / 修改（多值一次）。2026-12-16 用户裁：合并成这一条，`items` 一次处理多条；
         * 2026-12-20 用户裁：`batch` 不再自动建批 —— 新建需求必须指明已有的批（先 batch create）。
         */
        requirement_upsert: tool({
            description: [
                // 「C 档提醒」文案由宿主算好注入（`RequirementHost.toolReminder`）：
                // 工具层不 import 提醒函数（审计 ②「toolReminder 走 RequirementHost 注入」）。
                ...(host.toolReminder === undefined || host.toolReminder === '' ? [] : [host.toolReminder]),
                '**何时用**：用户给了新需求、需求变了、或要把一条需求标完成（`status: "done"`）时用。',
                '**效果**：新建/改需求行（**一次多条**：`items` 里每条给 `id`（改已有）或 `requirement`（新建）；新建的自动分配 id `u<n>` 并挂进 `batch`）；回包只给确认 + 变化，全量在下一轮 `vars.batches`。',
                '**`batch` 参数**：新建需求**必须**给批号（批先由 `batch create` 显式建好）；改已有需求（给了 id）时给了 = 把它挪进这一批。',
                '做完一条把它的 `status` 标 `"done"`（人看它就是打勾）—— **不要试图标 `closed`**（验收走 `batch action=accept`（自动挡）或人点验收）。',
                '',
                ACCOUNT_FLOW,
                '',
                '**需求只有两样东西**：`requirement`（需求全文，唯一的名字）+ `status`（`open` / `done` / `closed`）。',
                '**做法 / 步骤 / todo 不写在需求上** —— 那是批次上的内部记录（`batch` 工具）。',
                '**写错格子就是把需求当记事本**：`requirement` 里出现第二个句号或编号列表 = 该拆成几条。',
                '**不要为还没想清楚的事硬凑条目**；**不要**在需求里排先后（批次 `requirements` 的顺序就是做的顺序）。',
            ].join('\n'),
            inputSchema: z.object({
                batch: z
                    .string()
                    .optional()
                    .describe('批号：新建需求**必填**（先 batch create 建批）；改已有需求时给了 = 把它挪进这一批'),
                items: z
                    .array(
                        z.object({
                            id: z.string().optional().describe('已有需求 id（改它，如 `u12`）；不给 = 新建一条'),
                            requirement: z
                                .string()
                                .optional()
                                .describe('需求全文（可多行；新建必填）。这条工作唯一的名字，也是卡片上显示的内容'),
                            status: z
                                .enum(['open', 'done'])
                                .optional()
                                .describe('open = 还没做完；done = **你标注完成**（人看就是打勾）。不能用它标 closed'),
                        }),
                    )
                    .min(1),
            }),
            execute: async ({ batch, items }) => {
                // 先校验整批再动库
                for (const item of items) {
                    if (item.id === undefined && (item.requirement ?? '').trim() === '') {
                        throw new Error('新建需求必填 requirement（需求全文）');
                    }
                    if (item.requirement !== undefined && item.requirement.trim() === '') {
                        throw new Error('requirement（需求全文）不能为空');
                    }
                }
                const newItems = items.filter((item) => item.id === undefined);
                // 不再自动建批（2026-12-20 用户裁：建批与需求分开）：新建需求必须指明批
                if (newItems.length > 0 && batch === undefined) {
                    throw new Error(
                        '新建需求要给 batch：先 batch({ action: "create", title }) 显式建一批，再 requirement_upsert({ batch, items })',
                    );
                }
                const targetBatchId = batch;
                if (targetBatchId !== undefined) {
                    const target = await host.store.batchOf(host.taskId, targetBatchId);
                    if (target === undefined) throw new Error(`批次不存在：${targetBatchId}`);
                    if (target.status === 'closed') throw new Error(`批 ${targetBatchId} 已经收了，不能再往里加需求`);
                }

                const touched: RequirementRecord[] = [];
                /** 新需求 id（要挂进目标批） */
                const newIds: string[] = [];
                /** 挪批的 id（从旧批移到目标批） */
                const movedIds: string[] = [];
                for (const item of items) {
                    if (item.id === undefined) {
                        const saved = await host.store.saveRequirement({
                            taskId: host.taskId,
                            requirement: item.requirement ?? '',
                            ...(host.sourceOf?.() === undefined ? {} : { source: host.sourceOf() }),
                            status: item.status ?? 'open',
                        });
                        newIds.push(saved.id);
                        touched.push(saved);
                        continue;
                    }
                    const current = await requireRequirement(host, item.id);
                    const nextStatus = item.status ?? current.status;
                    if (nextStatus === 'closed') throw new Error('需求不能由你标 closed —— 验收走 batch action=accept（自动挡）或人点验收');
                    const saved = await host.store.saveRequirement({
                        taskId: host.taskId,
                        id: item.id,
                        requirement: item.requirement ?? current.requirement,
                        status: nextStatus as RequirementStatus,
                    });
                    if (batch !== undefined && (await batchIdOfRequirement(host, item.id)) !== batch) movedIds.push(item.id);
                    touched.push(saved);
                }
                // 批成员变更（新需求追加到目标批末尾；挪批的从旧批移走再加进目标批）
                if (targetBatchId !== undefined && (newIds.length > 0 || movedIds.length > 0)) {
                    for (const movedId of movedIds) {
                        for (const b of await host.store.listBatches(host.taskId)) {
                            if (b.id === targetBatchId) continue;
                            if (!b.requirements.includes(movedId)) continue;
                            await host.store.saveBatch({
                                taskId: host.taskId,
                                id: b.id,
                                requirements: b.requirements.filter((id) => id !== movedId),
                            });
                        }
                    }
                    const target = await host.store.batchOf(host.taskId, targetBatchId);
                    if (target === undefined) throw new Error(`批次不存在：${targetBatchId}`);
                    const add = [...newIds, ...movedIds].filter((id) => !target.requirements.includes(id));
                    await host.store.saveBatch({
                        taskId: host.taskId,
                        id: targetBatchId,
                        requirements: [...target.requirements, ...add],
                    });
                }

                return {
                    ok: true,
                    items: await Promise.all(touched.map((requirement) => itemOf(host, requirement))),
                    ...(targetBatchId === undefined ? {} : { batchId: targetBatchId }),
                };
            },
        }),

        requirement_get: tool({
            description:
                '**何时用**：要核对 / 复述某几条需求（一次可以多条），或看一批里所有需求的全文时用。' +
                '给 `ids`（多条 id）或 `batch`（整批）二选一；**效果**：回需求（id / 编号 / 状态 / 所在批）+ `batch`（批级做法 / todos），只读不改。',
            inputSchema: z.object({
                ids: z.array(z.string()).optional().describe('要看的需求 id（一次可多条）'),
                batch: z.string().optional().describe('看这一批的全部需求（批号）'),
            }),
            execute: async ({ ids, batch }) => {
                if (ids !== undefined && ids.length > 0) {
                    const items = await Promise.all(
                        ids.map(async (id) => itemOf(host, await requireRequirement(host, id))),
                    );
                    return {
                        items,
                        ...(batch === undefined ? {} : { batch: await summarizeBatch(host, batch) }),
                    };
                }
                if (batch === undefined) throw new Error('requirement_get 要给 ids 或 batch');
                const b = await host.store.batchOf(host.taskId, batch);
                if (b === undefined) throw new Error(`批次不存在：${batch}`);
                const fetched = await Promise.all(
                    b.requirements.map(async (id) => host.store.requirementOf(host.taskId, id)),
                );
                const items = await Promise.all(
                    fetched
                        .filter((requirement): requirement is RequirementRecord => requirement !== undefined)
                        .map((requirement) => itemOf(host, requirement)),
                );
                return { items, batch: await summarizeBatch(host, batch) };
            },
        }),

        requirement_list: tool({
            description:
                '**何时用**：要看整本账（所有需求）或按状态 / 批筛选时用。' +
                '**每轮 system 的 `vars.batches` 已有未完成批次**，只在要拿准 id / 查已收的时才用；**效果**：回 `items` + 三态 counts，只读不改。',
            inputSchema: z.object({
                batch: z.string().optional().describe('只看这一批（批号）'),
                status: z.enum(['open', 'done', 'closed']).optional().describe('按状态筛'),
            }),
            execute: async ({ batch, status }) => {
                let requirements = await host.store.listRequirements(host.taskId);
                if (batch !== undefined) {
                    const b = await host.store.batchOf(host.taskId, batch);
                    if (b === undefined) throw new Error(`批次不存在：${batch}`);
                    const inBatch = new Set(b.requirements);
                    requirements = requirements.filter((requirement) => inBatch.has(requirement.id));
                }
                if (status !== undefined)
                    requirements = requirements.filter((requirement) => requirement.status === status);
                const counts = { open: 0, done: 0, closed: 0 };
                for (const requirement of await host.store.listRequirements(host.taskId)) counts[requirement.status] += 1;
                return { items: await Promise.all(requirements.map((requirement) => itemOf(host, requirement))), counts };
            },
        }),

        requirement_drop: tool({
            description:
                '**何时用**：这条需求不做了 / 记错了 / 与别条重复时用（真删，可一次多条）。' +
                '**别拿它干什么**：不是「这条做完了」（做完标 done）；它从账本里真删掉、并从所在批移走，必须给 reason。**效果**：删需求行 + 移出批 + 记 journal。',
            inputSchema: z.object({
                ids: z.array(z.string()).min(1).describe('要删的需求 id（可多条）'),
                reason: z.string().min(1).describe('为什么取消（一句话，给未来的自己看）'),
            }),
            execute: async ({ ids, reason }) => {
                const dropped: string[] = [];
                for (const id of ids) {
                    const current = await requireRequirement(host, id);
                    // 先从所在批移走（引用单向：批次持有 requirements）
                    for (const b of await host.store.listBatches(host.taskId)) {
                        if (!b.requirements.includes(id)) continue;
                        await host.store.saveBatch({
                            taskId: host.taskId,
                            id: b.id,
                            requirements: b.requirements.filter((item) => item !== id),
                        });
                    }
                    await host.store.removeRequirement(host.taskId, id);
                    await host.store.appendJournal(host.taskId, {
                        kind: 'decision',
                        text: `取消需求 #${String(current.number)}（${requirementLabel(current.requirement, 30)}）：${reason}`,
                    });
                    dropped.push(id);
                }
                return { ok: true, dropped };
            },
        }),
    };
}

/** `requirement_get` / `batch` 回包里的批摘要（不回整棵树） */
async function summarizeBatch(host: RequirementHost, batchId: string) {
    const b = await host.store.batchOf(host.taskId, batchId);
    if (b === undefined) throw new Error(`批次不存在：${batchId}`);
    const statusOf = async (id: string): Promise<string> =>
        (await host.store.requirementOf(host.taskId, id))?.status ?? 'missing';
    // 批 22 / u69：状态接上 flow（flow 没走完 → 进行中）
    const view = batchFlowView(host.catalog?.(), host.taskFlowId?.() ?? null, b.flow);
    return {
        id: b.id,
        title: b.title,
        status: statusWithFlow(b.status, view),
        requirements: await Promise.all(b.requirements.map(async (id) => ({ id, status: await statusOf(id) }))),
        ...(b.plan === '' ? {} : { plan: b.plan }),
        ...(b.todos.length === 0
            ? {}
            : { todos: b.todos.map((todo) => ({ id: todo.id, text: todo.text, done: todo.done })) }),
        ...(b.git.length === 0 ? {} : { git: b.git }),
        ...(b.notes.filter((note) => note.state !== 'done').length === 0
            ? {}
            : {
                  notes: b.notes
                      .filter((note) => note.state !== 'done')
                      .map((note) => ({ id: note.id, text: note.text, state: note.state })),
              }),
    };
}
