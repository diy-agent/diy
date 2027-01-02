// session-journal.ts —— 会话的**增量日志**（append-only），补齐「轮末才拍快照」的持久化缺口。
//
// 背景（2026-11-29 实证）：`saveSession` 只在一轮**收尾**时写整份快照。turn 跑到一半
// 进程被杀（重启 / 崩溃），这一轮自己的 assistant / tool 条目全在内存 `pending` 里，
// 磁盘上还是上一轮的快照 —— 模型重启后完全不记得自己刚起过什么。
// 参考 dsh / opencode / diy1(pi) 的共同做法：**每条一产生就追加落盘**，恢复时读回并
// 给未闭合的轮次补「结局未知」的工具结果。
//
// 本文件只负责物理日志（读 / 追加 / 重写检查点），不认识 TurnEngine：
//   · `checkpoint`  = 整份快照（轮末 / 首次迁移写一条，文件被原子重写）
//   · `turn.start`  = 一轮开始（之后崩溃 = 这一轮没闭合）
//   · `append`      = 本轮新增的条目（用户消息、每步 assistant / tool）
//
// 崩溃语义：
//   · 已追加的完整行全部保留；最后一行写了一半 ⇒ 读时丢弃（下一次写前补换行）
//   · `turn.start` 之后没有 `checkpoint` ⇒ 这一轮未闭合：
//     给「有 tool-call 没有 tool-result」的调用补一条 `error-text` 结果（结局未知，
//     不自动重试），然后写一份修复后的 checkpoint。
//
// 为什么用同步 IO：写点在同一事件循环 tick 内（一次一条），sync append 的代价是一次
// 小文件写；换成异步队列就得自己实现「顺序 / 失败回滚 / 退出前 flush」。参考实现
// （pi 的 `appendFileSync`）也选了同步。entity-runtime 不在 check-sync-io 的扫描面内。

