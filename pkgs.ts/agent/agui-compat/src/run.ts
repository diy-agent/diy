// run.ts —— 「RunAgentInput → AG-UI 事件流」的共用实现：SSE handler 与 WS serverStream 都用它。
//
// 两个 binding 只差**外壳**（SSE 帧 / diy-rpc 的 data 帧），语义一处：
//   · 命令顺序：commandsOf（state.patch → model.set → forwardedProps.command → user.message）
//   · 事件投影：createAguiProjector（START/END 配对、CUSTOM 承载 diy 特有语义）
//   · 失败：流内 RUN_ERROR（开始前先补 RUN_STARTED —— 规范要求流的第一条必须是它）
//   · 中断（signal abort）：退订 runtime 订阅、立即停 —— **不伪造 RUN_FINISHED**（截断的 run 没有 outcome）
//
// 为什么是 async generator：Observable 是回调式的（next/error/complete），这里做一次「回调 → 拉」
// 的桥（队列 + wake），两个 binding 各按自己的外壳消费同一串 AguiEvent。

import type { AgentCommand, AgentEvent } from '@diy-agent/agent-protocol';
import type { AgentRequestContext, AgentRuntime } from '@diy-agent/agent-runtime';

import { commandsOf, type ParsedRunInput } from './command';
import { createAguiProjector, type AguiProjector } from './projection';

import type { AguiEvent } from './agui-types';

export interface AguiRunOptions {
    runtime: AgentRuntime;
    input: ParsedRunInput;
    context?: AgentRequestContext;
    /** 时间戳来源（测试可注入；缺省 Date.now） */
    now?: () => number;
    /** 客户端断开 / 取消：abort 后立即退订，不补终态事件（截断语义） */
    signal?: AbortSignal;
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** 订阅一条 diy 命令，把 AgentEvent 按投影器翻成 AG-UI 事件（async generator） */
async function* projectCommand(options: {
    runtime: AgentRuntime;
    input: ParsedRunInput;
    command: AgentCommand;
    context?: AgentRequestContext;
    projector: AguiProjector;
    now: () => number;
    isStopped: () => boolean;
    onStop: (unsubscribe: () => void) => void;
    /** 本次命令以 RUN_ERROR 结束（整条流到此为止，不再跑后面的命令） */
    onFatal: () => void;
}): AsyncGenerator<AguiEvent> {
    const { runtime, input, command, projector, now } = options;
    const queue: AgentEvent[] = [];
    let wake: (() => void) | undefined;
    let done = false;
    let failure: unknown;
    let subscription: { unsubscribe(): void } | undefined;
    const ping = (): void => {
        const resolve = wake;
        wake = undefined;
        resolve?.();
    };

    subscription = runtime
        .command({
            threadId: input.threadId,
            ...(input.agentId === undefined ? {} : { agentId: input.agentId }),
            command,
            ...(options.context === undefined ? {} : { context: options.context }),
        })
        .subscribe({
            next: (event) => {
                queue.push(event);
                ping();
            },
            error: (error) => {
                failure = error;
                done = true;
                ping();
            },
            complete: () => {
                done = true;
                ping();
            },
        });
    options.onStop(() => {
        done = true;
        ping();
        subscription?.unsubscribe();
    });

    try {
        for (;;) {
            while (queue.length > 0) {
                if (options.isStopped()) return;
                const event = queue.shift()!;
                for (const projected of projector.project(event)) yield projected;
            }
            if (done || options.isStopped()) break;
            await new Promise<void>((resolve) => {
                wake = resolve;
            });
        }
    } finally {
        subscription?.unsubscribe();
    }

    if (failure !== undefined && !options.isStopped() && !projector.finished) {
        // 流里已经出过错：还没 STARTED 就先开流（begin 会把之前缓冲的事件一起冲出，不丢），再补 RUN_ERROR
        if (!projector.started) {
            for (const event of projector.begin()) yield event;
        }
        options.onFatal();
        yield {
            type: 'RUN_ERROR',
            message: messageOf(failure),
            timestamp: now(),
            metadata: { diy: { runId: input.runId } },
        };
    }
}

/** 一条 RunAgentInput → 0..n 条 AG-UI 事件（generator；SSE 与 WS 共用） */
export async function* runAgui(options: AguiRunOptions): AsyncGenerator<AguiEvent> {
    const { runtime, input, context } = options;
    const now = options.now ?? (() => Date.now());
    const signal = options.signal;
    let stopped = signal?.aborted === true;
    let fatal = false;
    const stopCallbacks: Array<() => void> = [];
    const onAbort = (): void => {
        stopped = true;
        for (const cb of stopCallbacks.splice(0)) cb();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const projector = createAguiProjector({ threadId: input.threadId, runId: input.runId, now });
    const commands = commandsOf(input);
    const runsModel = commands.some((command) => command.type === 'user.message');

    try {
        // 规范：流的第一条必须是 RUN_STARTED —— 流一开就发，不等 runtime.run.started（后端冷启动/落库都在它后面）。
        // 客户端据此立刻看到「run 活着」；主要是对齐研究里 dev.to 的架构 gotcha（晚发拖慢首 token 体感）。
        if (!stopped) {
            for (const event of projector.begin()) yield event;
        }
        for (const command of commands) {
            if (stopped || fatal || projector.finished) break;
            for await (const event of projectCommand({
                runtime,
                input,
                command,
                ...(context === undefined ? {} : { context }),
                projector,
                now,
                isStopped: () => stopped,
                onFatal: () => {
                    fatal = true;
                },
                onStop: (unsubscribe) => {
                    stopCallbacks.push(unsubscribe);
                    if (stopped) unsubscribe();
                },
            })) {
                if (stopped) break;
                yield event;
            }
        }
        if (stopped || fatal) return;
        if (!runsModel) {
            // 短命令流（compact / model.set / skill.load / ask.answer / run.cancel …）：没有 run.finished 事件
            // → 合成 RUN_FINISHED(success, reason=command) 收口（一条流 = 一条 run）
            if (!projector.finished) {
                for (const event of projector.finishCommand()) yield event;
            }
            return;
        }
        // 流正常结束但 run 没终态（不该发生）：只补未闭合块的 END，不伪造 RUN_FINISHED（截断语义）
        if (!projector.finished) {
            for (const event of projector.close()) yield event;
        }
    } finally {
        signal?.removeEventListener('abort', onAbort);
    }
}
