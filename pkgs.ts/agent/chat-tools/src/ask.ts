// tools/ask.ts —— `ask` 工具：需要用户做决定时，把选项 / 表单推给他。
//
// 为什么要做成工具而不是让模型在正文里问：
//   正文里的问题会被大段输出淹掉，用户往往没意识到"现在卡在等我决定"。
//   工具调用能触发置顶卡片（选项 / 表单），回答结构化地回到模型。
//
// **停轮等回答**（2026-12-18 用户）：工具调用立刻返回回执，但本轮会停在这一步
// （装配根把 `askStopWhen` 装到 `RunOptions.stopWhen`，与 `loop_report` 同一个机制），
// 不再往下跑工具 / 模型步骤；等用户作答。回答以一条新的用户消息到来（`回答提问「…」：…`），
// 模型在自己的记录里看到提问 + 答案，接着干。
//
// **信息不足时可以撤销重发**：`ask_cancel` 给模型一个显式撤回未结提问的口子；重新调用
// `ask` 也会自动把同一成员的上一张标成“已被新提问取代”。用户发言 / job 等系统消息开新轮
// **不会**再把未结提问过期（见 entity-runtime/src/ask.ts 的寿命规则）。

import { tool, type ToolSet } from 'ai';
import { z } from 'zod';

import type { RunStopWhen } from '@diy-agent/agent';
import type { AskGate } from '@diy-agent/agent-tools-contracts';

/** 提问工具名（与 buildChatTools 注册的键一致） */
export const ASK_TOOL = 'ask';
/** 撤回未结提问的控制工具名 */
export const ASK_CANCEL_TOOL = 'ask_cancel';

/** 工具结果是不是「提问已发出」（失败如「没问成」不停轮） */
function askIssued(output: unknown): boolean {
    return typeof output === 'string' && output.startsWith('提问已展示给用户');
}

/**
 * 配套的停止条件：最近一步里 `ask` 已发出提问 ⇒ 本轮停在调用的那一步，
 * 等用户回答（或用户发消息说信息不够 → 下一轮再决定重发 / 撤回）。
 */
export const askStopWhen: RunStopWhen = ({ steps }) => {
    const last = steps[steps.length - 1];
    return last?.toolResults?.some((result) => result.toolName === ASK_TOOL && askIssued(result.output)) ?? false;
};

const OPTION_SCHEMA = z.object({
    // `value` **不填也能过**（2026-12-12 实测：库里 325 个选项里有 318 个只给了 label + description，
    // 于是整次提问被 schema 拒掉 —— 损失的不是一步，是「提问本身丢了、人根本看不到」。
    // 不填就退回 label：回答时总得回传一个可读字符串。
    value: z.string().optional().describe('选项值（回答时回传这个）；不填 = 用 label'),
    label: z.string().describe('给用户看的短标签'),
    description: z.string().optional().describe('补充说明（一行）'),
});

type OptionIn = z.infer<typeof OPTION_SCHEMA>;

/** 缺 `value` 的选项用 label 补上（空串也算缺）—— 返回的已经是「答得出来」的形状 */
function optionsWithValues(
    options: readonly OptionIn[] | null | undefined,
): Array<{ value: string; label: string; description?: string }> | undefined {
    if (options === undefined || options === null) return undefined;
    return options.map((option) => ({
        value: option.value !== undefined && option.value !== '' ? option.value : option.label,
        label: option.label,
        ...(option.description === undefined ? {} : { description: option.description }),
    }));
}

const FIELD_SCHEMA = z.object({
    name: z.string().describe('字段名（回答时作为 key）'),
    label: z.string().describe('给用户看的标签'),
    type: z.enum(['text', 'textarea', 'number']).describe('输入类型'),
    placeholder: z.string().optional(),
    required: z.boolean().optional(),
});

