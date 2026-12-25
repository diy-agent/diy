// agent-tools-contracts —— 「房间工具集」的**通用宿主契约**（**纯类型/接口，不放运行时代码**）。
//
// 为什么有这个包（2026-12-20 审计 ①）：通用工具（ask / compress / mount / post_message /
// loop_report / run_code / read_image / skill / delivery）需要的宿主端口类型原本住在
// `@diy-agent/entity-runtime` 的 `tool-host.ts`（diy2 域运行时）里 —— 于是
// `@diy-agent/chat-tools`（通用工具包）只能**依赖域运行时**才能拿到类型，连带把
// `node:sqlite` 拖进每个工具入口。
//
// 分层后的依赖方向：
//   · 工具包（chat-tools）      ──类型──▶ agent-tools-contracts
//   · 域运行时（entity-runtime）──类型──▶ agent-tools-contracts + 域端口（RequirementHost 等）
//   · 装配方（apps/diy2）        ──实现──▶ 两边都填
//
// 边界：**这里只放通用概念**（工具怎么问人 / 怎么压缩 / 怎么挂载 / 怎么跑代码 / 怎么发消息 /
// 怎么建 job …）。域专属端口（`RequirementHost` / `BotsHost` / `ArtifactHost`）留域侧
// （`@diy-agent/entity-runtime` 的 `tool-host.ts`）—— 它们引用域存储 `Store`，放进来就等于把
// 域拖回中立契约。
//
// 运行时零成本：全部是 `import type`，编译期擦除；本包不导出任何运行时值。

import type { AskField, AskOption, AskQuestion, AskRequest, TokenUsage } from '@diy-agent/agent';
import type { AttachmentRef } from '@diy-agent/attachment';
import type { ApiHelpItem, CodeRuntime } from '@diy-agent/code-runtime';
import type { RunRegistry } from '@diy-agent/jobs/node';
import type { RequestDigestSink } from '@diy-agent/model-runtime';
import type { ModelPricing } from '@diy-agent/llm-provider/cost';
import type { ProviderStrategies } from '@diy-agent/llm-provider/strategies';

// ── 提问（ask / ask_cancel）────────────────────────────────────

/** 工具侧的一题（不含 id，缺省由闸门分配 q1/q2…） */
export interface AskQuestionInput {
    id?: string;
    question: string;
    kind?: 'choice' | 'form' | 'text';
    options?: AskOption[];
    fields?: AskField[];
    multiple?: boolean;
    allowFreeform?: boolean;
    note?: string;
    /** 这题是否必须作答，缺省 true */
    required?: boolean;
}

/**
 * 工具侧的提问入参（不含 askId，由闸门分配）。
 *
 * 两种形式都收：批量用 `questions`；只问一件事时可以直接给 `question`（模型少写一层数组，
 * 测试也不必改一圈）。**协议里只有一种形状**（`AskRequest.questions`），这里只是入口的简写。
 */
export type AskInput =
    | {
          questions: AskQuestionInput[];
          /** 整批的背景说明 */
          note?: string;
          toolCallId?: string;
      }
    | (AskQuestionInput & { toolCallId?: string });

/**
 * 提问闸门的**契约**（① 端口搬家：契约里是接口，实现类 `AskGate` 留在 `entity-runtime`）。
 *
 * 工具只用到这两个动作：发出提问（`request`）与撤回自己未结的提问（`withdraw`）。
 * 回答 / 取消 / 恢复等宿主侧动作在 `entity-runtime` 的类上，工具看不到。
 */
export interface AskGate {
    /** 工具一侧调用：把提问推到界面并立刻返回（不等回答）。一题都凑不出来返回 undefined */
    request(input: AskInput, owner?: string): AskRequest | undefined;
    /** 提问者自己撤回未结提问（`ask_cancel`）；返回撤回了几张 */
    withdraw(owner: string, reason?: string): number;
}

/** 供调用方按需要引用（与 `@diy-agent/agent` 同一份协议类型） */
export type { AskQuestion, AskRequest };

// ── 代码执行（run_code）──────────────────────────────────────

