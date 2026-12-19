// @diy-agent/agent-client —— agent 轻量化组件的传输 api。
//
// `AgentClient` 是客户端契约（与 diy2 的 `ChatClient` 同形但只留通用最小集）：
//   · `snapshot(threadId)`  拉快照（首屏 / 重连 / 重放）
//   · `post(input, onEvent)` 提交命令；事件经 onEvent 回推（受理即返，不挂到轮结束）
//   · `watch?` / `cancel?`   可选：常驻订阅 / 取消当前轮
//
// 缺省实现是 HTTP + NDJSON（`createHttpClient`，对齐 agent-runtime 的 handler，AG-UI 风）；
// 别的传输（diy2 的 diy-rpc）实现同一个接口即可，上层（agent-ui / 应用）不换。
// `createMockClient` 是内存实现（测试 / demo，不需要服务端）。

import {
    decodeNdjson,
    type AgentAttachmentRef,
    type AgentCommand,
    type AgentCommandRequest,
    type AgentEvent,
    type AgentItem,
    type AgentSnapshot,
} from '@diy-agent/agent-protocol';

export interface AgentPostInput {
    threadId: string;
    agentId?: string;
    command: AgentCommand;
}

export interface AgentClient {
    /** 拉快照（首屏 / 重载 / 重放） */
    snapshot(threadId: string): Promise<AgentSnapshot>;
    /**
     * 提交命令；事件经 onEvent 回推。`signal` 取消只影响本地这次请求（不影响服务端的运行）。
     * 语义是**受理即返**：返回不等于「这一轮说完了」—— 别实现成挂到整轮结束。
     */
    post(input: AgentPostInput, onEvent: (event: AgentEvent) => void, signal?: AbortSignal): Promise<void>;
    /** 可选：常驻订阅（后台回复 / ask / notice 都能实时看到）；返回取消订阅 */
    watch?(threadId: string, onEvent: (event: AgentEvent) => void): () => void;
    /** 可选：取消当前轮（等价于 post run.cancel） */
    cancel?(threadId: string): Promise<void>;
    /**
     * 可选：把一份字节传进附件库（粘贴 / 拖拽 / 选图），拿回 ref。
     * 缺这个方法 = 后端不支持附件（界面据此禁用入口，而不是贴完图才发现发不出去）。
     */
    putAttachment?(input: {
        bytes: Uint8Array;
        name?: string;
        mime?: string;
        source?: 'paste' | 'drop' | 'pick' | 'tool';
    }): Promise<AgentAttachmentRef>;
    /** 可选：取回附件内容（展示缩略图 / 原图） */
    readAttachment?(ref: AgentAttachmentRef): Promise<{ base64: string; mime: string }>;
}

export interface HttpClientOptions {
    /** runtime 的 basePath 对应地址（如 `/api/agent` 或 `http://localhost:1234/api/agent`） */
    baseUrl: string;
    /** 测试注入 fetch（缺省全局 fetch） */
    fetch?: typeof globalThis.fetch;
}

export function createHttpClient(options: HttpClientOptions): AgentClient {
    const fetchImpl = options.fetch ?? globalThis.fetch;
    const base = options.baseUrl.replace(/\/+$/, '');

    const post: AgentClient['post'] = async (input, onEvent, signal) => {
        const body: AgentCommandRequest = {
            threadId: input.threadId,
            ...(input.agentId === undefined ? {} : { agentId: input.agentId }),
            command: input.command,
        };
        const response = await fetchImpl(`${base}/command`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
            ...(signal === undefined ? {} : { signal }),
        });
        if (!response.ok) throw new Error(`command 失败：HTTP ${String(response.status)}`);
        if (response.body === null) throw new Error('command 响应没有流 body');
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        /** 最近一个带 runId 的事件（流中途断掉时拿来合成 run.failed，让前端清掉 running） */
        let lastRunId = '';
        const dispatch = (event: AgentEvent): void => {
            if ('runId' in event && typeof event.runId === 'string' && event.runId !== '') lastRunId = event.runId;
            onEvent(event);
        };
        const flush = (): void => {
            let index = buffer.indexOf('\n');
            while (index >= 0) {
                const line = buffer.slice(0, index);
                buffer = buffer.slice(index + 1);
                const event = decodeNdjson(line);
                if (event !== undefined) dispatch(event);
                index = buffer.indexOf('\n');
            }
        };
        const pump = async (): Promise<void> => {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                flush();
            }
            buffer += decoder.decode();
            flush();
            if (buffer.trim() !== '') {
                const event = decodeNdjson(buffer);
                if (event !== undefined) dispatch(event);
            }
        };
        // `user.message` 起的是**一整轮 run**（HTTP 响应的 NDJSON 流要等轮结束才 close）：
        // 契约是「受理即返」（见 AgentClient.post）—— 头到了就算受理，流在后台继续喂 onEvent；
        // 否则调用方（输入框发送→清草稿）要等模型跑完才 resolve。
        if (input.command.type === 'user.message') {
            void pump().catch((error: unknown) => {
                if (signal?.aborted === true) return;
                // 流中途断了（连接断开 / 服务端崩）：补一条 run.failed，否则前端 running / 状态行永远清不掉
                console.error('[agent-client] command stream failed:', error);
                onEvent({
                    type: 'run.failed',
                    runId: lastRunId,
                    message: error instanceof Error ? error.message : String(error),
                });
            });
            return;
        }
        // 其余命令（compact / model.set / ask.answer…）本身就是短请求：等流收完才 resolve
        // （调用方随后会拉 snapshot，等完成再拉才不会拿到压缩前的旧快照）。
        await pump();
    };

    return {
        async snapshot(threadId: string): Promise<AgentSnapshot> {
            const response = await fetchImpl(`${base}/snapshot?threadId=${encodeURIComponent(threadId)}`);
            if (!response.ok) throw new Error(`snapshot 失败：HTTP ${String(response.status)}`);
            return (await response.json()) as AgentSnapshot;
        },
        post,
        async cancel(threadId: string): Promise<void> {
            await post({ threadId, command: { type: 'run.cancel' } }, () => {});
        },
    };
}

