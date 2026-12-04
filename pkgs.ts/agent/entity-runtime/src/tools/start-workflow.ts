// tools/start-workflow.ts —— `start_workflow`：**bot 把一场讨论定成「需求批次」，交给工作流跑**。
//
// ── 2026-12-04 的模型（用户定）───────────────────────────────────
// 启动一个 run = 明确界定**需求边界**：目的（objective）+ 需求清单（每条带验收条件）。
// 流转的**工作项**只是「怎么做的分解」，它通过 `covers` 声明服务哪几条需求。
// 审（bot 的 review）与验（人对着需求清单）看的都是需求，不是工作项。
//
// 所以这个工具的职责不是「列一堆任务」，而是两步：
//   ① 把人的话**定义成需求边界**（澄清 + 验收口径）—— 这段讨论已经在对话里发生过了；
//   ② 给出实现分解（工作项），并说清每个工作项服务哪几条需求。
//
// ── 为什么 templateId 必填 ─────────────────────────────────────
// 模板决定跑哪些节点、谁来做。选模板是人的事（人说「用 dev-review 跑」），bot 猜错
// 就是整批白跑 —— 人没指定就先问，不猜缺省。
//
// ── 为什么需求 id 自动生成 ─────────────────────────────────────
// 让模型编 id 只会多一处出错源。它只写「满足什么 / 怎么算满足」，id 由工具给（r1..rN），
// covers 引用这些 id。人看到的永远是标题 + 验收口径。

import { tool } from 'ai';
import { z } from 'zod';

/** 一条需求草稿（id 由工具生成 r1..rN） */
export interface RequirementDraft {
    readonly title: string;
    readonly accept: string;
}

/** 一个工作项草稿：怎么做，服务哪几条需求 */
export interface WorkItemDraftInput {
    readonly title: string;
    readonly instruction: string;
    /** 服务哪几条需求（工具生成的需求 id，如 r1） */
    readonly covers: readonly string[];
}

export interface StartWorkflowInput {
    readonly title: string;
    readonly templateId: string;
    readonly objective: string;
    readonly requirements: readonly { readonly id: string; readonly title: string; readonly accept: string }[];
    readonly items: readonly WorkItemDraftInput[];
}

export interface StartWorkflowHost {
    readonly start: (input: StartWorkflowInput) => Promise<{ readonly runId: string; readonly roomId: string }>;
    /** 可用模板（报错时列出来，让模型自己纠正，而不是瞎猜一个 id） */
    readonly templates: () => readonly { readonly id: string; readonly name: string }[];
}