export interface RunCodeHost {
    /** 执行引擎（策略位：进程内 vm / worker / 子进程，换实现不改这里） */
    readonly runtime: CodeRuntime;
    /**
     * 强类型 RPC 调用端（`createTypedClient` 的产物）。
     * 不传 = 这条房间不给 RPC 能力，只有纯 JS（仍能算数、拼数据）。
     */
    readonly api?: unknown;
    /** `api` 的物化清单（`api` 是 Proxy，模型无法枚举，只能靠这份） */
    readonly apiHelp?: readonly ApiHelpItem[];
    /** 本工具的缺省超时；组合根传 `DEFAULT_RUN_CODE_TIMEOUT_MS` */
    readonly timeoutMs: number;
    /** 取消（用户点停 / 本轮被中止） */
    readonly signal?: AbortSignal;
}

// ── 读图（read_image）────────────────────────────────────────

export type AdoptImage = (input: {
    bytes: Uint8Array;
    name: string;
    mime: string;
    /** 原图路径；已在 blobs 里的用户附件由 chat 跳过复制，返回 undefined */
    path: string;
}) => Promise<AttachmentRef | undefined>;

export interface VisionReadInput {
    readonly modelKey: string;
    readonly sessionId: string;
    readonly question: string;
    readonly bytes: Uint8Array;
    readonly mime: string;
    readonly filename: string;
    readonly signal?: AbortSignal;
    /** 请求体摘要（u142）：视觉子请求也要进 requests 日志 */
    readonly onRequest?: RequestDigestSink;
}

export interface VisionReadResult {
    readonly text: string;
    readonly usage?: TokenUsage;
    /** 这次视觉调用的耗时（ms）：写进 DB 请求行的 `duration_ms`（执行 / debug 表的「总耗时」） */
    readonly durationMs?: number;
    /** 视觉模型的收尾原因（`stop` / `length` …） */
    readonly finishReason?: string;
}

export interface ReadImageOptions {
    /** 已解析好的视觉模型（全局 visionModel 优先；否则当前 image-capable 模型） */
    readonly modelKey: string;
    /** 算价器（实例注入；组合根 `builtinModelPricing()` / 自建一份） */
    readonly pricing: ModelPricing;
    /** provider 策略表（实例注入；组合根 `builtinProviderStrategies()` / 自建一份） */
    readonly providerStrategies: ProviderStrategies;
    /** provider 会话路由键；与主会话隔离（`<botId>:vision`） */
    readonly sessionId: string;
    /** 把图拷进 blobs，供 UI 显示；失败不阻断读图 */
    readonly adopt?: AdoptImage;
    /** 测试 / 自定义装配注入；缺省走一次无历史的 generateText */
    readonly runVision?: (input: VisionReadInput) => Promise<string>;
    /** 视觉子请求的 usage（并可选带耗时 / 收尾原因）：计入本轮结算 / 花费，也进请求账 */
    readonly onUsage?: (usage: TokenUsage, meta?: { durationMs?: number; finishReason?: string }) => void;
    /** 视觉子请求的请求摘要：进 requests 日志 */
    readonly onRequest?: RequestDigestSink;
}

// ── 跨 bot 发消息（post_message）──────────────────────────────

/** 一个可投的目标 bot（工具描述里要列出来，模型才知道能发给谁） */
export interface BotBrief {
    id: string;
    name: string;
}

/** 工具看到的门面（会话已把「我是谁」绑好了：工具不需要、也不该知道自己的 botId） */
export interface BotPoster {
    /** u11 起宿主可能给异步实现（store 在独立进程）；工具 execute 会 await 它 */
    list(): readonly BotBrief[] | Promise<readonly BotBrief[]>;
    post(input: {
        toBotId: string;
        text: string;
        /** 回复哪条消息（线程关联；委派请审回执用） */
        replyTo?: string;
        /** 委派回执种类（缺省 = review-request 请审；blocked 阻塞 / merged 按授权合入完成） */
        kind?: PostMessageReceiptKind;
        /** 实际复核的产物版本（委派回执带 artifactVersion；host 落回执用） */
        artifactVersion?: number;
    }): Promise<{ ok: true; messageId: string } | { ok: false; error: string }>;
}

/** post_message 的结构化回执种类（委派场景；缺省 = review-request 请审） */
export type PostMessageReceiptKind = 'review-request' | 'blocked' | 'merged';