/** 批量里的一题：问什么 + 怎么答（选项 / 字段 / 纯文本） */
const QUESTION_SCHEMA = z.object({
    id: z.string().optional().describe('题 id（缺省 q1/q2…）：回答按它回传，不填也行'),
    question: z.string().describe('这一题要用户决定什么'),
    kind: z.enum(['choice', 'form', 'text']).optional().describe('缺省：有 fields 就是 form，有 options 就是 choice'),
    options: z.array(OPTION_SCHEMA).nullish().describe('选项（choice 用）'),
    fields: z.array(FIELD_SCHEMA).nullish().describe('表单字段（form 用）'),
    multiple: z.boolean().optional().describe('选项是否多选'),
    allowFreeform: z.boolean().optional().describe('选项之外还允许自由输入（"其他"）'),
    note: z.string().optional().describe('这一题的补充说明'),
    required: z
        .boolean()
        .optional()
        .describe('这题是否必须作答（缺省 true）。次要的顺带确认可以标 false，用户能直接跳过去'),
});

/** 一张卡最多几题（超过只发前几条，剩下的在回执里点明） */
const MAX_BATCH = 8;

export function askTool(gate: AskGate | undefined, owner?: string): ToolSet[string] | undefined {
    if (gate === undefined) return undefined;
    return tool({
        description:
            '**何时用**：需要用户做决定时用（选方案 / 定范围 / 填参数）。**不要在正文里提问** —— 正文的问题会被淹没。' +
            '**有好几件相关的事要定就一次问完**：传 questions 数组，界面一张卡列出全部、用户一次提交；' +
            '分开问会变成多张卡、用户要逐张点提交、你也会收到多条问候。' +
            '只问一件事时可以简写：直接给 question + options / fields。' +
            '**调用后本轮会停在这一步**（不再往下跑），等你把问题展示给用户后得到回答；' +
            '用户作答时会以一条新的用户消息到来（形如「回答提问（3 题）：- 题目 → 答案」）。' +
            '如果用户说信息不足 / 要换个问法，可先调用 `ask_cancel` 撤回，再按新理解重新调 `ask`' +
            '（直接重新 `ask` 也会把上一张未结提问取代掉）。',
        inputSchema: z.object({
            // `nullish`：模型会把「这次只问一件事」写成 `questions: null`（库里 21 条），
            // 以前一样被 schema 拒 —— 容忍它，当没给处理。
            // 不再用 min/max 把整次提问挡在门外：**拒掉 = 提问丢了**（人根本看不到），
            // 而「题目太多」最多是卡片难读 —— 后者才是可接受的失败。
            questions: z
                .array(QUESTION_SCHEMA)
                .nullish()
                .describe(
                    '要一起问的多个问题（一张卡、一次提交；建议不超过 8 题，多了分批问）。只问一件事就用下面的简写字段',
                ),
            question: z.string().optional().describe('单题简写：只问一件事时用它，配合 kind/options/fields'),
            kind: z
                .enum(['choice', 'form', 'text'])
                .optional()
                .describe('缺省：有 fields 就是 form，有 options 就是 choice，否则 text'),
            allowFreeform: z.boolean().optional().describe('选项之外还允许自由输入（"其他"）'),
            options: z.array(OPTION_SCHEMA).nullish().describe('选项（choice 用）'),
            fields: z.array(FIELD_SCHEMA).nullish().describe('表单字段（form 用）'),
            multiple: z.boolean().optional().describe('选项是否多选'),
            required: z.boolean().optional().describe('单题简写：这题是否必须作答（缺省 true）'),
            note: z.string().optional().describe('补充说明：背景 / 影响 / 默认建议（批量时作为整批的背景）'),
        }),
        execute: async (input, options) => {
            const callId = (options as { toolCallId?: string } | undefined)?.toolCallId;
            // 选项缺 value 的在这里补齐（缺省 = label）：进门的提问一定是「答得出来」的形状
            const all = (input.questions ?? []).map((question) => {
                // 把 `null` 与「缺 value」归一掉：给闸门的一定是 AskQuestionInput 的形状
                const { options: rawOptions, fields: rawFields, ...rest } = question;
                const options = optionsWithValues(rawOptions);
                const fields = rawFields ?? undefined;
                return {
                    ...rest,
                    ...(options === undefined ? {} : { options }),
                    ...(fields === undefined ? {} : { fields }),
                };
            });
            // 一张卡最多 8 题（再多翻页翻不完、用户只会关掉）—— 但**不把整次提问拒掉**：
            // 只问前 8 题，剩下的在回执里点明「另发一次」（拒掉 = 提问丢了，比这贵得多）。
            const questions = all.slice(0, MAX_BATCH);
            const dropped = all.length - questions.length;
            const batch = questions.length > 0;
            const request = gate.request(
                {
                    ...(batch
                        ? { questions }
                        : {
                              question: input.question ?? '',
                              ...(input.kind === undefined ? {} : { kind: input.kind }),
                              ...(input.options === undefined || input.options === null
                                  ? {}
                                  : { options: optionsWithValues(input.options) }),
                              ...(input.fields === undefined || input.fields === null ? {} : { fields: input.fields }),
                              ...(input.multiple === undefined ? {} : { multiple: input.multiple }),
                              ...(input.allowFreeform === undefined ? {} : { allowFreeform: input.allowFreeform }),
                              ...(input.required === undefined ? {} : { required: input.required }),
                          }),
                    ...(input.note === undefined ? {} : { note: input.note }),
                    ...(callId === undefined ? {} : { toolCallId: callId }),
                },
                owner,
            );
            if (request === undefined) {
                return '没问成：一题都没给（要 questions 数组，或单题简写的 question）。把问题补上再调一次。';
            }
            const titles = request.questions.map((question) =>
                request.questions.length === 1 ? question.question : `- ${question.question}`,
            );
            return [
                request.questions.length === 1
                    ? `提问已展示给用户：「${titles[0]}」`
                    : `提问已展示给用户（共 ${request.questions.length} 题，一张卡）：\n${titles.join('\n')}`,
                ...(dropped > 0
                    ? [`**还有 ${String(dropped)} 题没问**：一张卡最多 ${String(MAX_BATCH)} 题，剩下的另发一次。`]
                    : []),
                '本轮已停在这一步，等待用户回答。',
                '用户作答后会以一条新的用户消息到来（单题是「回答提问「…」：…」，多题是「回答提问（N 题）」' +
                    '逐行「- 题目 → 答案」），那时再按答案继续。',
                '如果用户发消息说信息不够 / 要换个问法：先对齐，再重新提问 —— 直接再调用 `ask` 会取代这张未结提问；' +
                    '不需要问了就用 `ask_cancel` 撤回。',
                '不要自己猜答案 —— 需要用户定的（尤其不可逆的动作）就等他回。',
            ].join('\n');
        },
    }) as ToolSet[string];
}

