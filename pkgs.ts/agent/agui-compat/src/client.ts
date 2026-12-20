// client.ts —— createAguiWsClient：`AgentClient`（agent-client 的接口）的 **AG-UI/WS 实现**。
//
// 给谁用：diy 自己的 UI（agent-ui / agent-demo）。上层只认 AgentClient（snapshot / post / cancel），
// 换这条实现 = 把传输从 HTTP+NDJSON 切成 AG-UI/WS —— **代码路径与标准 AG-UI 客户端同一条**：
//   · 出站：AgentCommand → RunAgentInput（commandsOf 的同一份映射；见 `./command`）
//   · 入站：AG-UI 事件 → diy AgentEvent（反向投影，见 `./reverse`）→ 交给 agent-ui 的 reducer
//   · 快照：`agui.snapshot`（diy 扩展；AG-UI 1.0 没有历史/快照）
//
// 语义对照（与 createHttpClient 一致）：
//   · `user.message` 是「受理即返」：等 serverStream ack（= 服务端受理了这条流）就 resolve，
//     之后在后台接着喂 onEvent；整轮结束以 RUN_FINISHED / RUN_ERROR 为界。
//   · 截断（流结束但没有终态事件，或连接断）：**不伪造 RUN_FINISHED**；为了清掉 UI 的 running
//     补一条 `run.failed`（与 HTTP 客户端的流中段断线同口径）。
//   · 入站被拒（error 帧在 RUN_STARTED 之前，code=INVALID_ARGUMENT）：post 直接 reject（没开过 run）。
//   · 其它命令（compact / model.set / skill.load / ask.answer / run.cancel）是短流：等整条流跑完才 resolve
//     （调用方随后拉 snapshot / 等 notice）。

import type { AgentClient, AgentPostInput } from '@diy-agent/agent-client';
import type { AgentEvent, AgentSnapshot } from '@diy-agent/agent-protocol';
import type { ClientBinding } from '@diy-agent/rpc';

import { AGUI_PROTOCOL_VERSION, type AguiEvent, type AguiMessage, type AguiRunAgentInput } from './agui-types';
import { aguiSeqOf } from './log';
import { createAguiReverseProjector } from './reverse';

/** `agui.snapshot` 的返回：AgentSnapshot + `aguiSeq`（该线程最新 AG-UI 事件 seq，对账/续流用） */
export interface AguiSnapshot extends AgentSnapshot {
    aguiSeq?: number;
}

/** `createAguiWsClient` 的返回：AgentClient + 断线补洞用 `replay` */
export interface AguiWsClient extends AgentClient {
    snapshot(threadId: string): Promise<AguiSnapshot>;
    /**
     * 断线补洞：从 `fromSeq`（不含）之后重放该线程的 AG-UI 事件 → 反向成 AgentEvent 喂 `onEvent`。
     * 返回是否见到终态事件与重放到的最新 seq（账本有界，太旧的要先用 `snapshot()` 修全量）。
     * 注：`fromSeq > 0` 时重放流没有前置 RUN_STARTED，反向出的 `text.delta`/`reasoning.delta` 等
     * 在 RUN_FINISHED/RUN_ERROR 之前 `runId` 可能是 `''`（终态事件自己带 runId）。
     */
    replay(
        threadId: string,
        fromSeq: number,
        onEvent: (event: AgentEvent) => void,
    ): Promise<{ finished: boolean; lastSeq: number }>;
}

export interface AguiWsClientOptions {
    /** 底层连接（已建好的 diy-rpc ClientBinding）：浏览器 = ChannelClientBinding(new WsTransport(await connectWs(...))) */
    client: ClientBinding;
    /** 服务端挂载前缀（缺省 `agui`） */
    prefix?: string;
    /** runId 生成器（测试可注入；缺省 randomUUID / 时间戳） */
    newRunId?: () => string;
}

/** 生成 runId（随机优先；没有 crypto.randomUUID 的环境退回时间戳 + 随机串） */
function defaultRunId(): string {
    const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
    if (typeof c?.randomUUID === 'function') return c.randomUUID();
    return `run-${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`;
}

