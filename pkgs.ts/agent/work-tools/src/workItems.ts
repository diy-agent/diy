// tools/workItems.ts —— Work「WorkItem」账本的读写工具（2026-12-28 批退役：WorkItem 直接挂 Work）。
//
// 口径：
//   · WorkItem 状态 `open`（未做）/ `done`（**bot 标注完成**，待人验收）/ `closed`（**人验收过**）；
//   · **WorkItem 勾选只有 bot / AI 能做**：人界面没有打勾按钮；人只做「验收」（done → closed）与「打回」（done → open）；
//   · 不再有「批」：没有 batch 参数、没有批级 plan / todos / notes；bot 内部计划写 journal / 消息里；
//   · 多值操作保留：`workitem_upsert` 一次多条、`workitem_get` 一次多条、`workitem_drop` 一次多条；
//   · **workId 必填**（2026-12-28）：没有「当前聚焦 Work」默认值 —— 模型从 `vars.works` 的条目取 `id` 显式传。
//
// 与 journal 的分工（用户 2026-11-24 裁）：WorkItem 变更走事件不进 journal ——
// journal 最近 24 条要进 system 上下文，WorkItem 变更频率高，塞进去会把真决策挤出去。

import { tool, type ToolSet } from 'ai';
import { z } from 'zod';

import type { WorkItemHost } from '@diy-agent/work-contracts';
import type { WorkItemPriority, WorkItemRecord, WorkItemStatus } from '@diy-agent/work/store';

/**
 * WorkItem 短名：全文第一行、截到 `max` 字（超出加省略号）。
 */