export interface MockClientOptions {
    /** 回什么（缺省 `收到：<text>`）；传了 text 返回 string */
    reply?: (text: string) => string;
    /** 事件之间等几毫秒（测试可压成 0） */
    delayMs?: number;
}

/** 内存 mock：不需要服务端（测试 / demo）。状态按 threadId 存；post 走同一条事件形状 */
export function createMockClient(options: MockClientOptions = {}): AgentClient {
    const replyOf = options.reply ?? ((text: string): string => `收到：${text}`);
    const delay = options.delayMs ?? 0;
    const threads = new Map<string, { items: AgentItem[]; seq: number; running: boolean }>();
    const threadOf = (threadId: string) => {
        let thread = threads.get(threadId);
        if (thread === undefined) {
            thread = { items: [], seq: 0, running: false };
            threads.set(threadId, thread);
        }
        return thread;
    };
    const pushItem = (threadId: string, item: Omit<AgentItem, 'seq'>): AgentItem => {
        const thread = threadOf(threadId);
        thread.seq += 1;
        const saved: AgentItem = { ...item, seq: thread.seq };
        thread.items.push(saved);
        return saved;
    };
    const wait = (): Promise<void> => (delay <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, delay)));

    const post: AgentClient['post'] = async (input, onEvent): Promise<void> => {
            const command = input.command;
            if (command.type === 'run.cancel') {
                threadOf(input.threadId).running = false;
                onEvent({ type: 'notice', kind: 'cancelled', text: '已请求取消当前轮' });
                return;
            }
            if (command.type === 'state.patch') {
                onEvent({ type: 'state', state: command.patch });
                return;
            }
            if (command.type !== 'user.message') return;

            const runId = `run-${String(Date.now())}`;
            const thread = threadOf(input.threadId);
            thread.running = true;
            const userItem = pushItem(input.threadId, {
                id: `u-${runId}`,
                at: Date.now(),
                type: 'chat',
                author: { id: 'human:me', name: '我', role: 'human' },
                status: 'done',
                text: command.text,
            });
            onEvent({ type: 'item', item: userItem });
            onEvent({ type: 'run.started', runId, at: Date.now() });

            const text = replyOf(command.text);
            await wait();
            onEvent({ type: 'text.delta', runId, delta: text });
            await wait();
            const botItem = pushItem(input.threadId, {
                id: `b-${runId}`,
                at: Date.now(),
                type: 'chat',
                author: { id: 'demo', name: '演示助手', role: 'bot' },
                status: 'done',
                text,
            });
            thread.running = false;
            onEvent({ type: 'item', item: botItem });
            onEvent({ type: 'run.finished', runId, reason: 'done' });
    };

    return {
        async snapshot(threadId: string): Promise<AgentSnapshot> {
            const thread = threadOf(threadId);
            return { threadId, seq: thread.seq, items: [...thread.items], running: thread.running };
        },
        post,
        async cancel(threadId: string): Promise<void> {
            await post({ threadId, command: { type: 'run.cancel' } }, () => {});
        },
    };
}
