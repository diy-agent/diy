// open-loop.ts —— 通用自主循环（Loop 模式的默认策略，2026-12-19 用户裁）。
//
// 循环是一种**能力**，不是一条固定业务流程：loop_report 工具让 bot 自己决定
// 「这一轮结束，还要不要再来一轮」。做什么由 bot 自己定 —— 可以先随便聊聊、再干点啥，
// 也可以写代码、查资料、写一首曲子……不限定「开发 → 复审 → 交付」。
//
// 结束方式三选一（都在 loop_report 里）：
//   · continue —— 还要下一轮（summary 写本轮做了什么 / 下一轮打算）；下一轮把原始消息与
//                 已完成轮次小结发回，避免压缩后失忆；
//   · complete —— 认为事情做完了，结束循环；
//   · blocked  —— 卡住 / 需要人决定，结束循环交还人；
//   · 不调用 loop_report —— 本轮正常结束即自动退出循环（silentEnd: 'exited'）。

import type { LoopDecision, LoopPolicy, LoopResult, LoopStep } from '../types';

export const OPEN_LOOP_MAX_ROUNDS = 12;

/** 随指令回灌的进度最多保留几条（等于轮次上限） */
const MAX_PROGRESS = OPEN_LOOP_MAX_ROUNDS;
const MAX_SUMMARY_CHARS = 400;

export interface OpenLoopState {
    /** 用户原始消息 / 任务 */
    message: string;
    /** 已结束轮次的小结（随每轮指令回灌） */
    progress: { round: number; summary: string }[];
}

export interface OpenLoopProgressEntry {
    round: number;
    summary: string;
}

function clipSummary(text: string): string {
    return text.length > MAX_SUMMARY_CHARS ? `${text.slice(0, MAX_SUMMARY_CHARS)}…` : text;
}

/** 旧快照兼容：state 缺字段时归一化，不直接 spread 崩 */
function normalizeState(state: Partial<OpenLoopState> | undefined): OpenLoopState {
    return {
        message: typeof state?.message === 'string' ? state.message : '',
        progress: Array.isArray(state?.progress) ? state.progress : [],
    };
}

/** 每轮指令的开头：原始消息 + 已完成轮次（自动压缩把旧轮次折叠掉也不丢） */
export function openLoopBriefOf(input: OpenLoopState): string {
    const state = normalizeState(input);
    const lines = [`【原始消息】${state.message.trim()}`];
    if (state.progress.length === 0) {
        lines.push('【已完成轮次】无（这是第一轮）');
    } else {
        lines.push('【已完成轮次】');
        for (const entry of state.progress) {
            lines.push(`- 第 ${entry.round} 轮：${clipSummary(entry.summary)}`);
        }
    }
    return lines.join('\n');
}

/** 循环能力的一句话说明（每轮附带；不是业务流程，只讲机制） */
export const OPEN_LOOP_HINT =
    '【Loop 模式】循环是一种能力，不是固定流程：怎么推进这件事由你决定' +
    '（可以先随便聊聊、再干点啥；写代码、查资料、写一首曲子……都可以）。\n' +
    '每轮结束按需调用 `loop_report`：\n' +
    "- `status:'continue'`：本轮告一段落，还想再来一轮（summary 写本轮做了什么 / 下一轮打算）；\n" +
    "- `status:'complete'`：事情做完了，结束循环；\n" +
    "- `status:'blocked'`：卡住了 / 需要人决定，结束循环交还给人。\n" +
    '不调用 `loop_report` 也可以：本轮正常结束后循环自动退出。\n' +
    '每轮只报一次；受理后本轮立即结束。';

export function createOpenLoopPolicy(maxRounds = OPEN_LOOP_MAX_ROUNDS): LoopPolicy<OpenLoopState> {
    return {
        id: 'open',
        maxRounds,
        allowModelComplete: true,
        silentEnd: 'exited',
        initial(input): LoopStep<OpenLoopState> {
            const state: OpenLoopState = { message: input.instruction, progress: [] };
            return { instruction: `${openLoopBriefOf(state)}\n\n${OPEN_LOOP_HINT}`, state };
        },
        next({ state, result, round }): LoopDecision<OpenLoopState> {
            const current = normalizeState(state);
            const base: OpenLoopState = {
                ...current,
                progress: [...current.progress, { round, summary: clipSummary(result.summary) }].slice(-MAX_PROGRESS),
            };
            return {
                action: 'continue',
                step: {
                    instruction:
                        `${openLoopBriefOf(base)}\n\n` +
                        `【第 ${round + 1} 轮】继续推进（这一轮做什么由你决定）。结束时按需调用 \`loop_report\`。`,
                    state: base,
                },
            };
        },
    };
}

/** 默认开放循环策略（Loop 模式用） */
export const openLoopPolicy = createOpenLoopPolicy();

/** 供测试直接看「一轮报告」的决策，不额外开接口 */
export type OpenLoopResult = LoopResult;
