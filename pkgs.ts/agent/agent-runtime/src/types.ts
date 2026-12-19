// types.ts —— @diy-agent/agent-runtime 的公开接口类型（服务端 api）。
//
// 与 CopilotKit/AG-UI 的对应：`AgentAdapter` = `AbstractAgent`（`run()` 返回 Observable），
// `AgentStore` = 线程/消息存储端口（不传 = 内存，即安全模式），`createAgentRuntimeHandler`
// = `createCopilotRuntimeHandler`（WHATWG Request/Response，框架无关）。

import type { ToolSet } from 'ai';

import type { ToolsHint } from '@diy-agent/agent';
import type { AgentContextSession } from './context';
import type {
    AgentAuthor,
    AgentCommand,
    AgentEvent,
    AgentItem,
    AgentModelOption,
    AgentModelState,
    AgentContextState,
    AgentSkillContent,
    AgentSkillInfo,
    AgentSkillRef,
    AgentSnapshot,
} from '@diy-agent/agent-protocol';

/** 极简 Observable（AG-UI / CopilotKit 同形状；不引 RxJS，兼容 RxJS 的 subscribe 对象） */
export interface Observable<T> {
    subscribe(observer: {
        next?(value: T): void;
        error?(error: unknown): void;
        complete?(): void;
    }): { unsubscribe(): void };
}

/** 一轮运行的输入（runtime 交给 adapter） */
export interface AgentRunInput {
    /** 本轮 id（runtime 分配；事件里的 runId 用它） */
    runId: string;
    threadId: string;
    /** 触发这一轮的命令（目前只有 `user.message` 会走 `adapter.run`） */
    command: AgentCommand;
    /** 线程已有的时间线条目（由 store 载入；安全模式为空） */
    history: readonly AgentItem[];
    /** 共享状态快照（可选） */
    state?: Record<string, unknown>;
    /** 取消信号（`run.cancel` / 客户端断开 / unsubscribe 都会触发） */
    signal: AbortSignal;
    /** runtime 注入的宿主工具（adapter 可覆盖） */
    tools?: ToolSet;
    /** 当前线程的模型配置（model.set 设过才有；adapter 据此选模型 / reasoningEffort） */
    model?: AgentModelState;
    /** 本轮用户消息里引用的技能（`/skill:<名>`；含正文，adapter 据此注入上下文） */
    skills?: readonly AgentSkillRef[];
    /** 本次请求的宿主上下文（auth(req) 产出 → runtime 透传；定义式 agent 的工具 / workspace / note 按它现算） */
    context?: AgentRequestContext;
}

/**
 * 一次请求的宿主上下文（RFC §5）：`auth(req)` 校验并产出 → handler 传给 `snapshot` / `command`
 * → runtime 传进 `adapter.run(input.context)`。权限判据在 runtime 工具执行处（P2 落地）。
 */
export interface AgentRequestContext {
    userId: string;
    tenantId?: string;
    agentId: string;
    threadId: string;
    permissions?: readonly string[];
    workspaceRoot?: string;
}

/**
 * 一个 agent 的适配器：怎么跑一轮。
 *
 * 契约：`run()` 返回 **cold** Observable —— 订阅才开跑；`unsubscribe` = 取消这一轮。
 * adapter 只发**内容事件**（text.delta / reasoning.delta / tool.call / tool.result / ask /
 * state / notice）；`run.started` / `run.finished` / `run.failed` 与时间线条目由 runtime 统一发。
 */
export interface AgentAdapter {
    readonly id: string;
    /** 这个 agent 在时间线上的身份（runtime 落 assistant 条目时用；缺省 = `{ id, name: id, role: 'bot' }`） */
    readonly author?: AgentAuthor;
    run(input: AgentRunInput): Observable<AgentEvent>;
    /** 可选：取消当前 run（不传 = runtime 靠 unsubscribe 关） */
    cancel?(runId: string): void;
}

/** 技能源（可插拔）：清单 + 按名字取正文 */
export interface AgentSkillProvider {
    list(): readonly AgentSkillInfo[];
    load(name: string): AgentSkillContent | undefined;
}

/**
 * 声明式 agent 定义（RFC §3）：宿主只给配置 + 工具 + 扩展，runtime 把它包成 AgentAdapter。
 * id = 注册表 key（缺省 `default`）；进程级只读声明，不随会话变。
 */
