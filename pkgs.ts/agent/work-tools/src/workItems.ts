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

// 账本用法（“怎么做”的完整口径）已归 `.diy/knowledge/rule/workitems.md`；工具描述只留模型必须当场看到的那几句
// （Work #327 工具治理：工具描述压到 ≤100 字上下，大段规则不再随每轮 schema 常驻）。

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
                '**何时用**：新建/改 WorkItem 或标完成。**workId 必填**（vars.works 条目的 id）。items 一次多条（id=改、workitem=新建，**新建必填 priority** P0-P3；不传=不改）。标 done 归你，**不要标 closed**；计划/步骤写 journal，不进 workitem；跨 Work 用 `api.workItems.move`。',
                ...(host.workerScope === true ? ['worker 只能把已有条目标 done。'] : []),
            ].join('\n'),
            inputSchema: z.object({
                workId: z.string().min(1).describe('Work id（必填；vars.works 条目的 id）'),
                items: z
                    .array(
                        z.object({
                            id: z.string().optional().describe('已有 WorkItem id（改它，如 u12）；不给=新建'),
                            workitem: z.string().optional().describe('WorkItem 全文（新建必填）'),
                            status: z.enum(['open', 'done']).optional().describe('open/done（done=你标注完成；不能标 closed）'),
                            priority: z
                                .enum(['P0', 'P1', 'P2', 'P3'])
                                .nullable()
                                .optional()
                                .describe('P0-P3（新建必填；不传=不改；null 被拒）'),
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
            description: '**何时用**：核对/复述某几条 WorkItem（可多条，只读）。',
            inputSchema: z.object({
                workId: z.string().min(1).describe('Work id（必填；vars.works 条目的 id）'),
                ids: z.array(z.string()).min(1).describe('要看的 WorkItem id（可多条）'),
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
            description: '**何时用**：要看整个 Work 的账本或按状态筛（vars.works 已有 items；要拿准 id/查 closed 才用）。',
            inputSchema: z.object({
                workId: z.string().min(1).describe('Work id（必填；vars.works 条目的 id）'),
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

        workitem_drop: tool({
            description: '**何时用**：条目不做/记错/重复时真删（可多条，必须给 reason；做完用标 done，不是它）。',
            inputSchema: z.object({
                workId: z.string().min(1).describe('Work id（必填；vars.works 条目的 id）'),
                ids: z.array(z.string()).min(1).describe('要删的 WorkItem id（可多条）'),
                reason: z.string().min(1).describe('为什么取消（一句话）'),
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
