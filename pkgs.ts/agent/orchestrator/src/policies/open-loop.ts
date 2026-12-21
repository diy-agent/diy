// open-loop.ts —— 通用自主循环（Loop 模式的默认文本策略）与「自定义工作模式」共用的文本循环工厂。
//
// 循环是一种**能力**，不是一条固定业务流程：loop_report 工具让 bot 自己决定
// 「这一轮结束，还要不要再来一轮」。做什么由 bot 自己定 —— 可以先随便聊聊、再干点啥，
// 也可以写代码、查资料、写一首曲子……不限定「开发 → 复审 → 交付」。
//
// 2026-12-19（u34）：抽出 `createTextLoopPolicy({ id, text })` —— 循环的「工作模式文本」就是
// 每轮附加的策略文本（用户可在设置 → Loop 模式里增删改）。open 是缺省实例。
//
// 2026-12-19（u33）：`loop_report({ status:'continue', next:'…' })` 可以给出**下一步指令**：
// 下轮指令把它逐字放进【下一步指令】块（同时保留原始消息 + 已完成轮次回灌）。
//
// 结束方式三选一（都在 loop_report 里）：
//   · continue —— 还要下一轮（summary 写本轮做了什么 / 下一轮打算；next 可选 = 下一轮指令）；
//   · complete —— 认为事情做完了，结束循环；
//   · blocked  —— 卡住 / 需要人决定，结束循环交还人；
//   · 不调用 loop_report —— 本轮正常结束即自动退出循环（silentEnd: 'exited'）。

import type { LoopDecision, LoopPolicy, LoopResult, LoopStep } from '../types';

export const OPEN_LOOP_MAX_ROUNDS = 12;

/** 随指令回灌的进度最多保留几条（等于轮次上限） */
const MAX_PROGRESS = OPEN_LOOP_MAX_ROUNDS;
const MAX_SUMMARY_CHARS = 400;
/** 下一步指令进指令文本的最大长度（防模型写一大段把每轮指令撑爆） */
export const MAX_NEXT_CHARS = 2000;

export interface OpenLoopState {
    /** 用户原始消息 / 任务 */
    message: string;
    /** 工作模式文本快照（循环开始时定格；旧快照没有时回落到策略定义的文本） */
    text?: string;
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

function clipNext(text: string): string {
    return text.length > MAX_NEXT_CHARS ? `${text.slice(0, MAX_NEXT_CHARS)}…` : text;
}

/** 旧快照兼容：state 缺字段时归一化，不直接 spread 崩 */
function normalizeState(state: Partial<OpenLoopState> | undefined): OpenLoopState {
    return {
        message: typeof state?.message === 'string' ? state.message : '',
        ...(typeof state?.text === 'string' ? { text: state.text } : {}),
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

/** 循环能力的一句话说明（缺省文本；每轮附带；不是业务流程，只讲机制） */
export const OPEN_LOOP_HINT =
    '【Loop 模式】循环是一种能力，不是固定流程：怎么推进这件事由你决定' +
    '（可以先随便聊聊、再干点啥；写代码、查资料、写一首曲子……都可以）。\n' +
    '每轮结束按需调用 `loop_report`：\n' +
    "- `status:'continue'`：本轮告一段落，还想再来一轮（summary 写本轮做了什么 / 下一轮打算；" +
    '`next` 可选 = 给下一轮的指令，会逐字作为下一轮的开场指令）；\n' +
    "- `status:'complete'`：事情做完了，结束循环；\n" +
    "- `status:'blocked'`：卡住了 / 需要人决定，结束循环交还给人。\n" +
    '不调用 `loop_report` 也可以：本轮正常结束后循环自动退出。\n' +
    '每轮只报一次；受理后本轮立即结束。';

/** 一个「工作模式」策略定义（id = `/loop:<id>` / 房间模式选择的键；text = 每轮附加的模式文本） */
export interface TextLoopDef {
    id: string;
    /** 工作模式文本：指挥 agent 怎么推进、怎么用 loop_report（可编辑，存服务端配置） */
    text: string;
    /** 轮次上限（缺省 12） */
    maxRounds?: number;
}

/**
 * 造一个文本循环策略（open 与自定义 loop 模式共用）。
 *
 * 每轮指令 = 原始消息 + 已完成轮次小结 + 工作模式文本 + 本轮指令
 * （本轮指令 = 上一轮 loop_report 的 `next`，缺省回落「继续推进，做什么由你决定」）。
 */
export function createTextLoopPolicy(def: TextLoopDef): LoopPolicy<OpenLoopState> {
    const maxRounds = def.maxRounds ?? OPEN_LOOP_MAX_ROUNDS;
    const modeTextOf = (state: OpenLoopState): string =>
        typeof state.text === 'string' && state.text.trim() !== '' ? state.text : def.text;
    return {
        id: def.id,
        maxRounds,
        allowModelComplete: true,
        silentEnd: 'exited',
        initial(input): LoopStep<OpenLoopState> {
            const state: OpenLoopState = { message: input.instruction, text: def.text, progress: [] };
            return { instruction: `${openLoopBriefOf(state)}\n\n${def.text}`, state };
        },
        next({ state, result, round }): LoopDecision<OpenLoopState> {
            const current = normalizeState(state);
            const base: OpenLoopState = {
                ...current,
                progress: [...current.progress, { round, summary: clipSummary(result.summary) }].slice(-MAX_PROGRESS),
            };
            const next = typeof result.next === 'string' ? result.next.trim() : '';
            const body =
                next === ''
                    ? `【第 ${round + 1} 轮】继续推进（这一轮做什么由你决定）。结束时按需调用 \`loop_report\`。`
                    : `【下一步指令】\n${clipNext(next)}`;
            return {
                action: 'continue',
                step: {
                    instruction: `${openLoopBriefOf(base)}\n\n${modeTextOf(base)}\n\n${body}`,
                    state: base,
                },
            };
        },
    };
}

export function createOpenLoopPolicy(maxRounds: number): LoopPolicy<OpenLoopState> {
    return createTextLoopPolicy({ id: 'open', text: OPEN_LOOP_HINT, maxRounds });
}

/** 默认开放循环策略（Loop 模式用） */
export const openLoopPolicy = createOpenLoopPolicy(OPEN_LOOP_MAX_ROUNDS);

/** 供测试直接看「一轮报告」的决策，不额外开接口 */
export type OpenLoopResult = LoopResult;
