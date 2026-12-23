// page-tools.ts —— 页面工具共享工厂（批 12 / u23，批 15 换观察 + 稳定寻址）：read_page / guide_page / act_page。
//
// 两个宿主共用这一份（之前迁移页在 migrate-mode.ts 里内联了一份；主 app 的全局助手再抄一份就两份走散）：
//   · 迁移态（迁移屏的临时助手）—— createPageTools(pageBridge)
//   · 主 app 的「页面助手」会话 —— 也只有这个会话注入（普通任务房间不给）
//
// 页面协议走 `PageA11yBridge`（apps/diy2/server/page-bridge.ts）：
//   · read_page  → a11y 大纲（Sightline：role / 可访问名 / 状态 / [ref=eN]，受字符预算约束，不读输入值）
//   · act_page   → 稳定目标 target（agentId → role+name(+within) → text → ref）现解析 + 唯一性 / 可见性校验；
//                  旧 index 保留兼容；scroll 仍按屏
//   · guide_page → driver.js 高亮 + 气泡（按文字找目标，支持多步）
//   · list_capabilities / call_capability → 页面注册的业务能力（CapabilityRegistry；批 21）
//
// 批 14 实验（docs/plans/2026-12-22-page-agent-runtime-decision.md）：旧「读快照拿编号 → 执行前 updateTree
// → 点旧编号」在列表重排 / 弹窗 / 异步插入 6 场景里 3 次点错元素 —— 所以执行入口换成条件式 target。

import { tool } from 'ai';
import { z } from 'zod';

import type { PageA11yBridge, PageActInput, PageActTarget } from './page-bridge';

export interface PageToolsOptions {
    /** 单次页面命令超时（毫秒，缺省 8000） */
    timeoutMs?: number;
    /** 能力调用等用户确认的超时（毫秒，缺省 60000）—— 页面内确认弹窗要人点，不能用 8s */
    confirmTimeoutMs?: number;
}

/** 稳定目标 schema（within 只支持一层：第二层 within 会被页面解析器拒掉） */
const pageTargetSchema: z.ZodType<PageActTarget> = z.lazy(() =>
    z.object({
        agentId: z
            .string()
            .optional()
            .describe('应用声明的稳定锚（DOM 上的 data-agent-id）—— 最优先，如 form.save / item:B:edit'),
        role: z.string().optional().describe('可访问角色（button / link / textbox / tab / listitem …）'),
        name: z.string().optional().describe('可访问名（按钮文字 / aria-label / label；整词匹配）'),
        text: z.string().optional().describe('按可见文字找（整词匹配）'),
        ref: z.string().optional().describe('read_page 大纲里的 [ref=eN]（短命观察引用：元素重挂载 / 重排即失效）'),
        within: pageTargetSchema.optional().describe('语境限定：先按同一套条件解析它，再在它的子树里找'),
    }),
);