// ── 压缩（compress）──────────────────────────────────────────

export type CompressOutcome =
    | {
          ok: true;
          /** 折叠了几条 */
          dropped: number;
          before: { entries: number; chars: number };
          after: { entries: number; chars: number };
          keepTurns: number;
          /** 摘要是否写进折叠说明（空串摘要 = false，见 summaryError） */
          summarized: boolean;
          summaryError?: string;
      }
    | { ok: false; reason: string };

/**
 * 宿主回调：房间把「压这个成员 + 落结论卡」包成这个接口，工具只管参数和回执。
 * 不传 = 没有这个工具（而不是给了再失败）。
 */
export interface CompressHost {
    /** 不传 summary = 「摘要」开关关着：只折叠，不生成摘要（不调 LLM） */
    compress(input: { summary?: string; keepTurns?: number }): Promise<CompressOutcome>;
}

// （`step_next` 工具 / NextTurnHost 已于 2026-12-19 退役——模型要排下一轮统一走 `loop_report` + 循环策略）

// ── 单 Agent loop（loop_report）───────────────────────────────

/** `loop_report` 的入参（每轮结束前提交的结构化结果；与 `LoopResult` 同形） */
export interface LoopReportInput {
    status: 'continue' | 'complete' | 'blocked';
    summary: string;
    output?: Record<string, unknown>;
    /** 下一步指令（可选）：逐字作为下一轮的开场指令（由策略决定怎么用） */
    next?: string;
}

/**
 * `loop_report` 的受理回执。
 *
 * `ok:false` = 「本轮不停」（同一轮已经报过 / 当前不在 loop 轮里）：模型还在这一轮、
 * 看得到错误可自己收尾；`ok:true` 时 agent 的 stopWhen 让本轮停在报告这一步。
 */
export type LoopReportOutcome = { ok: true; round: number; left: number } | { ok: false; error: string };

/** 宿主回调：loop_report 受理（在工具 execute 里同步算 policy.next + 落下一轮投递） */
export interface LoopReportHost {
    /** u11 起宿主可能给异步实现（store 在独立进程）；工具 execute 会 await 它 */
    report(input: LoopReportInput): LoopReportOutcome | Promise<LoopReportOutcome>;
}

// ── 后台作业 / 技能 / 挂载（job / skill / mount*）────────────────

export interface ChatJobs {
    readonly registry: RunRegistry;
    /** 本成员的归属串（`<chatId>#<botId>`；与 `jobs.ts::jobOwnerOf` 同源） */
    readonly owner: string;
}

/**
 * 可挂载上下文资源（u17）：bot 工具 `mount` / `unmount` / `mount_list` 的宿主口。
 *
 * 形状与 `@diy-agent/context` 的 `MountLayer` 兼容（结构化子集）：工具包不依赖 context，
 * 只认「能列可挂项 / 挂 / 卸」这三个动作。
 */
export interface MountHost {
    list(): readonly { id: string; namespace: string; key: string; desc?: string; mounted: boolean }[];
    mounted(): readonly string[];
    mount(id: string): { ok: boolean; reason?: string };
    unmount(id: string): { ok: boolean; reason?: string };
}

/** 一条技能（`skill` 工具）：名字 → SKILL.md 正文 + location */
export interface SkillHit {
    readonly name: string;
    readonly desc: string;
    readonly location: string;
    readonly content: string;
}

/** 技能查找（`skill` 工具）：实现（读盘 / 缓存）在 `entity-runtime` 的 `skillLookupOf` */
export interface SkillLookup {
    /** 没这个技能返回 null（调用方给候选清单） */
    find(name: string): SkillHit | null;
    names(): readonly string[];
}

// ── 装配参数（buildChatTools 的入参——**只含通用工具**的宿主口）─────

