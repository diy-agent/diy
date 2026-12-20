// ws.ts —— AG-UI 自定义传输绑定：跑在 **diy-rpc 的 WS 通道**上（`@diy-agent/rpc` 的 envelope 协议）。
//
// 为什么用 diy-rpc：AG-UI 1.0 对自定义传输的绑定契约（spec/1.0/basic/transports#custom-transports）：
//   · 有序、完整投递（ordered-complete）→ diy-rpc 的 stream（一个 streamId 上的 data 帧严格保序）
//   · RunAgentInput 先于任何事件送达             → `call` 帧的 params.input.run
//   · 可区分「干净终止」与「截断」               → `end` 帧（干净）/ 连接断或没有终态事件（截断）
//   · 入站被拒有独立错误路径（RUN_STARTED 之前） → `end` 帧带 error（code=INVALID_ARGUMENT），此时无任何 data 帧
//   · 取消：diy-rpc 有 `cancel` 帧              → 客户端取消 = 流被截断（无 outcome，不伪造 RUN_FINISHED）；
//     「正常取消一轮」走命令通道（forwardedProps.command = run.cancel）→ 流内 RUN_FINISHED(outcome=cancelled)
//
// 规范还说：JSON 自定义传输**应当**一帧一个事件对象（不要另造事件信封）—— 这里的「帧」就是 diy-rpc
// 的 `data` 帧，它的 value **就是**那条 AG-UI 事件对象（与 SSE 帧里的 JSON 一模一样）；
// diy-rpc 的 call/data/end/cancel 只是传输机械，不是事件信封。
//
// 方法（挂载前缀由宿主给，demo 是 `agui`）：
//   `agui.run`      serverStream：input `{ run: RunAgentInput }` → 0..n 条 AG-UI 事件（每 data 帧一条）
//   `agui.snapshot` unary：`{ threadId }` → AgentSnapshot + `aguiSeq`（**diy 扩展**：AG-UI 1.0 不定义历史/快照）
//   `agui.replay`   serverStream：`{ threadId, fromSeq? }` → 重放 seq > fromSeq 的事件（**diy 扩展**：断线补洞）
//   `agui.capabilities` unary：`{}` → 能力声明（diy 扩展目录：方法 / forwardedProps 键 / CUSTOM diy.* / 命令 / 未支持项）
//
// seq / 重放（u17）：每条 `agui.run` 输出的事件都带**按线程递增的 `metadata.diy.seq`**，最近事件留在
// 进程内账本里（`./log`，有界 LRU）——协议本身不保证重连/重放（dev.to 踩坑 #1），补洞靠
// `agui.snapshot.aguiSeq` 对账 + `agui.replay` 续。
// 注意：`agui.replay` **不是一条 run 流**（diy 扩展）：它可能从消息中间开始（第一条不保证是 RUN_STARTED）；
// 账本被 LRU 淘汰掉时 `agui.snapshot.aguiSeq` 会归 0（此时以快照的全量 items 为准）。
//
// 与 /agui（HTTP+SSE）共用 `./run` 的同一份命令映射与投影（见 `./run.ts`）。

import { RpcError, RpcSchema, type ServerBinding } from '@diy-agent/rpc';
import type { AgentRequestContext, AgentRuntime } from '@diy-agent/agent-runtime';
import { z } from 'zod';

import { AGUI_CAPABILITIES } from './capabilities';
import { parseRunAgentInput } from './command';
import { createAguiEventLog, type AguiEventLog } from './log';
import { runAgui } from './run';

import type { AguiEvent } from './agui-types';

/** 线上校验的 RunAgentInput（宽松：只钉住三条必填，其余字段透传；深校验在 parseRunAgentInput） */
const RunAgentInputSchema = z.looseObject({
    threadId: z.string().min(1),
    runId: z.string().min(1),
    messages: z.array(z.unknown()),
});