/** 造三个页面工具（read_page / guide_page / act_page），挂在给定的页面桥上 */
export function createPageTools(bridge: PageA11yBridge, options: PageToolsOptions = {}) {
    const timeoutMs = options.timeoutMs ?? 8000;
    const confirmTimeoutMs = options.confirmTimeoutMs ?? 60_000;

    return {
        read_page: tool({
            description:
                '读当前页面的可访问性大纲（Sightline）：页面地址 / 标题 / 视口与滚动位置 + 可见控件的 role、可访问名、状态' +
                '（disabled / pressed / expanded / empty…），控件带 [ref=eN] 观察引用；长列表 / 表格会被压缩，不显示用户输入值。' +
                '回答「页面上现在显示什么 / 某个按钮在不在 / 进度到哪 / 为什么点不了」时先调它，别凭空猜；' +
                'act_page 的 target（ref / role+name / text）与 agentId 约定也都来自这份大纲。',
            inputSchema: z.object({}),
            execute: async () => {
                try {
                    return { snapshot: await bridge.snapshot(timeoutMs) };
                } catch (error) {
                    throw new Error(error instanceof Error ? error.message : String(error), {
                        cause: { code: 'diy2/page-unreachable' },
                    });
                }
            },
        }),
        guide_page: tool({
            description:
                '在用户当前页面上指路（只高亮 + 气泡，不点击）：按可见文字 / aria-label / placeholder 找目标元素 → ' +
                'driver.js 高亮框 + 气泡提示。' +
                '· 单步：{text, note?}；· 多步：{steps:[{text, note?, badge?}], focus?}（依次走 tour，focus 指定从第几步开始）。' +
                '找不到的步骤会跳过并回报 found:false。',
            inputSchema: z.object({
                text: z
                    .string()
                    .min(1)
                    .optional()
                    .describe('单步：目标元素的可见文字 / aria-label / placeholder（可写一部分）'),
                note: z.string().optional().describe('单步气泡提示（缺省「点这里」）'),
                steps: z
                    .array(
                        z.object({
                            text: z.string().min(1).describe('该步目标的可见文字 / aria-label / placeholder'),
                            note: z.string().optional().describe('该步气泡提示（缺省「第 N 步」）'),
                            badge: z.string().optional().describe('自定义徽标文字（缺省按顺序 1、2、3…）'),
                        }),
                    )
                    .optional()
                    .describe('多步：一次标出多个焦点（按顺序走 tour）'),
                focus: z.number().int().min(0).optional().describe('多步时从第几步开始（0 起，缺省 0）'),
            }),
            execute: async ({ text, note, steps, focus }) => {
                if ((steps === undefined || steps.length === 0) && (text === undefined || text.trim() === '')) {
                    throw new Error('guide_page 需要 text 或非空 steps', {
                        cause: { code: 'diy2/page-guide-input' },
                    });
                }
                try {
                    return await bridge.guide(
                        {
                            ...(text === undefined ? {} : { text }),
                            ...(note === undefined ? {} : { note }),
                            ...(steps === undefined ? {} : { steps }),
                            ...(focus === undefined ? {} : { focus }),
                        },
                        timeoutMs,
                    );
                } catch (error) {
                    throw new Error(error instanceof Error ? error.message : String(error), {
                        cause: { code: 'diy2/page-guide-failed' },
                    });
                }
            },
        }),
        act_page: tool({
            description:
                '在用户当前页面上真执行操作：优先用稳定目标 target（条件，不是元素）现解析再校验唯一性 / 可见性 / 可操作：' +
                '· agentId（推荐，应用声明的 data-agent-id，如 form.save）；· role + name（+ within 语境）—— 来自 read_page 大纲；' +
                '· text；· ref（大纲里的 [ref=eN]，短命：元素重挂载 / 页面重排后要重新 read_page）。' +
                '动作：click / input（text） / select（option） / scroll（down / pages，按屏）。' +
                '返回 { ok, status } —— status = found（已执行）/ not-found / ambiguous（多个候选，拒绝执行：加 within 或 agentId）/ ' +
                'stale（目标已不可见 / 引用失效）/ not-actionable（disabled 等）。' +
                '兼容旧用法：不给 target 时可用 index（旧快照编号；新大纲优先用 target.ref 或 role+name / agentId）。' +
                '操作后先 read_page 核对结果。',
            inputSchema: z.object({
                action: z.enum(['click', 'input', 'select', 'scroll']).describe('动作'),
                target: pageTargetSchema
                    .optional()
                    .describe('稳定目标（推荐）：agentId ｜ role+name(+within) ｜ text ｜ ref'),
                index: z
                    .number()
                    .int()
                    .min(0)
                    .optional()
                    .describe('旧快照编号（兼容；快照换 Sightline 后不再产生编号）'),
                text: z.string().optional().describe('input：要输入的文字'),
                option: z.string().optional().describe('select：要选的选项文字'),
                down: z.boolean().optional().describe('scroll：true 向下（缺省）/ false 向上'),
                pages: z.number().min(0.1).max(50).optional().describe('scroll：滚几屏（缺省 1）'),
            }),
            execute: async ({ action, target, index, text, option, down, pages }) => {
                let input: PageActInput;
                if (action === 'scroll') {
                    input = {
                        action: 'scroll',
                        ...(down === undefined ? {} : { down }),
                        ...(pages === undefined ? {} : { pages }),
                    };
                } else if (target !== undefined) {
                    input = {
                        action,
                        target,
                        ...(text === undefined ? {} : { text: text ?? '' }),
                        ...(option === undefined ? {} : { option: option ?? '' }),
                    };
                } else {
                    if (index === undefined) {
                        throw new Error(
                            `act_page ${action} 需要 target（agentId / role+name / text / ref）或旧 index（来自 read_page 大纲的 [ref=eN] 请写进 target.ref）`,
                            { cause: { code: 'diy2/page-act-input' } },
                        );
                    }
                    input = {
                        action,
                        index,
                        ...(text === undefined ? {} : { text: text ?? '' }),
                        ...(option === undefined ? {} : { option: option ?? '' }),
                    };
                }
                try {
                    return await bridge.act(input, timeoutMs);
                } catch (error) {
                    throw new Error(error instanceof Error ? error.message : String(error), {
                        cause: { code: 'diy2/page-act-failed' },
                    });
                }
            },
        }),
        read_semantic_tree: tool({
            description:
                '读当前工作台的**语义树**（workbench：page → 区域 area → 视图 view → 视图声明的业务语义节点）。' +
                '比 read_page（a11y 控件大纲）更粗粒度、领域化：直接看得到业务表单字段、列表条目、可用动作（如「flow 模板 / 步骤列表 / 按钮」），' +
                '不用自己从上千个控件里找。节点里的 target 是真实控件的 data-agent-id —— 要操作就用 act_page（同一执行通道，不另提供写接口）；' +
                '值只读，不能通过语义树直接改。先读它确定位置，再用 act_page。',
            inputSchema: z.object({}),
            execute: async () => {
                try {
                    return { tree: await bridge.semantics(timeoutMs) };
                } catch (error) {
                    throw new Error(error instanceof Error ? error.message : String(error), {
                        cause: { code: 'diy2/page-semantic-failed' },
                    });
                }
            },
        }),
        list_capabilities: tool({
            description:
                '列出当前页面注册的业务能力（CapabilityRegistry）：name / 说明 / 输入 JSON Schema / 是否只读（readOnlyHint）/ ' +
                '是否需要用户确认（needsConfirm）。页面自己提供的能力比模拟点击更稳——能做同一件事时优先用它。',
            inputSchema: z.object({}),
            execute: async () => {
                try {
                    return { capabilities: await bridge.capabilities(timeoutMs) };
                } catch (error) {
                    throw new Error(error instanceof Error ? error.message : String(error), {
                        cause: { code: 'diy2/page-unreachable' },
                    });
                }
            },
        }),
        call_capability: tool({
            description:
                '按名字调用页面能力（先用 list_capabilities 看有哪些、按它的 inputSchema 传 input）。' +
                '只读能力（readOnlyHint）直接执行；其他能力会在页面内弹确认框，用户点确定才执行、取消则回 denied。' +
                '等用户确认最多等 60 秒（别因为等得久就重试——重试会再弹一次确认）。' +
                '返回 { status, name, result?, error? }；status = ok / denied / error。',
            inputSchema: z.object({
                name: z.string().min(1).describe('能力名（来自 list_capabilities）'),
                input: z.unknown().optional().describe('该能力的输入（按 inputSchema 传对象）'),
            }),
            execute: async ({ name, input }) => {
                try {
                    return await bridge.callCapability(
                        { name, ...(input === undefined ? {} : { input }) },
                        confirmTimeoutMs,
                    );
                } catch (error) {
                    throw new Error(error instanceof Error ? error.message : String(error), {
                        cause: { code: 'diy2/page-capability-failed' },
                    });
                }
            },
        }),
    };
}
