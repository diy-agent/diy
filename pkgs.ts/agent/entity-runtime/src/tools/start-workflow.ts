// tools/start-workflow.ts —— `start_workflow`：**bot 把一场讨论定成「需求边界」，交给工作流跑**。
//
// ── 2026-12-04 的模型（用户定）───────────────────────────────────
// 启动一个 run = 明确界定**需求边界**：目的（objective）+ 需求清单（每条带验收条件）。
// 审（bot 的 review）与验（人对着需求清单）看的都是需求。
//
// ── 2026-12-06：去掉 `items`（工作项分解）────────────────────────
// 从 2026-12-04 起模型就简化成**一个 run 一个执行单元**：多工作项矩阵的表（workflow_runs / step_runs）
// 已在迁移 051 删掉，`flow_step_runs` 也没有 `unit_id` 列。但工具一直收着 `items`（带 `covers`），
// 宿主收到就丢（apps/diy2/server/app.ts 的 startWorkflow 注释写的就是「在新模型里没有位置，忽略」）。
//
// 代价是真实的：description 用三百字教模型怎么填 covers，execute 还有两段校验（covers 引用不存在的
// 需求 / 每条需求都必须被覆盖）—— 模型为了过校验要多想一遍分解，而人从结果里看不到任何痕迹。
// **校验通过之后被丢掉，比不给这个参数更坏**：它让模型以为「分解是这步的一部分」。
//
// 将来若要恢复多工作项，应连表（`flow_step_runs.unit_id`）+ 真源冲突一起设计，而不是留一个只活在
// 校验里的参数。讨论见 docs/plans/2026-12-06-workitem-vs-goal.md。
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

export interface StartWorkflowInput {
    readonly title: string;
    readonly templateId: string;
    readonly objective: string;
    readonly requirements: readonly { readonly id: string; readonly title: string; readonly accept: string }[];
}

export interface StartWorkflowHost {
    readonly start: (input: StartWorkflowInput) => Promise<{ readonly runId: string; readonly roomId: string }>;
    /** 可用模板（报错时列出来，让模型自己纠正，而不是瞎猜一个 id） */
    readonly templates: () => readonly { readonly id: string; readonly name: string }[];
}

export function startWorkflowTool(host: StartWorkflowHost) {
    return tool({
        description:
            '把一场讨论定成**需求边界**并启动工作流：目的 + 需求清单（每条带验收条件）。\n' +
            '\n' +
            '**什么时候用**：人跟你把一件事讨论清楚、你给人看过「要满足什么、怎么算满足」，' +
            '人明确说「就按这个开始，用 <模板> 跑」之后，用一次。讨论阶段不要调它 —— 它一调就真开工。\n' +
            '\n' +
            '**四个参数**：\n' +
            '  · title：短标题，≤20 字，工作流列表里靠它认人（例：「工作流页显示进度」）。\n' +
            '  · templateId：**人拍板的模板 id**（例：dev-review）。人没指定就先问，不要自己猜。\n' +
            '  · objective：这批的目的，一句话（要达成什么）。\n' +
            '  · requirements：需求清单（1~6 条），每条 { title（满足什么）, accept（怎么算满足） }。\n' +
            '    **验收条件要能独立验收** —— 一条需求做不完就拆成两条（人要能一条一条地勾）。\n' +
            '\n' +
            '**不要再给「工作项 / 怎么拆」**：这条 run 只有一个执行单元，阶段（dev → review …）由模板决定。\n' +
            '怎么拆是执行时 bot 自己的事，写进参数也没人读。\n' +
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
                .describe('需求清单（要和人对齐到「一条一条能验收」的粒度）'),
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
            const started = await host.start({ title, templateId: input.templateId, objective, requirements });
            return {
                ok: true,
                runId: started.runId,
                link: `/workflow/${started.runId}`,
                needs: requirements.length,
                note: '工作流已开跑。把这行链接给人：/workflow/' + started.runId,
            };
        },
    });
}