export const aguiWsApi = RpcSchema.group({
    children: {
        run: RpcSchema.serverStream({
            desc: 'AG-UI over WS：送一条 RunAgentInput，按序收 AG-UI 事件（每个 data 帧是一条事件对象）',
            input: { run: RunAgentInputSchema },
            output: z.unknown(),
        }),
        snapshot: RpcSchema.unary({
            desc: '线程快照（diy 扩展：AG-UI 1.0 不定义历史/持久化；首屏 / 重连补洞用；带 aguiSeq 对账）',
            input: { threadId: z.string().min(1) },
            output: z.unknown(),
        }),
        replay: RpcSchema.serverStream({
            desc: '重放某线程的 AG-UI 事件（diy 扩展：seq > fromSeq；断线后补洞用）',
            input: { threadId: z.string().min(1), fromSeq: z.number().int().nonnegative().optional() },
            output: z.unknown(),
        }),
        capabilities: RpcSchema.unary({
            desc: 'AG-UI 能力声明（diy 扩展目录：方法 / forwardedProps 键 / CUSTOM diy.* / 命令通道 / 未支持项）',
            input: {},
            output: z.unknown(),
        }),
    },
});

export interface AguiWsOptions {
    runtime: AgentRuntime;
    /** 时间戳来源（测试可注入；缺省 Date.now） */
    now?: () => number;
    /** 每条命令附带的宿主上下文（鉴权由宿主在挂载前做；这里透传给 runtime） */
    contextOf?: (connectionContext?: AgentRequestContext) => AgentRequestContext | undefined;
    /** 事件账本（seq + 重放；缺省每个 handlers 实例一份新的内存账本；测试/多实例可注入） */
    log?: AguiEventLog;
}

export interface AguiWsRunHandlerOptions {
    input: { run: Record<string, unknown> };
    signal: AbortSignal;
    /** 宿主透传的请求上下文（可选） */
    context?: AgentRequestContext;
}

/** aguiWsApi 的服务端 handlers（形状与 api 树同构） */
export function createAguiWsHandlers(options: AguiWsOptions): {
    run: (opts: AguiWsRunHandlerOptions) => AsyncGenerator<AguiEvent>;
    snapshot: (opts: { input: { threadId: string } }) => Promise<unknown>;
    replay: (opts: { input: { threadId: string; fromSeq?: number } }) => AsyncGenerator<AguiEvent>;
    capabilities: () => Promise<unknown>;
} {
    const now = options.now ?? (() => Date.now());
    const log = options.log ?? createAguiEventLog();
    return {
        run: async function* ({ input, signal, context }) {
            // 入站坏输入：在 RUN_STARTED 之前拒掉（error 帧带 INVALID_ARGUMENT；不开事件流）
            const parsed = parseRunAgentInput(input.run);
            if (!parsed.ok) throw new RpcError('INVALID_ARGUMENT', parsed.error);
            const ctx = options.contextOf === undefined ? context : options.contextOf(context);
            // 每个输出事件过账本：编 seq（metadata.diy.seq）并留一份给重放
            for await (const event of runAgui({
                runtime: options.runtime,
                input: parsed.input,
                now,
                signal,
                ...(ctx === undefined ? {} : { context: ctx }),
            })) {
                yield log.append(parsed.input.threadId, event);
            }
        },
        snapshot: async ({ input }) => {
            const snapshot = await options.runtime.snapshot(input.threadId);
            // aguiSeq：该线程最新事件 seq（客户端拿它对账：先 snapshot 修全量，再从 aguiSeq 之后 replay）
            return { ...snapshot, aguiSeq: log.lastSeq(input.threadId) };
        },
        replay: async function* ({ input }) {
            for (const event of log.since(input.threadId, input.fromSeq ?? 0)) yield event;
        },
        capabilities: async () => AGUI_CAPABILITIES,
    };
}

/** 把 AG-UI 的 WS 绑定挂到一个 diy-rpc 的 ServerBinding 上（前缀缺省 `agui`） */
export function bindAguiWs(server: ServerBinding, options: AguiWsOptions & { prefix?: string }): void {
    const prefix = options.prefix ?? 'agui';
    server.use({ prefix, api: aguiWsApi, handlers: createAguiWsHandlers(options) });
}