export interface AgentDefinition {
    id: string;
    bot: { id: string; name: string; color?: string; persona: string; modelKey: string };
    /** 工具集，或按请求上下文现算（workspaceRoot 在 ctx 里） */
    tools?: ToolSet | ((ctx: AgentRequestContext) => ToolSet);
    toolsHint?: ToolsHint;
    skills?: AgentSkillProvider;
    /** agent 级工作目录策略（workspace root）：read/write/edit/shell 都从它起算 */
    workspace?: { root: string } | ((ctx: AgentRequestContext) => { root: string });
    /** 线程级结构化上下文（contextSession 工厂）—— 每 thread 一份 */
    contextSession?: (threadId: string) => AgentContextSession | undefined;
    /** 每轮现算的情境说明（自由文本） */
    note?: (ctx: AgentRequestContext) => string;
}

/** 存储端口（可选）：不传 = `createMemoryStore()`（进程内、退即失） */
export interface AgentStore {
    load(threadId: string): Promise<AgentSnapshot>;
    append(threadId: string, items: readonly AgentItem[]): Promise<void>;
    saveState?(threadId: string, state: Record<string, unknown>): Promise<void>;
    /** 整列替换该线程的 items（压缩折叠后写回；不实现 = 不支持压缩） */
    replace?(threadId: string, items: readonly AgentItem[]): Promise<void>;
    delete?(threadId: string): Promise<void>;
}

export interface AgentRuntimeOptions {
    /** 注册的 agent：按 `agentId` 取（缺省 `'default'`）；声明式 AgentDefinition 由 runtime 包成 adapter */
    agents:
        | Record<string, AgentDefinition | AgentAdapter>
        | ((id: string) => AgentDefinition | AgentAdapter | undefined);
    /** 存储端口；缺省 = 内存（安全模式） */
    store?: AgentStore;
    /** 宿主工具（传给每个 adapter 的 `run()`；adapter 可用自己的覆盖） */
    tools?: ToolSet;
    /** 观测钩子（每个事件都会调；可选） */
    hooks?: { onEvent?(threadId: string, event: AgentEvent): void };
    /** 鉴权（可选）：handler 每次请求先调它；抛错 = 拒绝（handler 转成 401/403）；返回 AgentRequestContext = 本次请求上下文 */
    auth?: (req: Request) => Promise<AgentRequestContext | void> | AgentRequestContext | void;
    /** 压缩选项（可选）：triggerTokens = 上一步 context tokens 达到水位时，在 user.message 前自动折叠 */
    compact?: { triggerTokens?: number; keepTurns?: number };
    /** 可选模型目录（宿主注入；数组或函数）。快照里的 model.options 来自它 */
    models?: readonly AgentModelOption[] | (() => readonly AgentModelOption[]);
    /** 可选模型存储（策略实例）；优先于 models / modelStoreConfig */
    modelStore?: import('./model-store').AgentModelStore;
    /** 可选模型存储配置（策略名 + 选项；内置 file / static） */
    modelStoreConfig?: import('./model-store').AgentModelStoreConfig;
    /** 可选线程存储配置（策略名 + 选项；内置 memory / file）。store 传了实例时忽略 */
    storeConfig?: import('./store-strategy').AgentStoreConfig;
    /** 可选技能源（宿主注入；快照 skills / skill.load 命令 / `/skill:<名>` 解析用） */
    skills?: AgentSkillProvider;
    /** 可选结构化上下文快照（vars / mounts）：进快照并在每轮结束后发 context.changed；按 threadId 现算（线程级隔离） */
    context?: (threadId: string) => AgentContextState;
}

/** 提交一条命令的输入 */
export interface AgentCommandInput {
    threadId: string;
    agentId?: string;
    command: AgentCommand;
    /** 本次请求的宿主上下文（auth 产出；无鉴权时缺省） */
    context?: AgentRequestContext;
}

export interface AgentRuntime {
    readonly store: AgentStore;
    readonly auth?: (req: Request) => Promise<AgentRequestContext | void> | AgentRequestContext | void;
    /** 读快照（含 `running` 事实） */
    snapshot(threadId: string, context?: AgentRequestContext): Promise<AgentSnapshot>;
    /** 提交命令 → 事件流（cold Observable：订阅才跑） */
    command(input: AgentCommandInput): Observable<AgentEvent>;
}