/** AgentPostInput（threadId + AgentCommand）→ AG-UI 的 RunAgentInput */
export function runInputOf(input: AgentPostInput, runId: string): AguiRunAgentInput {
    const command = input.command;
    const forwarded: Record<string, unknown> = {};
    if (input.agentId !== undefined) forwarded['agentId'] = input.agentId;
    const messages: AguiMessage[] = [];
    let state: unknown;

    switch (command.type) {
        case 'user.message':
            messages.push({ id: `msg-${runId}`, role: 'user', content: command.text });
            break;
        case 'state.patch':
            state = command.patch;
            break;
        case 'model.set':
            // 走标准 run input 的惯用槽位（forwardedProps.modelKey / reasoningEffort）——与 SSE 绑定同一份映射
            if (command.modelKey !== undefined) forwarded['modelKey'] = command.modelKey;
            if (command.reasoningEffort !== undefined) forwarded['reasoningEffort'] = command.reasoningEffort;
            break;
        default:
            // AG-UI 1.0 没有命令帧：diy 命令走 forwardedProps.command（自定义传输扩展）
            forwarded['command'] = command;
            break;
    }

    return {
        threadId: input.threadId,
        runId,
        protocolVersion: AGUI_PROTOCOL_VERSION,
        messages,
        ...(state === undefined ? {} : { state }),
        forwardedProps: forwarded,
    };
}

export function createAguiWsClient(options: AguiWsClientOptions): AguiWsClient {
    const { client } = options;
    const prefix = options.prefix ?? 'agui';
    const newRunId = options.newRunId ?? defaultRunId;
    const method = (name: string): string => `${prefix}.${name}`;

    /** 消费一条 `agui.run` 流（events → AgentEvent → onEvent）；返回是否见到终态事件 */
    const consume = async (
        handle: AsyncIterable<unknown>,
        runId: string,
        onEvent: (event: AgentEvent) => void,
        signal: AbortSignal | undefined,
        state: { started: boolean },
    ): Promise<boolean> => {
        const reverse = createAguiReverseProjector({ runId });
        try {
            for await (const raw of handle) {
                if (signal?.aborted === true) break;
                for (const event of reverse.project(raw as AguiEvent)) {
                    if (event.type === 'run.started' || event.type === 'text.delta') state.started = true;
                    onEvent(event);
                }
            }
        } catch (error) {
            if (signal?.aborted === true) return true; // 本地取消：不报错
            if (!state.started) throw error; // 入站被拒（RUN_STARTED 之前）→ post reject
            // 流内失败：能补就补一条 run.failed（reducer 幂等；已有 error 条目不重复）
            onEvent({
                type: 'run.failed',
                runId,
                message: error instanceof Error ? error.message : String(error),
            });
            return true;
        }
        if (reverse.finished) return true;
        if (signal?.aborted === true) return false;
        // 干净收尾但没有终态事件 = 截断（规范：不得伪造 RUN_FINISHED；给它一条 run.failed 让 UI 清 running）
        if (!state.started) {
            throw new Error('AG-UI run 被拒或流没有任何事件');
        }
        onEvent({ type: 'run.failed', runId, message: '流截断：没有收到 RUN_FINISHED / RUN_ERROR' });
        return false;
    };

    const post: AgentClient['post'] = async (input, onEvent, signal) => {
        const runId = newRunId();
        const run = runInputOf(input, runId);
        const handle = await client.serverStream(
            method('run'),
            { input: { run }, meta: {} },
            signal === undefined ? undefined : { signal },
        );
        const state = { started: false };
        const finished = consume(handle, runId, onEvent, signal, state);
        if (input.command.type !== 'user.message') {
            // 短命令：等命令流跑完（调用方据此再拉 snapshot / 看 notice）
            await finished;
            return;
        }
        // user.message：受理即返（ack 已到）——事件在后台继续喂给 onEvent
        void finished.catch((error: unknown) => {
            if (signal?.aborted === true) return;
            console.error('[agui-client] run stream failed:', error);
            onEvent({
                type: 'run.failed',
                runId,
                message: error instanceof Error ? error.message : String(error),
            });
        });
    };

    return {
        async snapshot(threadId: string): Promise<AguiSnapshot> {
            const snapshot = await client.invoke(method('snapshot'), {
                input: { threadId },
                meta: {},
            });
            return snapshot as AguiSnapshot;
        },
        post,
        async cancel(threadId: string): Promise<void> {
            await post({ threadId, command: { type: 'run.cancel' } }, () => {});
        },
        async replay(threadId, fromSeq, onEvent) {
            const handle = await client.serverStream(method('replay'), {
                input: { threadId, fromSeq },
                meta: {},
            });
            const reverse = createAguiReverseProjector();
            let lastSeq = fromSeq;
            for await (const raw of handle) {
                const event = raw as AguiEvent;
                const seq = aguiSeqOf(event);
                if (seq !== undefined) lastSeq = seq;
                for (const back of reverse.project(event)) onEvent(back);
            }
            return { finished: reverse.finished, lastSeq };
        },
    };
}