function workItemLabel(workitem: string, max: number): string {
    const firstLine = workitem.trim().split('\n')[0] ?? '';
    const text = firstLine.trim();
    return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * 账本的四步用法 —— `workitem_*` 与 `flow_move` 工具的描述共用这一段。
 */
export const ACCOUNT_FLOW = [
    '**账本怎么用（WorkItem 直接挂 Work，没有批）**',
    '**所有 Work 级工具都必填 `workId`**（取自上下文 `vars.works` 条目里的 `id`）—— 没有默认 / 当前 Work，跨 Work 记账直接给不同 workId；',
    '**一个 Work = 一个完整需求单元**：零碎需求不要各开一个 Work，归并到已有 / 相似的合适 Work 里（跨 Work 搬条目用 `workitem_move`）；',
    '1. `workitem_upsert({ workId, items })` —— 落「要做成哪些东西」：一条 = 一件能被验收的产出（不写执行步骤）；**新建必填 `priority`（P0-P3）**，按影响 / 紧急 / 阻塞自行判断；',
    '2. 做活时每做完一条**立刻** `workitem_upsert({ workId, items: [{ id, status: "done" }] })` 标完成（可一次多条）——',
    '   **WorkItem 勾选只有 AI 能做，人界面没有打勾按钮**；人会对 done 的条目「验收」（closed）或「打回」（回 open）；',
    '3. 任务绑了工作流（flow）时：做完当前阶段用 `flow_move({ workId, action: "advance" })` 推进到下一阶段；不做这步用 `skip`；退回到更早阶段用 `reject`（`to` 必填，只能往回）；待评估（换流 / 模板改版后）先 `assess` 选阶段；**flow 没走完时继续推 flow**；',
    '4. WorkItem 状态是 open → done（bot 标）→ closed（人验收）；**不要试图标 `closed`**（验收归人）。',
].join('\n');

async function requireWorkItem(host: WorkItemHost, workId: string, id: string): Promise<WorkItemRecord> {
    const workitem = await host.store.workItemOf(workId, id);
    if (workitem === undefined) throw new Error(`WorkItem不存在：${id}（先 workitem_list 看现在的账本）`);
    return workitem;
}

function itemOf(workitem: WorkItemRecord): {
    id: string;
    number: number;
    workitem: string;
    status: WorkItemStatus;
    priority: WorkItemPriority | null;
    source: string;
} {
    return {
        id: workitem.id,
        number: workitem.number,
        workitem: workitem.workitem,
        status: workitem.status,
        priority: workitem.priority,
        source: workitem.source,
    };
}

/**
 * 四类工具：upsert（多值新建/修改）/ get（多值查）/ list（全账本）/ drop（多值删）。
 * 返回给模型的都只是**确认 + 变化**，不回整棵树 —— 下一步 system 的 `vars.works` 已经有账本。
 */
export function workItemTools(host: WorkItemHost): ToolSet {
    return {
        workitem_upsert: tool({
            description: [
                // 「C 档提醒」文案由宿主算好注入（`WorkItemHost.toolReminder`）：
                ...(host.toolReminder === undefined || host.toolReminder === '' ? [] : [host.toolReminder]),
                '**何时用**：用户给了新 WorkItem、WorkItem 变了、或要把一条 WorkItem 标完成（`status: "done"`）时用。',
                '**workId 必填**（取自 `vars.works` 条目里的 `id`）—— 没有默认 Work。',
                '**效果**：新建 / 改 WorkItem 行（**一次多条**：`items` 里每条给 `id`（改已有）或 `workitem`（新建）；新建的自动分配 id `u<n>` 并挂在这个 Work 上）；回包只给确认 + 变化，全量在下一轮 `vars.works`。',
                '做完一条把它的 `status` 标 `"done"`（人看它就是打勾，等人验收 / 打回）—— **不要试图标 `closed`**（验收归人）。',
                '',
                ACCOUNT_FLOW,
                '',
                '**WorkItem 的字段**：`workitem`（WorkItem 全文，唯一的名字）+ `status`（`open` / `done` / `closed`）+ `priority`（P0 最高 / P1 / P2 / P3）。',
                '**新建必填 `priority`（P0-P3）**：由你按影响面 / 紧急度 / 阻塞关系自行判断；人可随时用 `workItems.setPriority` 改。',
                '**修改已有条目**：不传 `priority` = 不改；`priority: null`（清成未设）被拒 —— 所有入库需求都必须有优先级。',
                '**Work 的粒度**：一个 Work = 一个完整需求单元；零碎需求优先并入已有合适的 Work（别为每条小需求单开 Work）；跨 Work 搬条目用 `workitem_move`。',
                '**做法 / 步骤 / 计划不写进 WorkItem** —— 写 journal / 消息里；不写进 `workitem`。',
                '**写错格子就是把 WorkItem 当记事本**：`workitem` 里出现第二个句号或编号列表 = 该拆成几条。',
                '**不要为还没想清楚的事硬凑条目**；**不要**在 WorkItem 里排先后。',
                ...(host.workerScope === true
                    ? ['', '**worker 受限**：只能把租约覆盖 Work 里的已有条目 `status` 标 `"done"`，不能新建 / 改正文 / 删。']
                    : []),
            ].join('\n'),
            inputSchema: z.object({
                workId: z.string().min(1).describe('Work id（必填；取自上下文 vars.works 条目里的 id，没有默认值）'),
                items: z
                    .array(
                        z.object({
                            id: z.string().optional().describe('已有WorkItem id（改它，如 `u12`）；不给 = 新建一条'),
                            workitem: z
                                .string()
                                .optional()
                                .describe('WorkItem全文（可多行；新建必填）。这条工作唯一的名字，也是卡片上显示的内容'),
                            status: z
                                .enum(['open', 'done'])
                                .optional()
                                .describe('open = 还没做完；done = **你标注完成**（人看就是打勾）。不能用它标 closed'),
                            priority: z
                                .enum(['P0', 'P1', 'P2', 'P3'])
                                .nullable()
                                .optional()
                                .describe(
                                    '优先级（P0 最高 → P3）；新建必填（按影响 / 紧急 / 阻塞自行判断）；改已有不传 = 不改；null（清成未设）被拒',
                                ),
                        }),
                    )
                    .min(1),
            }),
            execute: async ({ workId: workIdInput, items }) => {
                const workId = await host.workIdOf(workIdInput);
                for (const item of items) {
                    if (item.id === undefined && (item.workitem ?? '').trim() === '') {
                        throw new Error('新建WorkItem必填 workitem（WorkItem全文）');
                    }
                    if (item.workitem !== undefined && item.workitem.trim() === '') {
                        throw new Error('workitem（WorkItem全文）不能为空');
                    }
                }
                // 2026-12-30 用户裁：新建 WorkItem 不能直接建成 done —— 先建成 open，做完再标 done
                // （防「一次 upsert 把条目建成 done」→ 自动挡当场满足条件）。
                for (const item of items) {
                    if (item.id === undefined && item.status === 'done') {
                        throw new Error('新建 WorkItem 不能直接建成 done —— 先建成 open（不给 status），做完再标 done', {
                            cause: { code: 'workitem/new-must-be-open' },
                        });
                    }
                }
                if (host.workerScope === true) {
                    // worker 房的受限视图（u78）：只能把已有条目 status → done（不能新建 / 改正文 / 标 closed）
                    for (const item of items) {
                        if (item.id === undefined) {
                            throw new Error('worker 不能新建 WorkItem（只许把已有条目标 done）', {
                                cause: { code: 'worker-lease/scope' },
                            });
                        }
                        if (item.workitem !== undefined) {
                            throw new Error('worker 不能改 WorkItem 正文（只许标 done）', {
                                cause: { code: 'worker-lease/scope' },
                            });
                        }
                        if (item.priority !== undefined) {
                            throw new Error('worker 不能改 WorkItem 优先级（只许标 done）', {
                                cause: { code: 'worker-lease/scope' },
                            });
                        }
                        if (item.status !== 'done') {
                            throw new Error('worker 只能把已有 WorkItem 标 done（不能 reopen / closed）', {
                                cause: { code: 'worker-lease/scope' },
                            });
                        }
                    }
                }
                // 2026-12-31 用户裁（Work #311）：所有入库需求都要有优先级 —— 新建必填、不能清空。
                for (const item of items) {
                    if (item.id === undefined) {
                        if (item.priority === undefined || item.priority === null) {
                            throw new Error(
                                '新建 WorkItem 必须设置 priority（P0 / P1 / P2 / P3）：按影响面 / 紧急度 / 阻塞关系自行判断',
                                { cause: { code: 'workitem/priority-required' } },
                            );
                        }
                    } else if (item.priority === null) {
                        throw new Error(
                            'WorkItem 优先级必填（P0 / P1 / P2 / P3），不能清成未设 —— 只改别的格子别传 priority',
                            { cause: { code: 'workitem/priority-required' } },
                        );
                    }
                }
                const touched: WorkItemRecord[] = [];
                for (const item of items) {
                    if (item.id === undefined) {
                        const saved = await host.store.saveWorkItem({
                            workId,
                            workitem: item.workitem ?? '',
                            ...(host.sourceOf?.() === undefined ? {} : { source: host.sourceOf() }),
                            status: item.status ?? 'open',
                            ...(item.priority === undefined ? {} : { priority: item.priority }),
                        });
                        touched.push(saved);
                        continue;
                    }
                    const current = await requireWorkItem(host, workId, item.id);
                    const nextStatus = item.status ?? current.status;
                    if (nextStatus === 'closed') {
                        throw new Error('WorkItem不能由你标 closed —— 验收归人（人对 done 的条目点验收 / 打回）');
                    }
                    if (host.workerScope === true && current.status === 'closed') {
                        throw new Error('workitem 已验收（closed），worker 不能再改它');
                    }
                    const saved = await host.store.saveWorkItem({
                        workId,
                        id: item.id,
                        workitem: item.workitem ?? current.workitem,
                        status: nextStatus as WorkItemStatus,
                        ...(item.priority === undefined ? {} : { priority: item.priority }),
                    });
                    touched.push(saved);
                }
                return {
                    ok: true,
                    items: touched.map((workitem) => itemOf(workitem)),
                };
            },
        }),

        workitem_get: tool({
            description:
                '**何时用**：要核对 / 复述某几条 WorkItem（一次可以多条）时用。给 `workId` + `ids`（多条 id）；**效果**：回 WorkItem（id / 编号 / 状态 / 全文），只读不改。',
            inputSchema: z.object({
                workId: z.string().min(1).describe('Work id（必填；取自上下文 vars.works 条目里的 id）'),
                ids: z.array(z.string()).min(1).describe('要看的WorkItem id（一次可多条）'),
            }),
            execute: async ({ workId: workIdInput, ids }) => {
                const workId = await host.workIdOf(workIdInput);
                const items = await Promise.all(
                    ids.map(async (id) => itemOf(await requireWorkItem(host, workId, id))),
                );
                return { items };
            },
        }),

        workitem_list: tool({
            description:
                '**何时用**：要看某个 Work 的整本账（所有 WorkItem）或按状态筛选时用。**每轮 system 的 `vars.works`（进行中 Work 的账本）已有 items**，只在要拿准 id / 查已关闭的时才用；**效果**：回 `items` + 三态 counts，只读不改。',
            inputSchema: z.object({
                workId: z.string().min(1).describe('Work id（必填；取自上下文 vars.works 条目里的 id）'),
                status: z.enum(['open', 'done', 'closed']).optional().describe('按状态筛'),
            }),
            execute: async ({ workId: workIdInput, status }) => {
                const workId = await host.workIdOf(workIdInput);
                const all = await host.store.listWorkItems(workId);
                const filtered = status === undefined ? all : all.filter((workitem) => workitem.status === status);
                const counts = { open: 0, done: 0, closed: 0 };
                for (const workitem of all) counts[workitem.status] += 1;
                return { items: filtered.map((workitem) => itemOf(workitem)), counts };
            },
        }),

        workitem_move: tool({
            description:
                '**何时用**：把一条 WorkItem 归并到同项目下另一个 Work（一个 Work = 一个完整需求单元；零碎需求应收拾到合适的 Work 里）。' +
                '**效果**：把 `id` 从 `workId` 移到 `toWorkId`（目标 Work 重新分配号；正文 / 状态 / 优先级 / 交付与名下产物一起带走；目标已归档 / 跨项目被拒），两边各记一条 journal。',
            inputSchema: z.object({
                workId: z.string().min(1).describe('来源 Work id（必填；取自上下文 vars.works 条目的 id）'),
                id: z.string().min(1).describe('要移动的 WorkItem id（如 `u3`）'),
                toWorkId: z.string().min(1).describe('目标 Work id（同项目下另一个未归档的 Work）'),
            }),
            execute: async ({ workId: workIdInput, id, toWorkId: toWorkIdInput }) => {
                if (host.workerScope === true) {
                    throw new Error('worker 不能移动 WorkItem（只能把已有 WorkItem 标 done）', {
                        cause: { code: 'worker-lease/scope' },
                    });
                }
                const workId = await host.workIdOf(workIdInput);
                const toWorkId = await host.workIdOf(toWorkIdInput);
                if (workId === toWorkId) {
                    throw new Error('WorkItem 已经在目标 Work 上（workId 与 toWorkId 相同）');
                }
                const current = await requireWorkItem(host, workId, id);
                const moved = await host.store.moveWorkItem(workId, id, toWorkId);
                const writer = host.botId === undefined ? {} : { writer: host.botId };
                await host.store.appendJournal(workId, {
                    kind: 'decision',
                    text: `WorkItem #${String(current.number)}（${workItemLabel(current.workitem, 30)}）移到 Work ${toWorkId} #${String(moved.number)}`,
                    ...writer,
                });
                await host.store.appendJournal(toWorkId, {
                    kind: 'decision',
                    text: `从 Work ${workId} 移入 WorkItem #${String(moved.number)}（${workItemLabel(moved.workitem, 30)}）`,
                    ...writer,
                });
                return { ok: true, fromWorkId: workId, toWorkId, item: itemOf(moved) };
            },
        }),

        workitem_drop: tool({
            description:
                '**何时用**：这条 WorkItem 不做了 / 记错了 / 与别条重复时用（真删，可一次多条）。' +
                '**别拿它干什么**：不是「这条做完了」（做完标 done）；它从账本里真删掉，必须给 reason。**效果**：删 WorkItem 行 + 记 journal。',
            inputSchema: z.object({
                workId: z.string().min(1).describe('Work id（必填；取自上下文 vars.works 条目里的 id）'),
                ids: z.array(z.string()).min(1).describe('要删的WorkItem id（可多条）'),
                reason: z.string().min(1).describe('为什么取消（一句话，给未来的自己看）'),
            }),
            execute: async ({ workId: workIdInput, ids, reason }) => {
                const workId = await host.workIdOf(workIdInput);
                if (host.workerScope === true) {
                    throw new Error('worker 不能删 WorkItem（只能把已有条目标 done）', {
                        cause: { code: 'worker-lease/scope' },
                    });
                }
                const dropped: string[] = [];
                for (const id of ids) {
                    const current = await requireWorkItem(host, workId, id);
                    await host.store.removeWorkItem(workId, id);
                    await host.store.appendJournal(workId, {
                        kind: 'decision',
                        text: `取消WorkItem #${String(current.number)}（${workItemLabel(current.workitem, 30)}）：${reason}`,
                        ...(host.botId === undefined ? {} : { writer: host.botId }),
                    });
                    dropped.push(id);
                }
                return { ok: true, dropped };
            },
        }),
    };
}
