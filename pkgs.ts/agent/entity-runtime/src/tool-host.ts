// tool-host.ts —— 「房间工具集」的宿主契约（**只有类型**）。
//
// 为什么在核心：`BotRuntimeDeps.buildTools` 的签名要用 `ChatToolsOptions`，而核心
// **不 import 工具包的实现**。把这些类型留在 `@diy-agent/chat-tools` 会让核心与工具包
// 互相依赖（type-only 循环）；放这里之后依赖只剩一个方向：工具包 → 核心。
//
// 运行时零成本：工具包的 `buildChatTools(options)` 接收它，装配方（apps/diy2）填它。

import type { AttachmentRef } from '@diy-agent/attachment';
import type { ApiHelpItem, CodeRuntime } from '@diy-agent/code-runtime';
import type { RunRegistry } from '@diy-agent/jobs/node';
import type { RequestDigestSink } from '@diy-agent/model-runtime';

import type { AskGate } from './ask';
import type { TokenUsage } from '@diy-agent/agent';
import type { JournalKind, Store, RequirementRecord } from './db';
import type { SkillLookup } from './skill-lookup';
import type { RemindMode } from './requirements-remind';

// ── 需求账本（requirement_*）────────────────────────────────────────

export interface RequirementHost {
    store: Store;
    /** 这个房间对应的任务 id；requirement 都挂它 */
    taskId: string;
    /**
     * C 档提醒（`requirements-remind.ts`）：把「这句话里如果有新需求就先落一条」写进 `requirement_upsert`
     * 的描述。不传 = 不提醒（实验里的 `off` / `a` / `b` 档）。
     */
    remind?: RemindMode;
    /**
     * 这条需求来自哪句人话（**宿主盖章**）。模型根本看不到 message id，让它填只会编错 ——
     * 所以由房间在「本轮触发消息」上取，`requirement_upsert` 落库时自动带上。
     */
    sourceOf?: () => string | undefined;
}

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
    /** 本工具的缺省超时；不传 = `DEFAULT_RUN_CODE_TIMEOUT_MS` */
    readonly timeoutMs?: number;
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

/** 宿主侧的门面：列 bot + 把一条消息投进指定 bot 的会话 */
export interface BotsHost {
    /** 现在可投的 bot（`excludeBotId` = 自己，不列免得发给自己） */
    list(excludeBotId?: string): readonly BotBrief[];
    /**
     * 以 `fromBotId` 的身份往 `toBotId` 投一条。
     * 失败要给人话（bot 不在 / 已删 / 不接受外来消息），不要返回 undefined。
     */
    post(input: {
        fromBotId: string;
        toBotId: string;
        text: string;
    }): Promise<{ ok: true; itemId: string } | { ok: false; error: string }>;
}

/** 工具看到的门面（会话已把「我是谁」绑好了：工具不需要、也不该知道自己的 botId） */
export interface BotPoster {
    list(): readonly BotBrief[];
    post(input: { toBotId: string; text: string }): Promise<{ ok: true; itemId: string } | { ok: false; error: string }>;
}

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

// ── 下一轮（step_next）────────────────────────────────────────

/**
 * `step_next` 的受理回执。
 *
 * `ok:false` 不是「出错了」而是「这一轮**不停**」：agent 的 stopWhen 只认 `ok:true`，
 * 所以拒绝时模型还在这一轮里，看得到这句话、自己决定收尾还是汇报（每轮一次 / 达上限
 * 都走这条）。
 */
export type NextTurnOutcome =
    | {
          ok: true;
          itemId: string;
          /** 这是这条连续链的第几轮（1 起）：模型据此知道自己是第几次自动推进 */
          n: number;
          /** 本轮之后还剩几次自动推进额度（到 0 后下一次会被拒） */
          left: number;
      }
    | { ok: false; error: string };

/**
 * 宿主回调：把「下一轮做什么」排进这个成员自己的队列（当前轮结束后自动再激活一轮）。
 * 不传 = 没有 `step_next` 工具。
 *
 * **必须同步受理**：下一轮要等当前轮跑完才开，调用方（工具 execute）只拿回执、不等下一轮跑完 ——
 * 若这里 `await` 下一轮的 promise 就成了死锁（当前轮等工具返回、下一轮等当前轮结束）。
 */
export interface NextTurnHost {
    schedule(input: { instruction: string; note?: string }): NextTurnOutcome;
}

// ── 单 Agent loop（loop_report）───────────────────────────────

/** `loop_report` 的入参（每轮结束前提交的结构化结果；与 `LoopResult` 同形） */
export interface LoopReportInput {
    status: 'continue' | 'blocked';
    summary: string;
    output?: Record<string, unknown>;
}

/**
 * `loop_report` 的受理回执。
 *
 * `ok:false` = 「本轮不停」（同一轮已经报过 / 当前不在 loop 轮里）：模型还在这一轮、
 * 看得到错误可自己收尾；`ok:true` 时 agent 的 stopWhen 让本轮停在报告这一步。
 */
export type LoopReportOutcome =
    | { ok: true; round: number; left: number }
    | { ok: false; error: string };

/** 宿主回调：loop_report 受理（在工具 execute 里同步算 policy.next + 落下一轮投递） */
export interface LoopReportHost {
    report(input: LoopReportInput): LoopReportOutcome;
}

// ── 装配参数（buildChatTools 的入参）──────────────────────────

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
    /** bash 的执行预算：单条命令超时（毫秒；0 = 不设超时）。不传 = `DEFAULT_BASH_TIMEOUT_MS`（300s，与 diy1 同值） */
    bashTimeoutMs?: number;
    /** 提问闸门；不传 = 没有 ask 工具 */
    ask?: AskGate;
    /** 提问的归属成员（按成员停止时只取消他家的提问） */
    askOwner?: string;
    /** 任务日志写入口；不传 = 没有 journal 工具 */
    onJournal?: (input: { kind: JournalKind; text: string }) => void;
    /**
     * 任务的需求账本树（读写）；不传 = 没有 `requirement_*` 工具。
     * 非 task 房间不该传：requirement 是 task 私有的，没有任务就没有图。
     */
    requirements?: RequirementHost;
    /** 后台作业；不传 = bash 没有 `background`、也没有 `job` 工具 */
    jobs?: ChatJobs;
    /**
     * 工具的「活证据」（`bash` 吐出一块输出就调一次，**已节流**、不带内容）：
     * 进度账本用它把 `alive` 置真 —— 对着 12 分钟的长命令，界面才是「有进展 3s前」
     * 而不是一个 5 分钟不动就进 slow 的死秒（2026-12-13）。
     */
    onToolOutput?: (info: { tool: string; toolCallId?: string }) => void;
    /**
     * 产物清单的显式维护（`work_artifact` 工具：attach / update / drop）；不传 = 没这个工具。
     * 自动捕获在 `db.appendItem` 里，这条是「用户要求改/挂」时的结构化出口。
     */
    artifacts?: { store: Store; chatId: string };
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
     * 安排下一轮（`step_next` 工具：一轮做一件事，做完自己排下一轮）；不传 = 没这个工具。
     * 由房间按成员绑好（受理判据 + notice + 投递都在宿主那一侧）。
     */
    nextTurn?: NextTurnHost;
    /**
     * 单 Agent loop 的结构化结果出口（`loop_report` 工具）；不传 = 没这个工具。
     * 只在 loop 轮里由宿主传入（普通对话不该看到它）。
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