/**
 * `ask_cancel`：让模型能**自己撤回**未结提问（信息不足 / 用户要换问法 / 不需要答案了）。
 *
 * 不带 owner 时（测试 / 无闸门）直接回「没有未结提问」。撤回后卡片标成已失效（reason 可见），
 * 模型可以接着重新 `ask`；不额外给模型发系统消息（它自己就是当事方）。
 */
export function askCancelTool(gate: AskGate | undefined, owner?: string): ToolSet[string] | undefined {
    if (gate === undefined) return undefined;
    return tool({
        description:
            '撤回你（同一个 bot）还没被回答的提问：当用户说信息不足 / 问题不合适 / 要换个问法，' +
            '或你已经不需要这个答案时用。撤回后可以重新调用 `ask` 提问（新提问也会自动取代旧的未结提问）。',
        inputSchema: z.object({
            reason: z.string().optional().describe('撤回原因（记在卡片上给用户看）'),
        }),
        execute: async ({ reason }) => {
            if (owner === undefined) return '当前没有未结的提问。';
            const count = gate.withdraw(owner, reason ?? '提问已被撤回');
            return count === 0
                ? '当前没有未结的提问。'
                : `已撤回 ${String(count)} 张未结提问。需要的话可以重新调用 ask 提问。`;
        },
    }) as ToolSet[string];
}