export interface ChatToolsOptions {
    /** 房间的工作目录（相对路径的解析基准，也是命令的 cwd；**不是**可写范围） */
    cwd: string;
    /** 是否开放 shell；缺省开放 */
    shell?: boolean;
    /**
     * 技能查找（`skill` 工具）：名字 → SKILL.md 正文 + location。
     * 不传 = 没这个工具（模型拿不到技能正文；`vars.skills` 只有技能名 → 一句说明）。
     */
    skills?: SkillLookup;
    /**
     * 可挂载上下文资源（u17）：bot 的 `mount` / `unmount` / `mount_list` 工具。
     * 不传 = 没这三个工具。
     */
    mounts?: MountHost;
    /** bash 的执行预算：单条命令超时（毫秒；0 = 不设超时）。组合根传 `DEFAULT_BASH_TIMEOUT_MS`（300s，与 diy1 同值） */
    bashTimeoutMs: number;
    /** 提问闸门；不传 = 没有 ask 工具 */
    ask?: AskGate;
    /** 提问的归属成员（按成员停止时只取消他家的提问） */
    askOwner?: string;
    /** 后台作业；不传 = bash 没有 `background`、也没有 `job` 工具 */
    jobs?: ChatJobs;
    /**
     * 工具的「活证据」（`bash` 吐出一块输出就调一次，**已节流**、不带内容）：
     * 进度账本用它把 `alive` 置真 —— 对着 12 分钟的长命令，界面才是「有进展 3s前」
     * 而不是一个 5 分钟不动就进 slow 的死秒（2026-12-13）。
     */
    onToolOutput?: (info: { tool: string; toolCallId?: string }) => void;
    /**
     * 工具输出的实时正文块（u10）：`bash` / `pwsh` 吐出的输出内容，**已按调用合并 / 节流**，
     * 字符串是 UTF-8 解码后的文本（可能在一个多字节字符中间切块，解码器会补齐）。
     *
     * 与 `onToolOutput` 的分工：那个只报「还在吐」（心跳，1s 一次、不带内容）；
     * 这个带内容、~150ms 一合并，宿主把它拼进运行中的 tool 条目给界面实时看。
     */
    onToolOutputChunk?: (info: { tool: string; toolCallId?: string; chunk: string }) => void;
    /**
     * 代码执行（`run_code`）；不传 = 没这个工具。
     * 引擎实现由调用方给（进程内 vm / worker / 子进程），本文件只负责把它包成工具。
     */
    code?: RunCodeHost;
    /**
     * `read_image` 的配置；不传 = 不注册这个工具（没有可用视觉模型）。
     *
     * 模型选择在 chat 里完成：全局 `visionModel` 优先，否则当前 image-capable 模型；
     * 两者都没有就不给工具，而不是给一个调用必错的工具。
     */
    readImage?: ReadImageOptions;
    /**
     * 跨 bot 发消息（`post_message`）；不传 = 没这个工具。
     *
     * 为什么由宿主给：一个 bot 只知道自己的会话，不知道「世界上还有哪些 bot」——
     * 那属于实例层（`bots` 表 + 删 bot / 权限）。工具层只负责把意图包成工具。
     */
    postMessage?: BotPoster;
    /**
     * 压缩落盘（`compress` 工具：摘要由模型自己写，这里只执行 + 落结论卡）；不传 = 没这个工具。
     * 由房间按成员绑好（压缩 per bot，宿主知道自己有哪些 session / 怎么 appendItem）。
     */
    compress?: CompressHost;
    /**
     * 单 Agent loop 的结构化结果出口（`loop_report` 工具）；不传 = 没这个工具。
     * 宿主**常驻传入**（工具表不随模式增删，避免工具定义变化触发压缩）；
     * 能不能调用看 context vars 的 `loop.enabled` 开关：关闭时调用返回错误。
     */
    loopReport?: LoopReportHost;
    /**
     * 投递层截断（只改"发给模型的那一份"，execute 的返回值仍是全文）；可返回 Promise。
     *
     * **不只是 bash 的**（2026-11-27 改）：装配完 ToolSet 后统一遍历注入，见 `./delivery.ts`。
     * 以前只传给了 makeShellTool，read / run_code / job 各自另立预算 —— 那正是「大输出顶爆
     * 这一轮」与「被裁两遍」的同一个根因。
     */
    toModelOutput?: (text: string, toolCallId: string) => string | Promise<string>;
}

// 域工具（journal / requirement_* / batch / work_artifact）的宿主口不在本包：
// 它们由 `@diy-agent/work-tools` 装配，宿主端口（RequirementHost / ArtifactHost）住
// `@diy-agent/entity-runtime`。
