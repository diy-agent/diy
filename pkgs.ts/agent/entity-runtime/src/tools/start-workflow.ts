// tools/start-workflow.ts —— `start_workflow`：**bot 把讨论清楚的一件事拆成工作单元、交给工作流跑**。
//
// ── 为什么要有这个工具（用户 2026-12-04）───────────────────────────
// 工作流之前只有斜杠命令一个入口（`/workflow/dev-review …`）—— 人得自己拆单元。
// 但通常的用法是：人先和 bot 把需求聊清楚 → bot 分析该怎么做 → **bot 启动工作流**。
// 这个工具就是那条「讨论 → 拆分 → 启动」的出口：参数就是工作单元列表，一次调用一步到位。
//
// ── 为什么不复用被删掉的 `submit_units` ──────────────────────────
// 那个是「plan 节点在运行中途拆任务」的出口，随拆合一起去掉了（2026-12-04）。
// 这里是**运行开始之前**的拆分：没有 plan 节点、没有中转的 run，直接起一次干净的运行。
//
// ── 只给任务房 ────────────────────────────────────────────────
// 工作流房不能起工作流（嵌套 run 需要父等子的调度语义，现在没有），项目房没有任务归属。
// 所以注册条件是「任务房 + 宿主给了这个能力」，别处根本看不到它。

import { tool } from 'ai';
import { z } from 'zod';

/** 一个工作单元的草稿（id 由宿主生成 w1..wN，模型不用操心） */
export interface WorkflowUnitDraft {
    readonly title: string;
    readonly instruction: string;
}

export interface StartWorkflowHost {
    /** 起一次运行；返回 runId 与它的房间（正文里要给人链接） */
    readonly start: (input: {
        /** 短标题（工作流列表展示用；一两句太长，20 字以内） */
        readonly title: string;
        /** 一句话总目标（会作为这次运行的「目标」写进每一步提示词，评审也对照它） */
        readonly summary: string;
        readonly units: readonly WorkflowUnitDraft[];
        /** 人拍板的模板 id（必填 —— 选模板是人的事，bot 不猜） */
        readonly templateId: string;
    }) => Promise<{ readonly runId: string; readonly roomId: string }>;
    /** 可用模板（报错时列出来，让模型自己纠正，而不是瞎猜一个 id） */
    readonly templates: () => readonly { readonly id: string; readonly name: string }[];
}

export function startWorkflowTool(host: StartWorkflowHost) {
    return tool({
        description:
            '把一件事拆成若干个**可独立验收**的工作单元，启动一个工作流去自动执行（每个单元依次跑模板的节点）。\n' +
            '\n' +
            '**什么时候用**：人跟你把一件事讨论清楚、你把拆解方案给人看过、人明确说「就按这个开始」之后，用一次。' +
            '讨论阶段不要调它 —— 它一调，工作流立刻开跑（真模型、真改代码）。\n' +
            '\n' +
            '**三个必填参数**：\n' +
            '  · title：短标题，≤20 字，工作流列表里就靠它认人（例：「工作流页显示进度」）。\n' +
            '  · summary：这次运行的总目标，一两句（要做什么、怎么算做完）。每一步的 bot 看到的就是它，评审也对照它。\n' +
            '  · templateId：**人拍板的模板 id**（在同一句里点明，例：「用 dev-review 跑」）。' +
            '人没指定就先问人，不要自己猜 —— 工作流的模板决定跑几个节点、谁来做，选错了整批都白跑。\n' +
            '  · units：工作单元（2~4 个为宜，最多 8 个），每个是 { title, instruction }。\n' +
            '\n' +
            '**units 不是需求的镜像**：需求是「人希望做到什么」（可能一次给多条、也可能分几次给），' +
            '工作单元是「这一次批给执行者的实现批次」。两者不是一一对应：\n' +
            '  · 一个大需求 → 拆成几个可独立验收的单元（分批做）；\n' +
            '  · 几个小需求 → 也可以合进一个单元（同处一块、一起评审更省）；\n' +
            '  · 还没谈定的需求 → 不进入任何单元，留在对话里下次再说。\n' +
            '每个单元的 instruction 写清「它推进什么、怎么算做完」，评审才有依据。\n' +
            '\n' +
            '调用成功后你会拿到 runId 与链接 —— 在正文里把 `/workflow/<runId>` 给人。',
        inputSchema: z.object({
            title: z
                .string()
                .min(1)
                .max(20)
                .describe('短标题（≤20 字），工作流列表里靠它认人，例：工作流页显示进度'),
            summary: z
                .string()
                .min(1)
                .describe('这次运行的总目标（一两句：要做什么、怎么算做完）。会写进每一步的提示词'),
            units: z
                .array(
                    z.object({
                        title: z.string().min(1).describe('一句话标题（人一眼看懂这件事是什么）'),
                        instruction: z
                            .string()
                            .min(1)
                            .describe('这个单元要做什么（会进入该单元的每一步提示词）；说清范围与完成标志'),
                    }),
                )
                .min(1)
                .max(8)
                .describe('拆出的工作单元（2~4 个为宜；每个都能独立验收）'),
            templateId: z
                .string()
                .min(1)
                .describe('人拍板的模板 id（例：dev-review）。人没指定就先问人，不要自己猜'),
        }),
        execute: async (input) => {
            const units = input.units.map((unit) => ({
                title: unit.title.trim(),
                instruction: unit.instruction.trim(),
            }));
            if (units.some((unit) => unit.title === '' || unit.instruction === '')) {
                throw new Error('每个单元的 title 与 instruction 都不能为空');
            }
            // 模板先校验：错 id 直接报错并列出可用的，不把它交给 500 行外的 start 去炸
            const available = host.templates().map((template) => template.id);
            if (!available.includes(input.templateId)) {
                throw new Error(
                    `没有这个工作流模板：${input.templateId}（可用的：${available.join(' / ')}）—— 模板要人指定`,
                );
            }
            const summary = input.summary.trim();
            if (summary === '') throw new Error('summary（总目标）不能为空 —— 写清这件事要做成什么');
            const title = input.title.trim();
            if (title === '') throw new Error('title（短标题）不能为空');
            const started = await host.start({ title, summary, units, templateId: input.templateId });
            return {
                ok: true,
                runId: started.runId,
                link: `/workflow/${started.runId}`,
                units: units.length,
                note: '工作流已开跑。把这行链接给人：/workflow/' + started.runId,
            };
        },
    });
}