import {
    appendFileSync,
    closeSync,
    existsSync,
    mkdirSync,
    openSync,
    readdirSync,
    readFileSync,
    readSync,
    renameSync,
    rmSync,
    statSync,
    truncateSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { DbWriter } from '@diy-agent/sqlite';

import { localISOString } from '@diy-agent/time';
import type { DeltaSnapshot, PresentationStrategy } from '@diy-agent/context';

import type { TranscriptEntry, TokenUsage } from './compaction';
import type { PersistedRequestBodyDigest, RequestBreakVerdict } from './request-digest';
import { repairDanglingToolCalls, toolCallsOf } from './journal-repair';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';

/** 日志句柄：业务包只碰 OTel 接口（装配层装了 provider 才落地：jsonl + 终端行 + OTLP） */
const journalLog = logs.getLogger('agent:session-journal');

// 纯修复函数已挪到 `journal-repair.ts`（不碰 node:fs，turn-engine 可直接 import）——
// 这里原样 re-export，`@diy-agent/agent/session-journal` 的对外形状不变。
export { repairDanglingToolCalls } from './journal-repair';

/** 一次换段（换段 = 前缀合法地变了）的语义记录 —— 成本归因据此区分「已发现的换段」与「未发现的破坏」 */
export type SegmentResetKind =
    | 'compact'
    | 'uncontrolled-change'
    | 'help-changed'
    | 'strategy-changed'
    | 'model-changed'
    | 'reset';

export interface SegmentResetRecord {
    readonly at: number;
    readonly kind: SegmentResetKind;
    /** 复述（如 tools / help 变 / 策略 from→to / 压缩 origin） */
    readonly detail?: string;
}

/**
 * 会话级上下文快照（落 `agent_session_state.context_state`，重启后原样恢复）。
 *
 * · `system`：上次真发的 system 信封（按呈现策略渲染；可能为空串 —— 策略 `all-in-first-user`）；
 * · `initialUser`：呈现策略要求的段首首条 user 消息（无 = null）；
 * · `snapshot`：模型上次看过的变量树（user 增量比较的 cursor；离开期间的变化靠它补成增量）；
 * · `toolsHash`：上次真发的 tools 定义指纹 —— tools 是 AI SDK 拼进请求前缀的**不可控内容**，
 *   变了必须识别并触发自动压缩换段；
 * · `presentation` / `helpSig`：呈现策略 + help 指纹（重启复用判据）；
 * · `resets`：最近的换段记录（成本归因 known-reset）；
 * · `requestDigest`：上一条**真正发出去的**整请求摘要（u9，`request-digest.ts`）—— 下次请求前
 *   拿它一次性比对（纯追加 / 破在哪），不再分散存 tools / help / 静态头几套指纹。
 */
export interface PersistedContextState {
    readonly system: string;
    readonly snapshot: DeltaSnapshot;
    readonly toolsHash?: string;
    /** 逐工具摘要（工具名 → 定义指纹）：失配时算「哪个工具变了」（诊断用；不参与判据） */
    readonly toolsDigest?: Record<string, string>;
    /** 呈现策略 + help 指纹 + 段首首条 user 消息（新策略 / 重启复用判据） */
    readonly presentation?: PresentationStrategy;
    readonly helpSig?: string;
    readonly initialUser?: string | null;
    /** 最近的换段记录（append-only，上限由写侧控；成本归因 known-reset 靠它） */
    readonly resets?: readonly SegmentResetRecord[];
    /** 上一条真正发出去的整请求摘要（每会话一份，u9） */
    readonly requestDigest?: PersistedRequestBodyDigest;
    /**
     * 最近一次请求（准备发时）用的**有效模型身份**（u32：有效模型键 + 推理强度）：
     * 下次开轮时跟当前有效身份比，变了 → 强制 0 轮压缩换段（原因/ source 标 `model-changed`）。
     */
    readonly sentModelSig?: string;
}

/** 日志里的一行。判别键 = `type`。 */
export type JournalRecord =
    | {
          type: 'checkpoint';
          at: string;
          turn: number;
          collapsed: number;
          /**
           * 已读水位，**按房间分开**（2026-12-09）。
           *
           * 以前是单个数字 `logSeq`：一个 bot 挂三个房时，一个数记不下「各房读到哪」，
           * 于是水位越过去就把别的房的消息永久判成「读过」—— 人说的话整句进不了上下文。
           */
          logSeqs: Record<string, number>;
          usage?: TokenUsage;
          /** 最后一个**已收尾**的 turnId：恢复时据此跳过「已跑完但投递没标 done」的重投 */
          closedTurnId?: string;
          entries: TranscriptEntry[];
      }
    | { type: 'turn.start'; at: string; turn: number; turnId: string }
    | { type: 'tool.start'; at: string; turn: number; toolCallId: string; toolName: string; input: unknown }
    /** 过程事件：只留档（回放跳过），见 `JournalStep` */
    | { type: 'step'; at: string; turn: number; turnId: string; step: string; text?: string }
    | { type: 'append'; at: string; entries: TranscriptEntry[] }
    /**
     * 一次模型请求的三段摘要（u142）—— **历史记录，只读**（2026-12-11 起不再写入）。
     *
     * 为什么留着解析：老数据里还有它，读端（`inspect` / 迁移）要能读；
     * 但它**不在 SIDECAR_TYPES 里**，所以下一次 `commit()` 重写时会被清掉。
     * 新数据只走 OTel span（`llm-content.ts`），不再进会话日志 —— 这里曾占日志体积 99%。
     */
    | {
          type: 'request';
          at: string;
          turn: number;
          turnId: string;
          segments: unknown;
          bytes: number;
          modelKey?: string;
          /** 本地全文副本（u50，历史字段）：老数据里可能有，新数据不再写入。 */
          fullText?: unknown;
      }
    /**
     * **一次模型请求**的真实用量与当场算出的金额（请求级计费事实）。
     *
     * 为什么按请求记而不是只靠轮末结算（2026-12-08 用户报）：
     *   · 轮末才结算 ⇒ 进程中途死掉，这一轮已经花掉的 token 一个数都不剩；
     *   · 轮末才结算 ⇒ 以失败收尾的轮拿不到收尾代码里的 usage，结算行是空的（0 / —）；
     *   · 轮末才结算 ⇒ 会话里没法在轮次跑完前显示花费，只能干等。
     * 每步一落（同步 append、且进 SIDECAR_TYPES 不会被 commit 重写丢掉）三样一起解决：
     * 恢复时能求和，失败轮有数，实时有推送。轮末的结算行退化成「这些记录的投影」。
     */
    | ({ type: 'usage' } & JournalUsageRecord)
    /**
     * 一次压缩（**会话级**：这份日志就是 `<房间>__<bot>` 这一条会话的）。
     *
     * 为什么记在这里而不是房间的 `events` 表：压缩只与「这个 bot 的这段会话」相关，
     * 房间可能有多个 bot、各自压各自的；日志本身已经按 (chat, bot) 分文件，且
     * `commit()` 的语义本来就是「收尾 / 压缩 / 迁移」，压缩后紧接着一条 checkpoint
     * 会把新的 `collapsed` 带上 —— 两条记录并排，才看得出「压了多少、摘要成没成」。
     * 对照 diy1：它也是会话级账（`<会话目录>/compaction.json` + `compact.jsonl`），
     * 不是为了按房间查。
     */
    | ({ type: 'compact' } & CompactJournalDetail);

/** `compact` 记录的内容（不含 type；字段与 `CompactEvent` 对齐但去掉摘要全文） */
export interface CompactJournalDetail {
    at: string;
    turn: number;
    turnId: string;
    strategy: string;
    dropped: number;
    before: { entries: number; chars: number };
    after: { entries: number; chars: number };
    durationMs: number;
    /** 这次是否新生成摘要（沿用旧摘要 / 失败都是 false） */
    summarized: boolean;
    /** 摘要字符数（**不存全文**：全文在 checkpoint 的首条 note 里，避免两份真源） */
    summaryChars?: number;
    /** 摘要没成的原因（压缩本身仍生效） */
    summaryError?: string;
    /** 摘要调用自己的用量（压缩本身的损耗） */
    summaryUsage?: TokenUsage;
    budget?: { keepTurns: number };
    /**
     * 位置（见 `compaction.ts::CompactPosition`）。三个都可缺省 —— 条目可能没有 `seq` / `turn`。
     * 有了它，一条账才能回答「**哪几轮没了**」，而不只是「丢了多少条」。
     */
    retainedFromSeq?: number;
    turnFrom?: number;
    turnTo?: number;
    /** 谁发起的：`auto` = 自动触发（水位 / 缓存 / 换段 / 超窗）；`manual` = 面板 / compress 工具 */
    origin?: 'auto' | 'manual';
    /** 自动压缩的原因（给人看的一句话） */
    reason?: string;
    /** 触发这次压缩的模块名（如 `turn-engine` / `context-guard`） */
    source?: string;
    /**
     * 被这次压缩**关闭的上下文段**的标识。
     *
     * 批 12 的 `agent_thread_contexts` 还没落地，现阶段由压缩侧代发（`ctx-…`）；
     * 结算行（`agent_context_compactions.context_id`）与 span 属性 `diy.compact.context_id`
     * 共用同一个值，两边据此对号。
     */
    contextId?: string;
}

/** 从日志还原出来的快照（加载单位；旧 `SessionSnapshot` 已随 `session_state` 退役）。 */
export interface JournalSnapshot {
    turn: number;
    collapsed: number;
    entries: TranscriptEntry[];
    usage?: TokenUsage;
    /** 已读水位，按房间分开（`chatId → 该房读到哪`；2026-12-09 从单个 `logSeq` 改来） */
    logSeqs: Record<string, number>;
    /** 最后一个已收尾的 turnId（见 checkpoint 注释） */
    closedTurnId?: string;
    /**
     * **没有走到 checkpoint 的那一轮**已经花掉的量（从 `usage` 记录求和）。
     * 恢复侧靠它给中断轮补一条结算行 —— 否则崩溃的轮在花费统计里等于免费。
     */
    openTurnUsage?: TurnUsageTotal;
}

/** 一次请求的用量与金额（journal `usage` 记录的正身） */
export interface JournalUsageRecord {
    /** 记录时刻（写端 `usage()` 自己补；调用方不用给） */
    at?: string;
    turn: number;
    turnId: string;
    /** 本轮内的步序号（0 起） */
    step: number;
    /** 这一步实际用的模型（视觉子请求与主模型可能不同） */
    modelKey: string;
    usage: TokenUsage;
    /** 按当时的价目算出的金额（USD）；模型没价目 ⇒ 不带，**不写 0** */
    cost?: number;
    /** 缺省 = 主请求；`vision` = read_image 这类子请求；`summary` = 压缩摘要调用 */
    kind?: 'vision' | 'summary';
    /** 推理 token（`outputTokens` 的子集；上游报了才有） */
    reasoningTokens?: number;
    /** 总量 token（上游报的 total_tokens；没报时由上层 input+output 补） */
    totalTokens?: number;
    /** 上游原始 usage JSON（审计 / 以后补字段用；原样存） */
    usageRaw?: unknown;
    /** provider 返回的响应 id（对账用；上游给了才有） */
    responseId?: string;
    /** 首 token 延迟（ms；ttfb，上游/计时器给了才有） */
    ttftMs?: number;
    /** 失败时的错误码（errorFacts.code，如 `gateway/429`）；成功不给 */
    errorCode?: string;
    /** 失败时的 HTTP 状态码（拿到响应才有） */
    httpStatus?: number;
    /** usage 的来源：`reported` = 上游报了；`missing` = 上游没报（tokens 记 0 不可信） */
    usageSource?: 'reported' | 'missing';
    /** 一次模型调用的耗时（毫秒；来自 onLanguageModelCallEnd 的 performance.responseTimeMs） */
    durationMs?: number;
    /**
     * 一次模型调用的**起始时刻**（epoch ms；onLanguageModelCallStart 记下）。
     * 与 `at`（落账 = 请求结束）分开：间隔（冷却时间）口径要用「起始−起始」（#272）。
     */
    startedAt?: number;
    /** 'ok' / 'error'（缺省不写 = 不知道） */
    status?: 'ok' | 'error';
    /** 模型收尾原因（`stop` / `tool-calls` / `length` …） */
    finishReason?: string;
    /** 记录这次请求时运行的 app 版本（花费分析按版本收敛 bug 提示；2026-12-19 用户） */
    appVersion?: string;
    /** 整请求摘要的预检判定（u11）：花费归因直接读它，不再拿 manifest segments 另算一套 */
    prefixVerdict?: RequestBreakVerdict;
}

/** 一轮的累计用量（请求求和） */
export interface TurnUsageTotal {
    turnId: string;
    turn: number;
    usage: TokenUsage;
    /** 各请求金额之和；一个都没价目 ⇒ 不带 */
    cost?: number;
    /** 计入的请求数 */
    requests: number;
    /** 最后一步实际用的模型键（恢复侧补结算行时能说「用的什么模型」） */
    modelKey?: string;
}

export interface JournalTurn {
    turn: number;
    turnId: string;
}

/**
 * 过程事件（`scope: trace`）：**只留档**，不进房间条目、不进模型上下文。
 *
 * 为什么要单独一条记录：重试 / 超窗压段重跑这类「这一轮还没收口」的中间状态，
 * 原先落成了房间 notice —— 它们和「作业结束」这类结论挤在同一条时间线上，
 * 人得从一堆「已重新发起（第 2/3 次）」里找真正发生了什么（2026-11-30 裁）。
 * `step` 与 notice 的 `kind` 同名，排查时能一对一对上。
 */
export interface JournalStep {
    turn: number;
    turnId: string;
    /** 过程名：`retry` / `stall-retry` / `context-overflow` */
    step: string;
    /** 给人读的一句话（不进回放，不影响上下文） */
    text?: string;
}

/** 会话日志的对外接口（宿主按 chatId+botId 取一个） */
export interface SessionLog {
    /** 读回快照；没有日志 / 全坏 ⇒ undefined（调用方回退到旧快照或全量回放） */
    load(): JournalSnapshot | undefined;
    /** 一轮开始（先写这条，崩溃后才知道这轮没闭合） */
    begin(turn: JournalTurn): void;
    /** 追加本轮新增的条目 */
    append(entries: readonly TranscriptEntry[]): void;
    /**
     * 记录「真正进了上下文」的公共条目（2026-12-12，u256）。
     *
     * 文件版**没有实现**（jsonl 靠 checkpoint 快照带着它们）；DB 版（`withBotMessages`）在这里
     * 落 `kind='in'` 行 —— 落点选在「并进 transcript 那一刻」而不是收到那一刻：
     * 排队中等着的消息重启后还要靠回放补回来，先落行会让它看起来「已经读过」。
     */
    recordIn?(entries: readonly TranscriptEntry[]): void;
    /** 记录压缩占位（`origin: 'note'`）——同上，文件版不实现 */
    recordNote?(entry: TranscriptEntry): void;
    /** 工具**执行前**留一笔（崩溃时才知道这次调用发生过、结果未知） */
    toolStart(call: { turn: number; toolCallId: string; toolName: string; input: unknown }): void;
    /** 过程事件：只留档（trace），既不落房间条目也不进上下文 */
    step(record: JournalStep): void;
    /** 记一次请求的真实用量与金额（**每步一条，同步落盘**：崩溃也不丢这一轮的账） */
    usage(record: JournalUsageRecord): void;
    /** 收尾 / 压缩 / 迁移：用整份快照原子重写日志（同时清掉「未闭合轮」标记） */
    commit(snapshot: JournalSnapshot): void;
    /**
     * 记一次压缩（append 一行）。
     *
     * 与 `commit()` 分开：commit 重写整份日志（贵），压缩只是「发生过」这件事，
     * 追加一行最便宜；而且它必须**在** commit 之前落，崩在中间也查得到「压过」。
     */
    recordCompact(detail: CompactJournalDetail): void;
    /**
     * 读回上次落盘的上下文快照（system 信封 + 变量树 cursor + tools 指纹）。
     *
     * 文件版日志（只读迁移用）不实现；表 / 内存版必须实现（否则重启永远重渲染 system）。
     */
    loadContextState?(): PersistedContextState | undefined;
    /** 落一份上下文快照（语义见 `PersistedContextState`） */
    saveContextState?(state: PersistedContextState): void;
}

/**
 * 可同步也可异步的 SessionLog（u11）。
 *
 * 同进程（inline / 测试）的日志是同步的；宿主把 Store 放进独立子进程（isolated）后，
 * journal 经 IPC 实现，每个方法返回 Promise。调用方（TurnEngine）一律 `await`，两者都吃。
 */
export type SessionJournalLike = {
    [K in keyof SessionLog]: NonNullable<SessionLog[K]> extends (...args: infer A) => infer R
        ? (...args: A) => R | Promise<R>
        : SessionLog[K];
};

/**
 * 日志路径：**一个 bot 一个文件**（2026-11-30 起，此前是 `<房间>__<bot>`）。
 *
 * 为什么不再带房间：bot 只有一个脑子 —— 它在任务房说过的话、在会议室说过的话，
 * 都是同一条会话的连续内容。以前按房间切，同一个 bot 在 N 个房有 N 份记忆，各说各的，
 * 换个模型要改 N 处，压缩也各压各的。
 *
 * 房间维度的信息不再丢：每条 entry 带 `source{chatId, seq}`，「这句是在哪个房说的」照样可查；
 * 读水位（每个房读到哪）单独记在 `bot_room_cursors`。
 */
/**
 * 遍历「还在上下文里的」会话条目（2026-12-12，u256 的迁移 097 用）。
 *
 * 口径与 `load()` 的重放一致：**最新那份 checkpoint 的 entries + 它之后所有 `append`**。
 * 更早的 checkpoint 是历史快照（内容已被后一份覆盖），不导入 —— 否则同一句话会有 N 份。
 *
 * 映射：`origin: 'public' → in`（它收到的）、`'self' → out`（它产出的，含 thinking）、
 * `'note' → note`（压缩占位）。这正是 `bot_messages.kind` 的三个值。
 */
function _forEachLiveTranscriptEntry(
    dataRoot: string,
    visit: (botId: string, kind: 'in' | 'out' | 'note', entry: TranscriptEntry) => void,
): { files: number; rows: number } {
    const dir = join(dataRoot, 'sessions');
    let names: string[];
    try {
        names = readdirSync(dir).filter((name) => name.endsWith('.jsonl'));
    } catch {
        return { files: 0, rows: 0 };
    }
    let files = 0;
    let rows = 0;
    for (const name of names) {
        let text: string;
        try {
            text = readFileSync(join(dir, name), 'utf8');
        } catch {
            continue;
        }
        const records = parseJournal(text);
        let lastCheckpoint = -1;
        for (let i = 0; i < records.length; i++) if (records[i]?.type === 'checkpoint') lastCheckpoint = i;
        if (lastCheckpoint < 0) continue;
        const checkpoint = records[lastCheckpoint];
        const live: TranscriptEntry[] = checkpoint?.type === 'checkpoint' ? [...checkpoint.entries] : [];
        for (let i = lastCheckpoint + 1; i < records.length; i++) {
            const record = records[i];
            if (record?.type === 'append') live.push(...record.entries);
        }
        const botId = name.slice(0, -'.jsonl'.length);
        for (const entry of live) {
            const kind: 'in' | 'out' | 'note' =
                entry.origin === 'public' ? 'in' : entry.origin === 'self' ? 'out' : 'note';
            visit(botId, kind, entry);
            rows += 1;
        }
        files += 1;
    }
    return { files, rows };
}

export function sessionJournalPath(dataRoot: string, botId: string): string {
    return join(dataRoot, 'sessions', `${safeName(botId)}.jsonl`);
}

/** 文件名里只留 `[A-Za-z0-9_.-]`（房间 id / bot id 里的 `:` 等一律归一；与 session-file 同规则） */
export function safeName(value: string): string {
    return value.replace(/[^\w.-]+/g, '_');
}

/**
 * 重写日志时**保留** append-only 的旁证记录：压缩账（`compact`）与过程事件（`step`）。
 *
 * 为什么要有它：`commit()` / load 里的修复都会「原子重写整份文件，只留一条 checkpoint」——
 * 而这几条都是 append-only 的「发生过」记录：压缩是先 `recordCompact()` 写账、轮末才 `commit()`；
 * 重试 / 超窗是当场写 `step()`，同样活不到轮末。不保留的话，它们最多活到这一轮结束 ——
 * 合并后 `grep '"type":"compact"'` / `'"type":"step"'` 永远查不到，「过程只留档」就等于只留一轮。
 */
// `request` **不在**这里（2026-12-11）：请求摘要属于观测，不属于会话状态 ——
// 它曾占日志体积 99%，而每次请求都要整份读+解析+重写。commit() 重写时顺手清掉老记录。
// `usage` 必须在这里：它是**花费的唯一事实来源**，被 commit 重写掉 = 这一轮的钱白花了（还查不到）
const SIDECAR_TYPES = new Set<JournalRecord['type']>(['compact', 'step', 'usage']);

/**
 * 文件长到这个字节数，下一次 `commit()` 才真压缩（读全文件 + 整份重写）。
 *
 * 为什么要有阈值（2026-12-11）：`commit()` 原来**每轮**都整份读 + 解析 + 整份写，
 * 实测最重的 bot 要 6~9 秒（1.4GB 会话日志那次事故）。轮末真正需要的只有「把快照落到文件末尾」，
 * 那是一次 append —— 不读、不解析。压缩留到文件真长大了再做，顺带裁掉已结算轮的 `usage`。
 *
 * 取值：8MB ≈ 4~6 个满快照。太小会让压缩变频繁（每次压缩 = 一次整份读 + 写），
 * 太大则 `load()` 每次重放的行数变多。与 `log/profile` 那种「几百 MB」不是一个量级。
 */
const COMPACT_BYTES = 8 * 1024 * 1024;

/**
 * 压缩时要保留的旁证行（`compact` / `step` / `usage`）。
 *
 * `usage` 只留**最后一条 checkpoint 之后**的：已结算轮的账在 `turn_settlements` 里有一行汇总，
 * 日志里那些逐条 `usage` 再也算不出新东西，留着只会让文件随轮数无界增长
 * （实测 15,029 条 / 3.57MB，1 万轮约 77MB）。未闭合轮一条不删 —— 崩溃后补账靠的就是它。
 *
 * `step` / `compact` 是「发生过」的留档，量极小（几十条），全部保留。
 *
 * `dropUsageTurnId`：修复写回时用（见 `tailRecordsOf`）。那一轮的 usage 会被搬到 checkpoint
 * **之后**，这里必须先排掉，否则同一笔钱在新文件里会累加两次。
 */
function sidecarLinesOf(records: readonly JournalRecord[], dropUsageTurnId?: string): string[] {
    let lastCheckpoint = -1;
    for (let i = 0; i < records.length; i++) {
        if (records[i]?.type === 'checkpoint') lastCheckpoint = i;
    }
    const kept: JournalRecord[] = [];
    for (let i = 0; i < records.length; i++) {
        const record = records[i];
        if (record === undefined || !SIDECAR_TYPES.has(record.type)) continue;
        if (record.type === 'usage' && i < lastCheckpoint) continue;
        if (record.type === 'usage' && record.turnId === dropUsageTurnId) continue;
        kept.push(record);
    }
    return kept.map((record) => line(record));
}

/**
 * 修复写回时、跟在 checkpoint **之后**的记录：未闭合轮的 `turn.start` + 它名下的 `usage`。
 *
 * 为什么要这个（2026-12-11 修的既有缺陷）：`load()` 修悬空工具调用时会把整份文件
 * 重写成「sidecar + checkpoint」，而 `replayJournal` 遇到 checkpoint 会把 `openTurn` /
 * `openTurnUsage` **清零**。于是修过一次的文件下次 load 时：未闭合轮不见了、崩溃轮已花掉的量
 * 也没了 —— 结算行把那一轮算成免费（实测可复现：造一个 tool.start 没收尾的 8.5MB 门店，
 * 两次 load 第二次拿到 undefined）。
 *
 * 修法不动 checkpoint 的语义（它仍然表示「这一轮已经收尾」），只把「还有一轮没收尾」这个事实
 * 用 `turn.start` 重新声明在它后面 —— 重放时会自然恢复出 openTurn 与累计用量。
 * 顺序不能反：`turn.start` / `usage` 必须在 checkpoint 之后，否则又被清零一次。
 */
function tailRecordsOf(records: readonly JournalRecord[], openTurn: JournalTurn | undefined): JournalRecord[] {
    if (openTurn === undefined) return [];
    return [
        { type: 'turn.start', at: localISOString(new Date()), turn: openTurn.turn, turnId: openTurn.turnId },
        ...records.filter((record) => record.type === 'usage' && record.turnId === openTurn.turnId),
    ];
}

function line(record: JournalRecord): string {
    return `${JSON.stringify(record)}\n`;
}

/** 把 JSONL 解析成记录；坏行 / 未知 type 一律跳过（中间夹一条撕裂行也不拖垮整份日志） */
export function parseJournal(text: string): JournalRecord[] {
    const out: JournalRecord[] = [];
    for (const raw of text.split('\n')) {
        if (raw.trim() === '') continue;
        let parsed: unknown;
        try {
            parsed = JSON.parse(raw);
        } catch {
            continue;
        }
        if (parsed === null || typeof parsed !== 'object') continue;
        const record = parsed as Record<string, unknown>;
        if (record['type'] === 'checkpoint') {
            if (
                typeof record['turn'] === 'number' &&
                typeof record['collapsed'] === 'number' &&
                (typeof record['logSeqs'] === 'object' || typeof record['logSeq'] === 'number') &&
                Array.isArray(record['entries'])
            ) {
                out.push(parsed as JournalRecord);
            }
        } else if (record['type'] === 'append') {
            if (Array.isArray(record['entries'])) out.push(parsed as JournalRecord);
        } else if (record['type'] === 'turn.start') {
            if (typeof record['turn'] === 'number' && typeof record['turnId'] === 'string') {
                out.push(parsed as JournalRecord);
            }
        } else if (record['type'] === 'compact') {
            // 压缩账是旁证：只要求「哪一轮、丢了多少」在，其余字段尽力而为
            if (typeof record['turn'] === 'number' && typeof record['dropped'] === 'number') {
                out.push(parsed as JournalRecord);
            }
        } else if (record['type'] === 'tool.start') {
            if (
                typeof record['turn'] === 'number' &&
                typeof record['toolCallId'] === 'string' &&
                typeof record['toolName'] === 'string'
            ) {
                out.push(parsed as JournalRecord);
            }
        } else if (record['type'] === 'step') {
            if (typeof record['step'] === 'string' && typeof record['turn'] === 'number') {
                out.push(parsed as JournalRecord);
            }
        } else if (record['type'] === 'request') {
            // 请求摘要（u142）：**只读老数据**（2026-12-11 起不再写入，commit 会清掉）。
            // 保留解析是为了迁移 / `inspect` 还能读历史文件；新数据只走 OTel span。
            if (
                typeof record['turn'] === 'number' &&
                typeof record['turnId'] === 'string' &&
                typeof record['bytes'] === 'number' &&
                Array.isArray(record['segments'])
            ) {
                out.push(parsed as JournalRecord);
            }
        } else if (record['type'] === 'usage') {
            // 请求级用量与金额：恢复时靠它求和（见 replayJournal 的 openTurnUsage）。
            // 校验只钉「算账必需的三样」（哪一轮、多少 token、什么模型）—— 金额可以缺（无价目）。
            const usage = record['usage'];
            if (
                typeof record['turn'] === 'number' &&
                typeof record['turnId'] === 'string' &&
                typeof record['step'] === 'number' &&
                typeof record['modelKey'] === 'string' &&
                usage !== null &&
                typeof usage === 'object' &&
                typeof (usage as Record<string, unknown>)['inputTokens'] === 'number' &&
                typeof (usage as Record<string, unknown>)['outputTokens'] === 'number'
            ) {
                out.push(parsed as JournalRecord);
            }
        }
    }
    return out;
}

/** 从记录还原快照；`openTurn` 非空 = 最后一轮没走到 checkpoint。 */
export function replayJournal(records: readonly JournalRecord[]): {
    snapshot: JournalSnapshot;
    openTurn?: JournalTurn;
} {
    let snapshot: JournalSnapshot = { turn: 0, collapsed: 0, entries: [], logSeqs: {} };
    let openTurn: JournalTurn | undefined;
    /** 尚未被 checkpoint 收走的请求用量（按 turnId 累加）：恢复侧靠它给中断轮补账 */
    let openUsage: TurnUsageTotal | undefined;
    /** 工具执行前就落盘的调用：本步还没收尾，条目里还没有它 */
    const pendingTools = new Map<string, { turn: number; toolCallId: string; toolName: string; input: unknown }>();
    const settleTool = (id: string): void => {
        pendingTools.delete(id);
    };
    for (const record of records) {
        switch (record.type) {
            case 'checkpoint':
                snapshot = {
                    turn: record.turn,
                    collapsed: record.collapsed,
                    entries: record.entries,
                    logSeqs:
                        record.logSeqs !== null && typeof record.logSeqs === 'object'
                            ? (record.logSeqs as Record<string, number>)
                            : // 老快照只有一个数字：房间未知，用一个**不可能撞**的键存着，
                              // 加载侧查不到自己那个房间就当「从没读过」（宁可重复也不能少）
                              { '': Number((record as { logSeq?: number }).logSeq ?? 0) },
                    ...(record.usage === undefined ? {} : { usage: record.usage }),
                    ...(record.closedTurnId === undefined ? {} : { closedTurnId: record.closedTurnId }),
                };
                openTurn = undefined;
                pendingTools.clear();
                // checkpoint = 上一轮已经结算过了：新一轮的用量从零开始计
                openUsage = undefined;
                break;
            case 'turn.start':
                // **同一 turnId 的 turn.start 不清账**（2026-12-08）：崩溃后被 recover 重投的轮
                // 会带着原 turnId 再开一次 —— 它前面那一段已经花掉的量必须接着算，否则续跑一次
                // 就丢一次（结算行被 upsert 覆盖，旧钱只剩在 journal 里、不进 usage summary）。
                // 只有「换了一轮」（turnId 变了）才换桶；已结算的清空在 checkpoint 那一支。
                if (openUsage !== undefined && openUsage.turnId !== record.turnId) openUsage = undefined;
                openTurn = { turn: record.turn, turnId: record.turnId };
                pendingTools.clear();
                break;
            case 'usage':
                openUsage = addUsage(openUsage, record);
                break;
            case 'tool.start':
                pendingTools.set(record.toolCallId, {
                    turn: record.turn,
                    toolCallId: record.toolCallId,
                    toolName: record.toolName,
                    input: record.input,
                });
                break;
            // 过程事件（retry / stall-retry / context-overflow）：只留档，回放不参与
            case 'step':
            case 'compact':
                // 压缩账不参与快照还原：新的 cut 已经在紧随其后的 checkpoint 里
                break;
            case 'append': {
                snapshot = { ...snapshot, entries: [...snapshot.entries, ...record.entries] };
                // 这一步已经正常收尾：assistant 的 tool-call 进了条目，pre-execution 那笔就作数了
                for (const entry of record.entries) for (const call of toolCallsOf(entry)) settleTool(call.id);
                break;
            }
        }
    }
    // 工具执行中途崩溃：条目里根本没有这次调用（本步没到 onStepTranscript）。
    // 补 assistant 的 tool-call + 一条 error-text 结果，让「我起过什么」留在上下文里。
    // 先算一遍条目里已有的调用：journal 顺序可能把 tool.start 写在 append 之后（重放不保证业务顺序）。
    const present = new Set<string>();
    for (const entry of snapshot.entries) for (const call of toolCallsOf(entry)) present.add(call.id);
    for (const pending of pendingTools.values()) {
        if (present.has(pending.toolCallId)) continue;
        snapshot = {
            ...snapshot,
            entries: [
                ...snapshot.entries,
                {
                    origin: 'self',
                    turn: pending.turn,
                    message: {
                        role: 'assistant',
                        content: [
                            {
                                type: 'tool-call',
                                toolCallId: pending.toolCallId,
                                toolName: pending.toolName,
                                input: pending.input,
                            },
                        ],
                    },
                },
            ],
        };
    }
    // 水位至少到「transcript 里出现过的、该房间的最大序号」：轮内 append 的用户消息可能早于
    // 轮末快照落盘，崩溃后若水位停在上一个 checkpoint，回放会把同一句再塞一遍。
    //
    // 按房间分组（2026-12-09）：`seq` 是各房自己的计数，混在一起取最大值会让某房的
    // 大序号把别的房的小序号一律判成「读过」。
    const seqs: Record<string, number> = { ...snapshot.logSeqs };
    for (const entry of snapshot.entries) {
        if (entry.seq === undefined) continue;
        // 没有 `chat` 的是老条目（或本 session 自己的产出）→ 记在空键下：
        // 读回时落到「当前房间」上，单房间 bot 的老库由此保持原语义。
        const key = entry.chat ?? entry.room ?? '';
        if (entry.seq > (seqs[key] ?? 0)) seqs[key] = entry.seq;
    }
    snapshot = { ...snapshot, logSeqs: seqs, ...(openUsage === undefined ? {} : { openTurnUsage: openUsage }) };
    return { snapshot, ...(openTurn === undefined ? {} : { openTurn }) };
}

/** 把一条请求的用量累加进「未闭合轮」的账（纯函数） */
function addUsage(total: TurnUsageTotal | undefined, record: JournalUsageRecord): TurnUsageTotal {
    const base: TurnUsageTotal = total ?? {
        turnId: record.turnId,
        turn: record.turn,
        usage: { inputTokens: 0, outputTokens: 0 },
        requests: 0,
    };
    const merged = mergeTokenUsage(base.usage, record.usage);
    return {
        ...base,
        usage: merged,
        // 一个价目都没有 ⇒ 继续不带 cost（缺省 = 「不知道」，不写 0）
        ...(record.cost === undefined && base.cost === undefined
            ? {}
            : { cost: (base.cost ?? 0) + (record.cost ?? 0) }),
        requests: base.requests + 1,
        modelKey: record.modelKey,
    };
}

/** 两段用量的逐桶相加；缓存桶「有一个没说」就不带（不补 0，见 TokenUsage 注释） */
export function mergeTokenUsage(a: TokenUsage, b: TokenUsage | undefined): TokenUsage {
    if (b === undefined) return a;
    const cacheRead =
        a.cacheReadTokens === undefined || b.cacheReadTokens === undefined
            ? undefined
            : a.cacheReadTokens + b.cacheReadTokens;
    const cacheWrite =
        a.cacheWriteTokens === undefined || b.cacheWriteTokens === undefined
            ? undefined
            : a.cacheWriteTokens + b.cacheWriteTokens;
    return {
        inputTokens: a.inputTokens + b.inputTokens,
        outputTokens: a.outputTokens + b.outputTokens,
        ...(cacheRead === undefined ? {} : { cacheReadTokens: cacheRead }),
        ...(cacheWrite === undefined ? {} : { cacheWriteTokens: cacheWrite }),
    };
}

/** 原子重写：先写 `.tmp` 再 rename（读侧永远看到完整的一份） */
function writeAtomic(file: string, text: string): void {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    try {
        writeFileSync(tmp, text, 'utf8');
        renameSync(tmp, file);
    } catch (error) {
        try {
            unlinkSync(tmp);
        } catch {
            /* 本来就没写出来 */
        }
        throw error;
    }
}

/**
 * 文件末尾是不是换行 —— **只读最后 1 字节**。
 *
 * 旧实现为了这一位整份 `readFileSync`：一个 476MB 的会话日志每次打开都白读一遍
 * （`repairTornTail` + `prepare` 各一次）。现在只 stat + read 1 字节。
 */
function endsWithNewline(file: string): boolean {
    try {
        const size = statSync(file).size;
        if (size === 0) return true;
        const fd = openSync(file, 'r');
        try {
            const buf = Buffer.alloc(1);
            return readSync(fd, buf, 0, 1, size - 1) === 1 && buf[0] === 0x0a;
        } finally {
            closeSync(fd);
        }
    } catch {
        // 读不了就当「正常」：后续 append 自己会失败并 warn
        return true;
    }
}

/** 丢掉没有结尾换行的最后一行（写到一半的 append） */
function repairTornTail(file: string): void {
    let size: number;
    try {
        size = statSync(file).size;
    } catch {
        return;
    }
    if (size === 0 || endsWithNewline(file)) return;
    // 从尾部按 64KB 块往回找最后一个换行。常态（最后一行完整）第一条就命中；
    // 只有撕裂行才多读几块，且**直接 truncate** —— 不再整份读 + 重写。
    const chunk = 64 * 1024;
    let end = size;
    let cut = -1;
    try {
        const fd = openSync(file, 'r');
        try {
            const buf = Buffer.alloc(chunk);
            while (end > 0) {
                const start = Math.max(0, end - chunk);
                const n = readSync(fd, buf, 0, end - start, start);
                const index = buf.subarray(0, n).lastIndexOf(0x0a);
                if (index >= 0) {
                    cut = start + index;
                    break;
                }
                end = start;
            }
        } finally {
            closeSync(fd);
        }
        truncateSync(file, cut < 0 ? 0 : cut + 1);
    } catch {
        /* 修不了就照常读：parseJournal 会跳过那半行 */
    }
}

/**
 * 造一个日志句柄。所有写操作**失败只告警**：日志丢一行是上下文损失，让整轮聊天炸掉更糟。
 */
/**
 * 文件版会话日志（**只剩迁移在用**，2026-12-12 u258）。
 *
 * `options.readOnly = true` 时连「撕裂尾巴修复」都不做 —— 迁移是在**搬历史**，
 * 不该顺手改人家的备份文件（实测：一个正被写的文件被截了一次尾）。
 */
export function createSessionJournal(file: string, options: { readOnly?: boolean } = {}): SessionLog {
    let warned = false;
    /** 第一次写之前补换行：上一进程可能死在一次 append 的中间 */
    let prepared = false;
    /**
     * 上一次 `load()` 的结果（进程内缓存，2026-12-08 启动慢的主因）。
     *
     * 为什么要缓存：`load()` 要**读整个文件 + 解析每一行 + 重放**。真库实测
     * `bot-01a2227a-…jsonl` 有 **101MB**，而它出现在 7 个工作流房间里 ——
     * 每个房间构造 actor 都各读一遍，启动时就是 7 × 101MB 的重放
     * （CPU profile 里 `journal.load()` 占 BotRuntime 构造的 32.6%）。
     *
     * 为什么不直接返回同一份对象：`entries` 数组会被 `TurnEngine` 原地 push
     * （`session.ts` 里 `this.transcript.push(...)`，而 `this.transcript = seed.entries`）——
     * 同一份对象给两个房间，它们会往同一个数组里写，等于会话串台。
     * 所以缓存的是**解析结果**，每次给出去的 `entries` 是新的浅拷贝：
     * 省掉的是读盘 + JSON.parse + 重放（贵的那部分），复制一个数组可以忽略。
     */
    let cached: JournalSnapshot | undefined;

    /**
     * 首次 `commit()` 时检查一次「老格式」：2026-12-11 之前写的 `request` 行不在
     * `SIDECAR_TYPES` 里，只有整份重写才能清掉。而小文件现在走 append（不读文件），
     * 不专门查一次的话，那些行会一直活到文件长过阈值 —— 旧库的体积白减。
     *
     * 只查一次、只在文件非空时查：代价是每个句柄（每个 bot 每进程）一次读。
     * 误判（正文里恰好有 `"type":"request"`）的代价只是多压缩一次，不丢数据。
     */
    let legacyChecked = false;

    const hasLegacyRequest = (): boolean => {
        try {
            return readFileSync(file, 'utf8').includes('"type":"request"');
        } catch {
            return false;
        }
    };

    const warn = (error: unknown): void => {
        if (warned) return;
        warned = true;
        journalLog.emit({
            severityNumber: SeverityNumber.WARN,
            body: '会话日志写盘失败（本条起不再重复告警）',
            exception: error,
        });
    };

    const prepare = (): void => {
        if (prepared) return;
        prepared = true;
        try {
            mkdirSync(dirname(file), { recursive: true });
            if (existsSync(file) && !endsWithNewline(file)) appendFileSync(file, '\n');
        } catch (error) {
            warn(error);
        }
    };

    const write = (record: JournalRecord): void => {
        // 写了就不是刚才那份快照了：下一次 load 必须重新读（否则读到陈旧的会话）
        cached = undefined;
        prepare();
        try {
            appendFileSync(file, line(record), 'utf8');
        } catch (error) {
            warn(error);
        }
    };

    return {
        recordCompact(detail) {
            write({ type: 'compact', ...detail });
        },
        load() {
            /*
             * 命中缓存就直接给（见上面 `cached` 的注释）：省掉读盘 + 解析 + 重放，
             * 但 `entries` 必须**复制一份** —— 调用方（TurnEngine）会原地 push 它。
             */
            if (cached !== undefined) return { ...cached, entries: [...cached.entries] };
            if (options.readOnly !== true) repairTornTail(file);
            let text: string;
            try {
                text = readFileSync(file, 'utf8');
            } catch {
                return undefined;
            }
            const records = parseJournal(text);
            if (records.length === 0) return undefined;
            const { snapshot, openTurn } = replayJournal(records);
            /*
             * 补工具结果（结局未知）——**不论最后一轮是否闭合**都要扫：
             * 悬空调用落进已闭合的轮里时，只修 openTurn 那条路永远碰不到它，
             * 之后每一轮都会带着它发请求 ⇒ 每轮都抛 `AI_MissingToolResultsError`（f9b92354）。
             *
             * ⚠️ 这一段与进程内缓存**必须同时保留**（两者合进同一次 load）：
             *   · 缓存省的是「读盘 + 解析 + 重放」（101MB × 7 个房间的那笔钱）；
             *   · 修复扫的是「结构对不对」。
             * 拿缓存短路掉修复 → 悬空调用永远补不上，每轮都挂（这正是 rebase 前那个组合的事故）；
             * 拿修复短路掉缓存 → 启动又回到每房重放一遍。
             *
             * 次序也必须是「先修复、再把修复后的结果缓存起来」：缓存的是**修好的那份**，
             * 否则命中缓存时又把悬空调用带回来。
             */
            const repaired = repairDanglingToolCalls(snapshot.entries, openTurn?.turn);
            const fixed: JournalSnapshot = { ...snapshot, entries: repaired };
            /*
             * `readOnly` 只跳过**写回**，修复结果照常返回（迁移动时要的是修好的那份快照）。
             * 之前只挡了 `repairTornTail`，漏了这里 —— 实测迁移把一份 8.1MB 的历史文件
             * 重写成了 788KB（内容等价，但那是在改人家的备份）。
             */
            if (options.readOnly !== true && repaired.length !== snapshot.entries.length) {
                try {
                    /*
                     * 写回 = 「这份修好的快照」+「还有一轮没收尾」这个事实。
                     * 尾巴必须排在 checkpoint 之后（理由见 `tailRecordsOf`）：否则下次 load 拿不到
                     * `openTurnUsage`，崩溃轮已花掉的量就在结算里凭空消失。
                     */
                    const tail = tailRecordsOf(records, openTurn)
                        .map((record) => line(record))
                        .join('');
                    // 读文件只读一次（上面 load 已经 parse 过同一份内容）
                    writeAtomic(
                        file,
                        sidecarLinesOf(records, openTurn?.turnId).join('') + line(checkpointOf(fixed)) + tail,
                    );
                } catch (error) {
                    warn(error);
                }
            }
            cached = fixed;
            return { ...fixed, entries: [...fixed.entries] };
        },
        begin(turn) {
            write({ type: 'turn.start', at: localISOString(new Date()), turn: turn.turn, turnId: turn.turnId });
        },
        append(entries) {
            if (entries.length === 0) return;
            write({ type: 'append', at: localISOString(new Date()), entries: [...entries] });
        },
        usage(record) {
            // 同步 append：写完才算「这一步的钱已经记下了」—— 正是进程被杀也不丢的前提
            write({ type: 'usage', at: localISOString(new Date()), ...record });
        },
        toolStart(call) {
            write({
                type: 'tool.start',
                at: localISOString(new Date()),
                turn: call.turn,
                toolCallId: call.toolCallId,
                toolName: call.toolName,
                input: call.input,
            });
        },
        step(record) {
            write({
                type: 'step',
                at: localISOString(new Date()),
                turn: record.turn,
                turnId: record.turnId,
                step: record.step,
                text: record.text,
            });
        },
        commit(snapshot) {
            /*
             * 小文件：只把快照 append 到末尾 —— 不读、不解析（这是轮末的主路径）。
             * 大文件：整份压缩，顺手裁掉已结算轮的 usage / 旧格式的 request 行。
             *
             * 为什么可以有多条 checkpoint：`replayJournal` 顺序遍历，遇到 checkpoint 就整体替换
             * snapshot（并把 openUsage 清零），所以**最后一条**天然生效，前面的不再参与重放。
             */
            let size = 0;
            try {
                size = statSync(file).size;
            } catch {
                /* 文件还不存在：走 append（prepare 会建目录） */
            }
            let compact = size >= COMPACT_BYTES;
            if (!compact && !legacyChecked && size > 0) {
                // 老库（带 request 行）：借这次 commit 清掉，之后不再读文件
                legacyChecked = true;
                compact = hasLegacyRequest();
            }
            if (!compact) {
                write(checkpointOf(snapshot));
                return;
            }
            // 整份重写了：缓存立刻作废（下一次 load 必须读这份新的）
            cached = undefined;
            try {
                mkdirSync(dirname(file), { recursive: true });
                // 压缩账是旁证不是状态：重写时保留（见 sidecarLinesOf 的注释）
                const records = parseJournal(readFileSync(file, 'utf8'));
                writeAtomic(file, sidecarLinesOf(records).join('') + line(checkpointOf(snapshot)));
            } catch (error) {
                warn(error);
            }
        },
    };
}

function checkpointOf(snapshot: JournalSnapshot): JournalRecord {
    return {
        type: 'checkpoint',
        at: localISOString(new Date()),
        turn: snapshot.turn,
        collapsed: snapshot.collapsed,
        logSeqs: snapshot.logSeqs,
        ...(snapshot.usage === undefined ? {} : { usage: snapshot.usage }),
        ...(snapshot.closedTurnId === undefined ? {} : { closedTurnId: snapshot.closedTurnId }),
        entries: snapshot.entries,
    };
}

/**
 * 内存实现（`:memory:` 库 / 测试）：语义与文件版一致，只是记录放在数组里。
 *
 * 为什么不直接返回 undefined：`session_state` 表退役后，内存库也得有会话恢复，
 * 否则所有 `makeChat(':memory:')` 的重启测试都会失忆。
 */
export function createMemorySessionJournal(): SessionLog {
    let records: JournalRecord[] = [];
    let contextState: PersistedContextState | undefined;
    return {
        load() {
            if (records.length === 0) return undefined;
            const { snapshot, openTurn } = replayJournal(records);
            // 同文件版：**不论开没开轮都修**（理由见 `repairDanglingToolCalls` 的注释）
            const repaired = repairDanglingToolCalls(snapshot.entries, openTurn?.turn);
            const fixed: JournalSnapshot = { ...snapshot, entries: repaired };
            if (repaired.length !== snapshot.entries.length) {
                // 与文件版同口径：尾巴（未闭合轮的 turn.start + usage）排在 checkpoint 之后
                records = [
                    ...records.filter(
                        (record) =>
                            SIDECAR_TYPES.has(record.type) &&
                            !(record.type === 'usage' && record.turnId === openTurn?.turnId),
                    ),
                    checkpointOf(fixed),
                    ...tailRecordsOf(records, openTurn),
                ];
            }
            return fixed;
        },
        begin(turn) {
            records.push({ type: 'turn.start', at: localISOString(new Date()), turn: turn.turn, turnId: turn.turnId });
        },
        append(entries) {
            if (entries.length === 0) return;
            records.push({ type: 'append', at: localISOString(new Date()), entries: [...entries] });
        },
        usage(record) {
            records.push({ type: 'usage', at: localISOString(new Date()), ...record });
        },
        toolStart(call) {
            records.push({
                type: 'tool.start',
                at: localISOString(new Date()),
                turn: call.turn,
                toolCallId: call.toolCallId,
                toolName: call.toolName,
                input: call.input,
            });
        },
        step(record) {
            records.push({
                type: 'step',
                at: localISOString(new Date()),
                turn: record.turn,
                turnId: record.turnId,
                step: record.step,
                text: record.text,
            });
        },
        recordCompact(detail) {
            records.push({ type: 'compact', ...detail });
        },
        loadContextState() {
            return contextState;
        },
        saveContextState(state) {
            contextState = state;
        },
        commit(snapshot) {
            // 与文件版同口径：usage 只留最后一条 checkpoint 之后的（已结算轮的账在 turn_settlements）
            let lastCheckpoint = -1;
            for (let i = 0; i < records.length; i++) {
                if (records[i]?.type === 'checkpoint') lastCheckpoint = i;
            }
            records = [
                ...records.filter(
                    (record, i) => SIDECAR_TYPES.has(record.type) && (record.type !== 'usage' || i > lastCheckpoint),
                ),
                checkpointOf(snapshot),
            ];
        },
    };
}

// ── 文件维护（角色合并 / 删角色 / 删房间）──────────────────────────────

/** 某个数据根下所有会话文件（`.jsonl` 新格式 + `.json` 旧格式；`.broken` 不算） */
function sessionFilesOf(dataRoot: string): string[] {
    try {
        return readdirSync(join(dataRoot, 'sessions')).filter(
            (name) => name.endsWith('.jsonl') || name.endsWith('.json'),
        );
    } catch {
        return [];
    }
}

/**
 * 一个会话文件「走到第几轮」（取**全部记录里最大的 turn**；没有 ⇒ 0）。
 *
 * 为什么不能只看首行（2026-12-11）：`commit()` 现在只往文件尾 append 一条 checkpoint
 * （见 `COMPACT_BYTES`），首行永远是**最老**的那条 checkpoint —— 按首行取到的 turn 可能比
 * 文件真实进度小几十倍。改名 / 合并撞名时靠它「留 turn 大的那份」，判小了就会把更新的
 * 会话删掉（丢的是整个房间的历史）。
 */
function turnOfJournal(file: string): number {
    try {
        let turn = 0;
        for (const raw of readFileSync(file, 'utf8').split('\n')) {
            if (raw === '') continue;
            try {
                const record = JSON.parse(raw) as { turn?: unknown };
                if (typeof record.turn === 'number' && record.turn > turn) turn = record.turn;
            } catch {
                /* 坏行跳过：能读多少算多少 */
            }
        }
        return turn;
    } catch {
        return 0;
    }
}

/**
 * 遍历每个 bot 的会话快照（2026-12-12，u257 的迁移 098 用）：
 * 把「文件里的旁证」（turn / collapsed / logSeqs / closedTurnId / openTurnUsage）一次性搬进
 * `bot_session_state`。搬完之后 `load()` 就只读表，文件只剩留档意义。
 *
 * 为什么放在这个文件：它要知道「哪些 bot 有会话文件」+「文件版 `load()` 怎么算这些旁证」，
 * 这两件事都只在这里。
 */
export function forEachSessionSnapshot(
    dataRoot: string,
    visit: (botId: string, snapshot: JournalSnapshot) => void,
): number {
    const dir = join(dataRoot, 'sessions');
    let names: string[];
    try {
        names = readdirSync(dir).filter((name) => name.endsWith('.jsonl'));
    } catch {
        return 0;
    }
    let count = 0;
    for (const name of names) {
        const snapshot = createSessionJournal(join(dir, name), { readOnly: true }).load();
        if (snapshot === undefined) continue;
        visit(name.slice(0, -'.jsonl'.length), snapshot);
        count += 1;
    }
    return count;
}

export interface JournalRenameResult {
    renamed: number;
    /** 目标已存在且更新 ⇒ 源被丢掉 */
    dropped: number;
}

/**
 * 角色合并：把 `fromBot` 的会话文件（`.jsonl` 与旧 `.json`）改名为 `toBot`。
 *
 * 为什么不靠数据库行：文件名就是会话键。只 UPDATE 表不挪文件，新角色下一次加载会
 * 找不到旧会话（旧的 `session_state` + `.json` 时代就已经有这个问题）。
 * 同房间撞键时：`.jsonl` 保留 turn 大的那份；旧 `.json` 保留目标（与原合并语义一致）。
 */
/**
 * 按**房间**改一个 bot 键（`<chat>__<from>` → `<chat>__<to>`）。
 *
 * 与 `renameSessionJournals` 的区别：那个按 bot 全局改，只适用于「一个 bot 所有房间一起换」。
 * 一个 profile 服务多个房间时，每间房的新 bot id **各不相同**，必须逐房改 —— 否则第一间房
 * 就把所有文件都改成了自己的 id。
 */
export function renameSessionJournalInChat(
    dataRoot: string,
    chatId: string,
    fromBot: string,
    toBot: string,
): { renamed: number; dropped: number } {
    const prefix = `${safeName(chatId)}__`;
    let renamed = 0;
    let dropped = 0;
    for (const name of sessionFilesOf(dataRoot)) {
        if (!name.startsWith(prefix)) continue;
        const ext = name.endsWith('.jsonl') ? 'jsonl' : name.endsWith('.json') ? 'json' : undefined;
        if (ext === undefined) continue;
        const fromSuffix = `__${safeName(fromBot)}.${ext}`;
        if (!name.endsWith(fromSuffix)) continue;
        const from = join(dataRoot, 'sessions', name);
        const to = join(dataRoot, 'sessions', `${prefix}${safeName(toBot)}.${ext}`);
        if (from === to) continue;
        try {
            if (existsSync(to)) {
                // 目标已存在（迁移重跑 / 手工干预过）：保留 turn 大的那份
                if (ext === 'jsonl' && turnOfJournal(from) > turnOfJournal(to)) {
                    rmSync(to, { force: true });
                    renameSync(from, to);
                    renamed += 1;
                } else {
                    rmSync(from, { force: true });
                    dropped += 1;
                }
            } else {
                renameSync(from, to);
                renamed += 1;
            }
        } catch {
            // 单个文件失败不影响整体；迁移后校验会把它报出来
            dropped += 1;
        }
    }
    return { renamed, dropped };
}

/**
 * 把 `<chat>__<bot>.jsonl` 折成 `<bot>.jsonl`（一个 bot 一条会话，2026-11-30）。
 *
 * 与 `renameSessionJournalInChat` 的区别：那个是「同一个房间换 bot」，这个是
 * **去掉房间这一维**。撞名时保留 turn 大的那份（与其它改名语义一致）。
 */
export function collapseChatPrefixedJournal(
    dataRoot: string,
    chatId: string,
    botId: string,
): { renamed: number; dropped: number } {
    const prefix = `${safeName(chatId)}__`;
    const dir = join(dataRoot, 'sessions');
    // 关键：**不认原来的 bot 段是什么**。真库实测有一批房间的会话还是 `<chat>__<profile id>.jsonl`
    // （那些房间在 ensureBot 生效前建的，文件里记的是 profile 而不是实例）——
    // 按「前缀 + 原样 bot 段」匹配会留下 11 个老文件，切完全键后那些房间就失忆了。
    const candidates = sessionFilesOf(dataRoot).filter(
        (name) => name.startsWith(prefix) && (name.endsWith('.jsonl') || name.endsWith('.json')),
    );
    if (candidates.length === 0) return { renamed: 0, dropped: 0 };

    // 同一房间多份（历史遗留）：保留 turn 最大的那份，其余删掉（与原合并语义一致）
    const scored = candidates
        .map((name) => ({
            name,
            ext: name.endsWith('.jsonl') ? 'jsonl' : 'json',
            turn: name.endsWith('.jsonl') ? turnOfJournal(join(dir, name)) : 0,
        }))
        .sort((left, right) => right.turn - left.turn || (left.ext === 'jsonl' ? -1 : 1));
    const keep = scored[0]!;
    const to = join(dir, `${safeName(botId)}.${keep.ext}`);

    let dropped = 0;
    for (const extra of scored.slice(1)) {
        try {
            rmSync(join(dir, extra.name), { force: true });
            dropped += 1;
        } catch {
            /* 删不掉不影响主流程 */
        }
    }
    const from = join(dir, keep.name);
    if (from === to) return { renamed: 0, dropped };
    try {
        if (existsSync(to)) {
            // 目标已存在（重跑 / 已有更完整的一份）：保留 turn 大的
            if (keep.ext === 'jsonl' && turnOfJournal(from) > turnOfJournal(to)) {
                rmSync(to, { force: true });
                renameSync(from, to);
                return { renamed: 1, dropped };
            }
            rmSync(from, { force: true });
            return { renamed: 0, dropped: dropped + 1 };
        }
        renameSync(from, to);
        return { renamed: 1, dropped };
    } catch {
        return { renamed: 0, dropped: dropped + 1 };
    }
}

export function renameSessionJournals(dataRoot: string, fromBot: string, toBot: string): JournalRenameResult {
    let renamed = 0;
    let dropped = 0;
    for (const name of sessionFilesOf(dataRoot)) {
        const ext = name.endsWith('.jsonl') ? 'jsonl' : name.endsWith('.json') ? 'json' : undefined;
        if (ext === undefined) continue;
        // 会话按 bot 一个文件（2026-11-30）：合并就是 <from>.jsonl → <to>.jsonl
        if (name !== `${safeName(fromBot)}.${ext}`) continue;
        const from = join(dataRoot, 'sessions', name);
        const to = join(dataRoot, 'sessions', `${safeName(toBot)}.${ext}`);
        try {
            if (existsSync(to)) {
                const keepFrom = ext === 'jsonl' ? turnOfJournal(from) > turnOfJournal(to) : false;
                if (keepFrom) {
                    rmSync(to, { force: true });
                    renameSync(from, to);
                    renamed += 1;
                } else {
                    rmSync(from, { force: true });
                    dropped += 1;
                }
            } else {
                renameSync(from, to);
                renamed += 1;
            }
        } catch (error) {
            journalLog.emit({
                severityNumber: SeverityNumber.WARN,
                body: '合并会话文件失败',
                exception: error,
            });
        }
    }
    return { renamed, dropped };
}

/** 删角色：清掉该角色在所有房间的会话文件（按 `__<bot>.jsonl` / `.json` 后缀） */
export function removeSessionJournalsOfBot(dataRoot: string, botId: string): number {
    // 2026-11-30 起会话文件就叫 `<bot>.jsonl`（不再有房间前缀）
    const suffixes = [`${safeName(botId)}.jsonl`, `${safeName(botId)}.json`];
    let removed = 0;
    for (const name of sessionFilesOf(dataRoot)) {
        if (!suffixes.some((suffix) => name.endsWith(suffix))) continue;
        try {
            rmSync(join(dataRoot, 'sessions', name), { force: true });
            removed += 1;
        } catch (error) {
            journalLog.emit({
                severityNumber: SeverityNumber.WARN,
                body: '删角色会话失败',
                exception: error,
            });
        }
    }
    return removed;
}

/**
 * 旧会话计数（迁移计划的「还有多少」）：表行 + `.json` 文件。
 * 只读，允许在迁移前调用。
 */
export function legacySessionCount(db: DbWriter, dataRoot: string): { rows: number; files: number } {
    let rows = 0;
    try {
        const has = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='session_state'").get();
        if (has !== undefined) {
            rows = Number((db.prepare('SELECT COUNT(*) AS n FROM session_state').get() as { n: number }).n);
        }
    } catch {
        rows = 0;
    }
    let files = 0;
    try {
        files = readdirSync(join(dataRoot, 'sessions')).filter((name) => name.endsWith('.json')).length;
    } catch {
        files = 0;
    }
    return { rows, files };
}

/**
 * 迁移后校验（只读）：旧表必须消失；每份 `.jsonl` 第一行必须是可解析的 checkpoint；
 * 旧 `.json` 不允许残留。
 */
export function verifySessionStorage(db: DbWriter, dataRoot: string): { ok: string; problems: string[] } {
    const problems: string[] = [];
    try {
        const has = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='session_state'").get();
        if (has !== undefined) problems.push('session_state 仍然存在（迁移没有删除旧表）');
    } catch {
        /* 查不到 = 已没了 */
    }

    let files: string[] = [];
    try {
        files = readdirSync(join(dataRoot, 'sessions')).filter((name) => name.endsWith('.jsonl'));
    } catch {
        files = [];
    }
    let readable = 0;
    for (const name of files) {
        try {
            const first = readFileSync(join(dataRoot, 'sessions', name), 'utf8').split('\n', 1)[0] ?? '';
            const record = JSON.parse(first) as { type?: unknown };
            // 首行**不一定是 checkpoint**：checkpoint 是「一轮收尾」时才写的，所以一个刚建好、
            // 第一轮还在跑（或被打断）的房间，日志首行就是 turn.start；重写日志时旁证记录
            // （`compact` / `step`）会排在 checkpoint 前面，首行也可能是它们。原来的判据
            // （必须是 checkpoint）以及后来手写的类型白名单都漏过真库里的合法文件
            // （2026-11-30 turn.start、2026-12-01 compact），迁移做完被判失败并整库回滚。
            // 判据改为「reader 自己能不能解析这一行」—— 与 `load()` 同一套 parseJournal，
            // 白名单不再复制一份，writer 新增记录类型时这里自动跟上。
            if (parseJournal(first).length === 0) {
                problems.push(`${name} 首行类型无法识别：${String(record.type)}`);
                continue;
            }
            readable += 1;
        } catch {
            problems.push(`${name} 首行不可解析`);
        }
    }

    let legacy = 0;
    try {
        legacy = readdirSync(join(dataRoot, 'sessions')).filter((name) => name.endsWith('.json')).length;
    } catch {
        /* 目录不存在 */
    }
    return {
        ok:
            (readable === 0 ? '没有 .jsonl 会话' : `${String(readable)} 份 .jsonl 首行可读`) +
            (legacy > 0 ? `；另有 ${String(legacy)} 份旧 .json（忽略）` : ''),
        problems,
    };
}

/**
 * 删掉旧 `.json` 快照。
 *
 * 迁移全部成功后才调用（失败时不能删，备份之外可能就这一份）。
 * 没有对应表的 `.json` 是孤儿，也一起清 —— 它们没有任何入口能加载。
 */
export function cleanupLegacySnapshots(dataRoot: string): number {
    let removed = 0;
    try {
        for (const name of readdirSync(join(dataRoot, 'sessions'))) {
            if (!name.endsWith('.json')) continue;
            try {
                rmSync(join(dataRoot, 'sessions', name), { force: true });
                removed += 1;
            } catch {
                /* 删不掉就留着，不影响读 */
            }
        }
    } catch {
        /* sessions 目录不存在 */
    }
    return removed;
}

// ── 旧格式迁移（一次性：session_state.entries / .json → .jsonl）──────────

export interface LegacySessionMigration {
    /** 成功写成 journal 的会话数 */
    migrated: number;
    /** 已存在 journal / 没有正文 / 坏行，跳过 */
    skipped: number;
    /** 表是否存在（存在 = 本次真的做了迁移，调用方可以据此 VACUUM） */
    dropped: boolean;
}

interface LegacySessionRow {
    entity_id: string;
    bot_profile_id: string;
    turn: number;
    collapsed: number;
    entries: string;
    usage: string | null;
    log_seq: number;
    updated_at: number;
}

/** 老快照文件路径（与已删除的 session-file.ts 同一命名规则） */
function legacySnapshotPath(dataRoot: string, chatId: string, botId: string): string {
    return join(dataRoot, 'sessions', `${safeName(chatId)}__${safeName(botId)}.json`);
}

/**
 * 把旧格式一次性迁到 `.jsonl`，然后 **DROP TABLE session_state**。
 *
 * 旧格式有两层：表里的 `entries` 正文，和 2026-11-28 搬到文件后的 `.json`。
 * 迁移判据：journal 已存在 ⇒ 跳过（新格式优先）；表里有正文 ⇒ 用它；否则读 `.json`。
 * 写成功才删 `.json`；坏 JSON 保留成 `.broken`（不静默丢）。
 */
export function migrateLegacySessionState(db: DbWriter, dataRoot: string): LegacySessionMigration {
    const hasTable = db
        .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'session_state'")
        .get();
    if (hasTable === undefined) return { migrated: 0, skipped: 0, dropped: false };

    let rows: LegacySessionRow[] = [];
    try {
        rows = db.prepare('SELECT * FROM session_state').all() as unknown as LegacySessionRow[];
    } catch (error) {
        throw journalMigrationFailed('读旧 session_state 失败', error);
    }

    let migrated = 0;
    let skipped = 0;
    for (const row of rows) {
        const chatId = String(row.entity_id);
        const botId = String(row.bot_profile_id);
        const file = sessionJournalPath(dataRoot, botId);
        if (existsSync(file)) {
            skipped += 1;
            continue;
        }

        let entries: TranscriptEntry[] | undefined;
        let source: string | undefined;
        const raw = String(row.entries ?? '');
        if (raw.trim() !== '') {
            source = raw;
        } else {
            const legacy = legacySnapshotPath(dataRoot, chatId, botId);
            if (!existsSync(legacy)) {
                skipped += 1;
                continue;
            }
            try {
                source = readFileSync(legacy, 'utf8');
            } catch (error) {
                throw journalMigrationFailed(`读旧快照失败：${legacy}`, error);
            }
        }
        try {
            const parsed: unknown = JSON.parse(source);
            if (!Array.isArray(parsed)) throw new Error('entries 不是数组');
            entries = parsed as TranscriptEntry[];
        } catch (error) {
            // 坏 JSON 不丢：留一份原文，人还能捞。捞不出来就停 —— 不能「迁完再丢」。
            try {
                writeFileSync(`${sessionJournalPath(dataRoot, botId)}.broken`, source, 'utf8');
            } catch (writeError) {
                throw journalMigrationFailed(`坏会话原文也写不出：${chatId} / ${botId}`, writeError);
            }
            journalLog.emit({
                severityNumber: SeverityNumber.WARN,
                body: '会话 JSON 已损坏，原文留在 .broken',
                attributes: { chatId, botId },
                exception: error,
            });
            skipped += 1;
            continue;
        }

        try {
            writeAtomic(
                file,
                line(
                    checkpointOf({
                        turn: Number(row.turn),
                        collapsed: Number(row.collapsed),
                        entries,
                        // 这里是**旧表迁移**：chatId 就在手上，所以能直接落成「按房间」的水位
                        // （老语义 `log_seq` 本来就是「这个房间读到哪」）
                        logSeqs: { [chatId]: Number(row.log_seq ?? 0) },
                        ...(row.usage === null || row.usage === undefined
                            ? {}
                            : { usage: JSON.parse(String(row.usage)) as TokenUsage }),
                    }),
                ),
            );
            const legacy = legacySnapshotPath(dataRoot, chatId, botId);
            if (existsSync(legacy)) rmSync(legacy, { force: true });
            migrated += 1;
        } catch (error) {
            // 写不出来就**别 DROP 表**：下一次启动重试，旧数据还在。
            throw journalMigrationFailed(`迁移会话失败：${chatId} / ${botId}`, error);
        }
    }

    // 走到这里说明没有写失败：可以安全退役旧表。
    try {
        db.exec('DROP TABLE session_state');
    } catch (error) {
        throw journalMigrationFailed('删除旧 session_state 失败', error);
    }
    return { migrated, skipped, dropped: true };
}

/** 迁移失败 = 启动失败：宁可起不来，也不要带着「表已删、文件没写成」的库继续跑 */
function journalMigrationFailed(message: string, cause: unknown): Error {
    const detail = cause instanceof Error ? cause.message : String(cause);
    const error = new Error(`${message}（${detail}）`, { cause });
    Object.assign(error, { code: 'session/journal-migrate-failed' });
    return error;
}

/**
 * 把某个 bot 的会话文件改成**新 bot id** 的名字（u238：`bots.id` 换成领域 id）。
 *
 * 只改文件名：文件里是**引用**（按 botId 索引），而正文（工具输出、旧结论里的老 id）
 * 是当年的原话，不改写。目标名已存在时保留 turn 大的那份、另一份删掉 ——
 * 撞名只会在「同一个领域曾经有两个 bot 行」时发生。
 */
export function renameSessionJournalFile(dataRoot: string, fromBotId: string, toBotId: string): { renamed: number } {
    const from = sessionJournalPath(dataRoot, fromBotId);
    const to = sessionJournalPath(dataRoot, toBotId);
    if (from === to || !existsSync(from)) return { renamed: 0 };
    if (!existsSync(to)) {
        renameSync(from, to);
        return { renamed: 1 };
    }
    // 撞名：比 turn（取文件里最大的那条，见 turnOfJournal），大的留下
    if (turnOfJournal(from) > turnOfJournal(to)) {
        rmSync(to, { force: true });
        renameSync(from, to);
    } else {
        rmSync(from, { force: true });
    }
    return { renamed: 1 };
}