export function startWorkflowTool(host: StartWorkflowHost) {
    return tool({
        description:
            '把一场讨论定成**需求批次**并启动工作流：先给需求边界（目的 + 需求清单，每条带验收条件），' +
            '再给实现分解（工作项，每个声明它服务哪几条需求）。\n' +
            '\n' +
            '**什么时候用**：人跟你把一件事讨论清楚、你给人看过「要满足什么 + 怎么拆」，' +
            '人明确说「就按这个开始，用 <模板> 跑」之后，用一次。讨论阶段不要调它 —— 它一调就真开工。\n' +
            '\n' +
            '**四个参数**：\n' +
            '  · title：短标题，≤20 字，工作流列表里靠它认人（例：「工作流页显示进度」）。\n' +
            '  · templateId：**人拍板的模板 id**（例：dev-review）。人没指定就先问，不要自己猜。\n' +
            '  · objective：这批的目的，一句话（要达成什么）。\n' +
            '  · requirements：需求清单（1~6 条），每条 { title（满足什么）, accept（怎么算满足） }。\n' +
            '    **验收条件必须能由一个工作项独立满足** —— 一条需求做不完就拆成两条，' +
            '不要让两个工作项分担一条需求（人要能一条一条地验收）。\n' +
            '  · items：工作项（2~6 个），每条 { title, instruction, covers: [需求 id] }。\n' +
            '    需求 id 由工具按顺序给（r1、r2…），covers 就填这些。默认一条需求一个工作项；' +
            '几条小需求挤在同一个改动里时，一个工作项可以 covers 多条。\n' +
            '\n' +
            '**每条需求都必须至少被一个工作项覆盖**（不想做的那条标 dropped 或去掉）。\n' +
            '\n' +
            '调用成功后你会拿到 runId 与链接 —— 在正文里把 `/workflow/<runId>` 给人。',
        inputSchema: z.object({
            title: z.string().min(1).max(20).describe('短标题（≤20 字），工作流列表里靠它认人'),
            templateId: z.string().min(1).describe('人拍板的模板 id（例：dev-review）；人没指定就先问'),
            objective: z.string().min(1).describe('这批的目的，一句话（要达成什么）'),
            requirements: z
                .array(
                    z.object({
                        title: z.string().min(1).describe('满足什么（一句话）'),
                        accept: z.string().min(1).describe('怎么算满足（验收条件）；要能由一个工作项独立满足'),
                    }),
                )
                .min(1)
                .max(6)
                .describe('需求清单（默认一条需求一个工作项）'),
            items: z
                .array(
                    z.object({
                        title: z.string().min(1).describe('工作项标题（怎么做的那一步）'),
                        instruction: z.string().min(1).describe('这一步具体做什么、怎么算做完'),
                        covers: z.array(z.string().min(1)).min(1).describe('服务哪几条需求（r1、r2…）'),
                    }),
                )
                .min(1)
                .max(8)
                .describe('实现分解：每个工作项走完模板的所有节点'),
        }),
        execute: async (input) => {
            // 模板先校验：错 id 直接报错并列出可用的
            const available = host.templates().map((template) => template.id);
            if (!available.includes(input.templateId)) {
                throw new Error(
                    `没有这个工作流模板：${input.templateId}（可用的：${available.join(' / ')}）—— 模板要人指定`,
                );
            }
            const title = input.title.trim();
            const objective = input.objective.trim();
            if (title === '') throw new Error('title（短标题）不能为空');
            if (objective === '') throw new Error('objective（目的）不能为空');

            // 需求 id 由工具给，模型不编
            const requirements = input.requirements.map((need, index) => ({
                id: `r${String(index + 1)}`,
                title: need.title.trim(),
                accept: need.accept.trim(),
            }));
            if (requirements.some((need) => need.title === '' || need.accept === '')) {
                throw new Error('每条需求的 title 与 accept 都不能为空');
            }
            const needIds = new Set(requirements.map((need) => need.id));

            const items = input.items.map((item) => {
                const covers = [...new Set(item.covers.map((id) => id.trim()))];
                const bad = covers.filter((id) => !needIds.has(id));
                if (bad.length > 0) {
                    throw new Error(
                        `工作项「${item.title}」covers 了不存在的需求：${bad.join(' / ')}（需求只有 ${[...needIds].join(' / ')}）`,
                    );
                }
                if (covers.length === 0) throw new Error(`工作项「${item.title}」没有 covers（它服务哪条需求？）`);
                return { title: item.title.trim(), instruction: item.instruction.trim(), covers };
            });
            if (items.some((item) => item.title === '' || item.instruction === '')) {
                throw new Error('每个工作项的 title 与 instruction 都不能为空');
            }

            // 每条需求都要有人做（不想做的就在 requirements 里去掉，并说明为什么）
            const covered = new Set(items.flatMap((item) => [...item.covers]));
            const orphan = requirements.filter((need) => !covered.has(need.id));
            if (orphan.length > 0) {
                throw new Error(
                    `这些需求没有任何工作项覆盖：${orphan.map((need) => `${need.id} ${need.title}`).join('；')} —— ` +
                        '补上工作项，或把它们从需求清单里去掉（不做的需求不该写进边界）',
                );
            }

            const started = await host.start({ title, templateId: input.templateId, objective, requirements, items });
            return {
                ok: true,
                runId: started.runId,
                link: `/workflow/${started.runId}`,
                units: items.length,
                note: '工作流已开跑。把这行链接给人：/workflow/' + started.runId,
            };
        },
    });
}
