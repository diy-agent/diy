// server/app.ts —— diy2 的 HTTP/SSE 适配层：**只产出 handler，不 listen**。
//
// 领域逻辑全在 `BotRuntime`（entity-runtime/src/room.ts）：成员、路由、结论、
// 回合与顺序、会话池、压缩。这里只做四件事：
//   1. 解析请求 / 回 JSON
//   2. 房间订阅（同一房间多个请求共享一条 SSE）
//   3. 把 BotRuntime 的事件转成 SSE
//   4. 进程内的房间与 bot 装配（种子数据）
//
// 为什么不再是「import 即 listen」（##dev-app 构建对齐）：老写法把「监听哪个端口 / 读哪个
// 数据根 / 要不要静态服务」焊死在模块顶层，于是三个入口（bin/diy2、tsx 直跑、vite）各写一份
// 装配逻辑，端口散在 5 处。现在端口 / 数据根 / 变体只从 `./config` 来（唯一真源），
// 监听由调用方做：`server/index.ts`（生产）、`server/dev.ts`（单端口 dev）、`bin/diy2`（全局命令）。

import { type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';

import { cwdOfRoom } from './cwd';
import { readBody } from '@diy-agent/skills';
import { createRepoFileHandler, type RepoFileHandler } from './repo-files';
import { githubRepoOf } from './git-repo';
import { createStaticHandler, type StaticHandler } from './static';
import { botIdentitiesOf } from './bot-identities';
import { acceptsImagesOf, publishSpecVersion, seedBuiltinSpecs, specsRoot } from '@diy-agent/entity-runtime';
import { BUILTIN_FLOWS, BUILTIN_SPEC_NAMES, createFlowHost } from './flow';
import { createRpcSocket, type RpcStreamInfo } from './rpc';
import type { RecentSpanEntry } from './span-ring';
import { configureSlowLog, startLoopLag, timed, type LoopLagMonitor } from './loop-lag';
import { startCpuProfileWatch, type CpuProfileWatch } from './profile-watch';
import { httpRouteOf, recordHttpRequest, renderPrometheus } from './prom-metrics';
import { inspectTurn } from './inspect';
import { seriesOf, stepOf, turnOf as readTurnOf, turnsOf } from './traces-read';
import { monitorConfigOf, type MonitorConfig } from './monitor-config';
import { listServices, logPath, restartService, serviceLog, startService, stopService, updateServiceConfig } from './services';
import { footprintOf, healthLine, healthOf, isContainerSpan, type SlowItem } from './health';
import { restartStats } from './boot-history';
import { recentSpansFromDisk } from './trace-disk';
import { readRawRequest } from './raw-request-log';
import { contentDirOf, recordRequest as recordContentRequest, sweepContent } from './content-store';
import { pruneDebugLogs } from './retention';
import { dbHoldersOf, describeDbHolders, probeWriteLock } from './db-holder';
import type { Tracing } from './trace';
import { serveInlineText, serveToolOutput } from './tool-output-read';
import { CHAOS_PRESETS, type DevChaos } from './dev-chaos';
import { recordDuration, wrapHandlers } from './metrics-registry';
import { APP_ID, type Diy2Config } from './config';
import { openLog } from './log';

import {
    BotRuntime,
    TOOL_RESULT_OFFLOAD_CHARS,
    createJobRegistry,
    createCachedTurnLookup,
    defaultModelKeyOf,
    modelProviders,
    newEntityId,
    openStore,
    snapshotAvailable,
    skillCatalogOf,
    sourceQuotesOf,
    unitBoard,
    validateStages,
    unitsContextText,
    usageSummary,
    type RunCodeHost,
    withSourceQuotes,
} from '@diy-agent/entity-runtime';
import type { CompactEvent, FlowRun, BotRuntimeDeps, ChatEvent, Store } from '@diy-agent/entity-runtime';
import {
    ChannelClientBinding,
    ChannelServerBinding,
    _flattenRouter,
    createMemTransportPair,
    createTypedClient,
    type HandlersOf,
} from '@diy-agent/rpc';
import { createBlobStore, parseAttachmentRef, parseAttachmentRefs } from '@diy-agent/attachment';
import { apiHelpOf, defaultCodeRuntime } from '@diy-agent/code-runtime';
import { METHOD_DESC, diy2Api } from '@diy-agent/protocol';
import {
    refreshSnapshot as pullModelsSnapshot,
    runtimeSnapshotAge,
    startSnapshotRefresh,
} from '@diy-agent/models-dev-snapshot';
import { botPhaseOf, needsAttentionOutcome } from '@diy-agent/protocol';
import type {
    ActivityFrame,
    AskAnswer,
    AskQuestionAnswer,
    AskRequest,
    Author,
    Bot,
    BotRow,
    BotPhase,
    Item,
    JobRunRow,
    ModelConfigSnapshot,
    Chat,
    ChatMember,
} from '@diy-agent/protocol';
import {
    availableProviders,
    removeAccount as dropAccount,
    removeProvider as dropProvider,
    renameAccount as relabelAccount,
    saveAccount as writeAccount,
    saveDefaultModel as writeDefaultModel,
    readVisionModel,
    saveVisionModel as writeVisionModel,
    saveProvider as writeProvider,
} from '@diy-agent/model-catalog';
import { recoverAll } from './resume';

/** 装配层（index / dev）已经装好 provider；这里取句柄。未装时是 noop，不报错。 */
const log = openLog('app');

/**
 * `database is locked` 到底意味着什么（只给 SQLite 的写锁判断，别的一律不管）。
 *
 * 为什么值得单独解释：它的缺省 `busy_timeout` 是 0，所以「另一个进程刚提交」与
 * 「另一个进程一直占着」在客户端看起来一模一样 —— 都是这四个字。
 */
function dbLockHintOf(error: unknown): string | undefined {
    const message = error instanceof Error ? error.message : String(error);
    if (!/database is locked|SQLITE_BUSY/i.test(message)) return undefined;
    return (
        'SQLite 写锁被别的连接占着（另一个 diy2 实例 / 命令 / 迁移脚本在写同一份库）；' +
        '若已经等过 5 秒仍失败，说明对方是长事务或卡住的进程 —— 先查 `lsof <home>/diy2.db`'
    );
}

/**
 * 新房间 / 新 bot 落库时的模型值：`model.yaml` 的 `defaultModel`，**没配置就存空串**。
 *
 * 曾经这里存的是一个占位 key（`none@none/none`）—— 想靠它把「没配置」变成一次响亮失败。
 * 真跑起来才发现它是**会被写进 sqlite 的**：房间和 bot 的行比配置活得久，于是后补了
 * model.yaml 之后那些行仍然指着占位 key，发不出去、界面上还显示成真的模型名（实测：
 * 「none · none@none」，看着像配好了）。
 *
 * 现在的口径：**行里只存人选的**，空串 = 用目录的 defaultModel（解析在 `modelOf` 里）。
 * 这样配置后补也能「自愈」 —— 行不用动，缺省在发送时现算。
 */
function persistedDefaultModelKey(): string {
    return defaultModelKeyOf() ?? '';
}
/**
 * 配置页的整页快照（`diy2.models.config`，也是每个写方法的回包）。
 *
 * 与 `models.list` 分开的理由写在协议里（一个要「现在能选什么」、一个要「目录里还有什么」）。
 * 这里**永不含 key 值** —— 账号只有名字 / 填没填 / 字符数，那是 catalog 读侧的硬边界。
 */
function modelConfigView(): ModelConfigSnapshot {
    const defaultModelKey = defaultModelKeyOf();
    const visionModelKey = readVisionModel(config.home) ?? undefined;
    return {
        home: config.home,
        modelConfigPath: config.modelConfigPath,
        snapshotMissing: !snapshotAvailable(config.home), // sync-io-ok: 用户文件或包内快照，任一在就算有
        ...(defaultModelKey === undefined ? {} : { defaultModelKey }),
        ...(visionModelKey === undefined ? {} : { visionModelKey }),
        providers: availableProviders(config.home).map((provider) => ({
            id: provider.providerId,
            name: provider.name,
            kind: provider.kind,
            configured: provider.configured,
            ...(provider.api === undefined ? {} : { api: provider.api }),
            ...(provider.npm === undefined ? {} : { npm: provider.npm }),
            envKeys: [...provider.envKeys],
            ...(provider.doc === undefined ? {} : { doc: provider.doc }),
            accounts: provider.accounts.map((account) => ({
                name: account.name,
                configured: account.configured,
                env: account.env,
                ...(account.chars === undefined ? {} : { chars: account.chars }),
            })),
            models: provider.models.map((model) => ({
                id: model.id,
                name: model.name,
                ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
                ...(model.maxOutputTokens === undefined ? {} : { maxOutputTokens: model.maxOutputTokens }),
                ...(model.cost === undefined ? {} : { cost: model.cost }),
                ...(model.costSource === undefined ? {} : { costSource: model.costSource }),
                ...(model.reasoning === undefined ? {} : { reasoning: model.reasoning }),
                ...(model.capabilities === undefined ? {} : { capabilities: model.capabilities }),
                enabled: model.enabled,
            })),
        })),
    };
}

/** 写方法的入参口径：宽容取字段，类型不对就让下游（catalog）报错 —— 它才是 YAML 的主人 */
function argsOf(input: unknown): Record<string, unknown> {
    return typeof input === 'object' && input !== null && !Array.isArray(input)
        ? (input as Record<string, unknown>)
        : {};
}

function textArg(args: Record<string, unknown>, field: string): string {
    const value = args[field];
    if (typeof value !== 'string') throw new Error(`${field} 必须是字符串`);
    return value;
}

/** 提问卡草稿：提问早就有了结局（或从时间线上消失）这么久，就不再算"未提交输入" */
const ASK_DRAFT_TTL = 30 * 60 * 1000;
/** 对话框草稿：synthetic owner 不随房间级联删，超过这么久没人再来就清掉 */
const DIALOG_DRAFT_TTL = 7 * 24 * 60 * 60 * 1000;
const HUMAN: Author = { id: 'human:我', name: '我', color: '#9ca3af', role: 'human' };

/**
 * 批量重试发的那句话。
 *
 * 跟 `endItems` 里给的 advice 同一措辞（「说「继续」接上」）—— 用户看到的建议和真的按下
 * 去发出去的是同一句话，否则「它说让我说继续，我点重试，结果发了别的东西」。
 */
const RETRY_TEXT = '继续';
const COLORS = ['#7cc4ff', '#f7b267', '#a3e635', '#f472b6', '#c084fc', '#38bdf8'];

/**
 * 装配期状态：原本是模块顶层的 const（import 即装配 → import 即 listen）。
 * 现在由 `createDiy2App(config)` 一次写入 —— 一个进程只装一次（dev 改服务端代码靠重启进程，
 * 不靠热替换），所以模块级 let 足够；把 700 行闭包化只会淹掉真正的改动。
 */
let config: Diy2Config;
let store: ReturnType<typeof openStore>;
/**
 * 模型请求最底层 fetch 的装饰器（dev 的故障注入；生产恒为 undefined）。
 *
 * 为什么放模块级：`botOf()` 是模块级函数，房间是**惰性**装配的
 * （第一次跑 turn 才建 session），而这一个值在 `createDiy2App` 一开头就定了 —— 之后建的
 * 房间都能读到。dev 关掉注入后新起的房间拿到的就是原样 fetch。
 */
let decorateFetch: ((next: typeof globalThis.fetch) => typeof globalThis.fetch) | undefined;
/**
 * 原始请求体的落盘目录（u49）。**本地专用，绝不外送** —— 它是「史料」，不是观测。
 * 缺省 undefined = 不记（测试装配不必碰磁盘）。
 */
let rawRequestDir: string | undefined;
/**
 * dev 的故障注入器（生产恒为 undefined）。
 *
 * 与 `decorateFetch` 分开：装饰器进房间装配（稳态），注入器只挂在 RPC 上（运行时可变）。
 * 见 `./dev-chaos` 文件头。
 */
let devChaos: DevChaos | undefined;

/** 取 dev 注入器；生产实例上它就是没绑（报一句人话，别让人对着 `undefined.xxx` 猜） */
function devChaosOrThrow(): DevChaos {
    if (devChaos === undefined) {
        throw new Error('这个实例没有故障注入（只有 `./sha.sh dev` / `lab` 起的 dev 实例才有）');
    }
    return devChaos;
}
let serveStatic: StaticHandler | undefined;
/** 仓库文档（`/repo/docs/plans/x.md`）：产物里那些**仓库相对路径**要有个能点的 URL */
let serveRepoFile: RepoFileHandler | undefined;
/** `/api/info` 的回包工厂（由 `createDiy2App` 装配：端口要问调用方，模块层答不出） */
let info: () => Diy2AppInfo;
/** 事件循环延迟监控（./loop-lag）：`/api/metrics` 读它，close 时停 */
let lagMonitor: LoopLagMonitor | undefined;
/** 卡顿期间的 CPU profile（./profile-watch）：只在有 lag 时落盘，close 时停 */
let cpuProfileWatch: CpuProfileWatch | undefined;
/** 目录快照定时刷新（./models-dev）：关服时停 */
let stopSnapshotRefresh: (() => void) | undefined;

// ─── 房间装配 ─────────────────────────────────────────────────────

/** roomId → 聚合根（房间的领域对象） */
let bots = new Map<string, BotRuntime>();
/**
 * 后台作业账本：**进程级一张表**（`bash(background)` 起的 run 与 `job` 工具查的是同一份）。
 * 收口通知按归属串 `<roomId>#<botId>` 回到对应房间 —— 房间不在（已删 / 别的进程起的）就静默。
 */
let jobs: ReturnType<typeof createJobRegistry>;
/**
 * `run_code` 的执行器 + 进程内 RPC client。
 *
 * **模块级**而不是 `createDiy2App` 里的局部量：`botOf` 是模块级函数（被 `bootstrapBots()` 提前调），
 * 房间的工具集是惰性装配的（第一次 turn 才 `toolsFor`），所以这里只要在首个 turn 之前
 * 赋值就够——赋值点在建完 handlers 之后（那时才拿得到 `bindDiy2Api`）。
 */
let codeHost: RunCodeHost | undefined;
/**
 * 话题上推的帧：房间领域事件 + 传输层的收尾帧 + 观测的 span。
 *
 * `done` 不属于房间（`ChatEvent` 里剔除它），它是「这条话题到头了」的传输层信号 ——
 * 以前「一条流一个房间」时靠关连接表达，现在连接是共用的，只能靠帧说。
 *
 * `trace` 也不进 `ChatEvent`：那是房间的**领域**事件（消息 / 投递 / 提问），而 span 是观测
 * （外部后端、CLI、内存环都在读）。它只是**借用**这条按房间分好的订阅通道
 * —— 用户 2026-12-09：「那个会话就观测哪个会话的 session 事件」。
 */
type ChatFrame = ChatEvent | { kind: 'done' } | { kind: 'trace'; span: RecentSpanEntry };

/**
 * 一条房间事件的去向。以前它就是「一个 ServerResponse = 一条连接」，于是
 * 「谁在看这个房间」和「谁占着一条连接」是同一件事 —— 多页工作台必然撑爆连接数。
 * 现在它只是个函数：多路复用的那条连接把它写成一帧带话题的 SSE（见 ./stream）。
 */
type Sink = (event: ChatFrame) => void;
let subscribers = new Map<string, Set<Sink>>();

function attach(roomId: string, sink: Sink): () => void {
    let set = subscribers.get(roomId);
    if (set === undefined) {
        set = new Set();
        subscribers.set(roomId, set);
    }
    set.add(sink);
    /*
     * 首帧 = **当前进展**（2026-12-13）。
     *
     * `progress` 事件只在事实变化时发（换了一个 await / 心跳翻转 / 跨阈值档），
     * 所以刚打开的页面 / 重连的客户端**拿不到当前值** —— 实测那就会退化成
     * 「本轮跑了 ≥180s 就报疑似卡住」（13 分钟的活轮次一进页面就中招）。
     * 与 `attachActivity` 的「首帧就是当前快照」同一条道理。
     */
    for (const row of bots.get(roomId)?.progressFacts() ?? []) {
        sink({
            kind: 'progress',
            botId: row.botId,
            turnId: row.turnId,
            awaiting: row.fact.awaiting,
            step: row.fact.step,
            ...(row.fact.toolStartedAt === undefined ? {} : { toolStartedAt: row.fact.toolStartedAt }),
            idleMs: row.fact.idleMs,
            alive: row.fact.alive,
            stage: row.stage,
        });
    }
    return () => {
        set?.delete(sink);
        if (set !== undefined && set.size === 0) subscribers.delete(roomId);
    };
}

function broadcast(roomId: string, payload: ChatFrame): void {
    for (const sink of subscribers.get(roomId) ?? []) sink(payload);
}

// ─── 全局活动（实例级，不属于任何房间）───────────────────────────

/**
 * 「谁在跑」的实例级订阅者。与 `subscribers` 分开：那张表按房间分，这张是全实例一条流。
 */
let activitySinks = new Set<(frame: ActivityFrame) => void>();
/** 上一次推过的内容（序列化后）：running 与作业起停会撞在一起，内容没变就别发 */
let lastActivityKey = '';

/**
 * 这一刻的活动快照：有成员在跑的房间 + 在跑的作业数。
 *
 * 两个真源都是**已经算好的**（`actor.runningBots()` / `jobs.list()`），这里不另算一套 ——
 * 房间流与作业账本各说自己那半，这个函数只负责把它们汇成一条给标题栏的帧。
 */
function activityFrame(): ActivityFrame {
    /*
     * **只报「已经激活」的房间**（2026-12-08 懒建之后）。
     *
     * `rooms` 从「全集」退化成「已激活的缓存」：没激活的房间连 actor 都没有，
     * 也就**不可能有 bot 在跑**（在跑的前提是先被激活去跑）。所以这里遍历 `bots.values()`
     * 是正确且廉价的 —— 不要去 `store.listChats()` 再逐个懒建，那等于把懒建又变回全量构造。
     */
    return {
        kind: 'activity',
        rooms: [...bots.values()]
            .map((actor) => ({ id: actor.spec.id, botIds: actor.runningBots() }))
            .filter((row) => row.botIds.length > 0),
        jobs: jobs.list().filter((run) => run.state === 'running').length,
    };
}

/**
 * 推一次全局活动。**没人订阅就算也不算**（不留 lastActivityKey，下次有人来时任它真值）。
 *
 * 新订阅者的首帧由 `attachActivity` 自己给，不依赖这里 —— 两条路才是「打开页面就有数」。
 */
function broadcastActivity(): void {
    if (activitySinks.size === 0) return;
    const frame = activityFrame();
    const key = JSON.stringify(frame);
    if (key === lastActivityKey) return;
    lastActivityKey = key;
    for (const sink of activitySinks) sink(frame);
}

function attachActivity(sink: (frame: ActivityFrame) => void): () => void {
    // 首帧 = 当前快照：已经有一轮在跑时新开的页面不该等到下一次变化才亮
    sink(activityFrame());
    activitySinks.add(sink);
    return () => {
        activitySinks.delete(sink);
    };
}

/**
 * 技能清单（2026-12-12）：按 cwd 持有一个 catalog。
 *
 * 为什么要缓存：输入框每开一次 `+` 菜单 / 打一下 `/skill` 就会问一次，而技能目录可能
 * 挂在网络盘或大仓库上 —— 每次重扫等于把扫盘压到交互延迟上。新鲜度靠 catalog 的 30s
 * 定时兜底（装完新技能最迟半分钟出现在补全里，人反正在看）。
 */
function skillsOfCwd(
    cwd: string,
    opts: { all?: boolean } = {},
): {
    rows: Array<{ name: string; desc: string; source: string; path: string; userInvocable: boolean }>;
} {
    // 与上下文 `vars.skills`、`skill` 工具**共用一份 catalog**（#25）：两套缓存会出现
    // 「菜单里有、模型索引里没有」的窗口 —— 装完技能一边刷新、另一边还是旧的。
    const items = skillCatalogOf(cwd, join(homedir(), '.agents')).list();
    // 用户入口（`+` 菜单 / `/skill:` 补全）只列 `user-invocable` 的（#26）；
    // 展开时要能区分「没有」与「有但不可调」，所以留 all 开关
    const picked = opts.all === true ? items : items.filter((item) => item.invocation.userInvocable);
    return {
        rows: picked.map(({ name, desc, source, path, invocation }) => ({
            name,
            desc,
            source,
            path,
            userInvocable: invocation.userInvocable,
        })),
    };
}

/**
 * `/skill:<名> [args]` → 展开成 `<skill name location>` 块（2026-12-12）。
 *
 * 为什么在**服务端**展开：正文在磁盘上，渲染进程拿不到；而且展开是「这条消息的内容」
 * 而不是界面的事 —— 落库、投给模型、以后回看都该是展开后的样子（pi / opencode / dsh 同口径，
 * 三家都是把技能全文当这轮用户消息的一部分注进去，没有一家是「只插个路径让模型自己 read」）。
 *
 * 未知名字**原样发**：别把人写的字吃掉（认不出的命令就是普通文本，模型自己会看）。
 */
export async function expandSkillCommand(cwd: string, text: string): Promise<string> {
    // `/skill:` 与 `/skills:` 都收 —— 界面上写的是前者（照 pi / dsh），但两种写法都别报错
    const matched = /^\/(?:skills?):([A-Za-z0-9_.-]+)\s*([\s\S]*)$/.exec(text);
    if (matched === null) return text;
    const name = matched[1] ?? '';
    const args = (matched[2] ?? '').trim();
    // 用 all：要区分「没有这个技能」与「有但 user-invocable: false」——后者该给人一句解释，
    // 静默返回原文会让用户以为命令没生效（#26）
    const skill = skillsOfCwd(cwd, { all: true }).rows.find((row) => row.name === name);
    if (skill === undefined) return text;
    if (!skill.userInvocable) {
        return `（技能 ${name} 标记了 user-invocable: false，不能由用户这样调用）\n\n${args}`.trim();
    }
    let body: string;
    try {
        body = readBody(await readFile(skill.path, 'utf8'));
    } catch {
        // 文件在但读不了（权限 / 正好被删）：说清楚，别让模型对着一个空块编
        return `（技能 ${name} 的文件读不了：${skill.path}）\n\n${args}`.trim();
    }
    const block = [
        `<skill name="${name}" location="${skill.path}">`,
        `相对路径（scripts/、references/）相对这个技能目录：${skill.path.replace(/\/SKILL\.md$/, '')}`,
        '',
        body,
        '</skill>',
    ].join('\n');
    return args === '' ? block : `${block}\n\n${args}`;
}

/** 房间的工具默认目录（回退链在 `cwd.ts`，那里是纯函数、有单测） */
function cwdOf(spec: Chat): string | undefined {
    return cwdOfRoom(spec, {
        launchDir: config.workDir,
        // 查库而不是查 `rooms`：父项目 / owner 可能没被激活（2026-12-08 懒建后必须）
        roomData: (roomId) => store.listChats().find((room) => room.id === roomId),
        // `workspace` 是 `string | null`，而 CwdDeps 只说「没有」= undefined（null 归一掉）
        projectDir: (projectId) => store.projectOf(projectId)?.workspace ?? undefined,
        taskDir: (taskId) => store.taskOf(taskId)?.workspace ?? undefined,
    });
}

/** 关系里「另一边」怎么显示：任务 `#12 标题`、项目名字、其它实体（未来的插件类型）退回 id */
function labelOf(id: string): { label: string; type: string } {
    const task = store.taskOf(id);
    if (task !== undefined) return { label: `#${task.number} ${task.title}`, type: 'task' };
    const project = store.projectOf(id);
    if (project !== undefined) return { label: project.name, type: 'project' };
    return { label: id, type: store.entityOf(id)?.type ?? 'unknown' };
}

/**
 * 目录 → GitHub 仓库（`owner/repo`）。缓存的是「这个目录属于哪个仓」—— 项目目录不变，
 * 命中率接近 100%；读一次 `.git/config`（异步，不碰同步 IO 的硬约束）。
 *
 * 为什么不在前端解析：浏览器拿不到 `.git`。为什么不在启动时一次性读完：新项目 / 新任务
 * 的房间是创建时才出现的，所以投影时「没学过就学一次」。
 */
const repoByDir = new Map<string, string | undefined>();

/** 学一个目录的仓库归属；学完把结果回填到所有同目录的房间（下次投影就带上 `data.repo`） */
function learnRepoOf(dir: string): void {
    if (repoByDir.has(dir)) return;
    repoByDir.set(dir, undefined); // 占位：并发投影只读一次
    void githubRepoOf(dir).then((repo) => {
        repoByDir.set(dir, repo);
        if (repo === undefined) return;
        for (const room of store.listChats()) {
            if (room.data['dir'] === dir) room.data['repo'] = repo;
        }
    });
}

/**
 * 补 `data.repo`（目录 → GitHub 仓库）。正文里的 `PR #n` 引用要靠它生链接：
 * 不同项目在不同仓库，硬编码一个仓库名 = 别的项目里点开就是错的（用户 2026-12-10 报）。
 *
 * 两个调用点：`adoptDerived`（建 actor 时）与 `chat.list`（懒建后列表直接从库投影，
 * 不经过 actor —— 只走前者的话侧栏里的房间永远没有 repo）。
 */
function adoptRepo(spec: Chat): void {
    // 任务自己的 dir 优先；没填（新建任务的窗口 / 工作区为空）就用**所属项目**的目录 ——
    // 任务和项目在同一个仓时，PR 引用本来就该指那个仓。
    let repoDir = typeof spec.data['dir'] === 'string' && spec.data['dir'] !== '' ? spec.data['dir'] : undefined;
    if (repoDir === undefined && spec.type === 'task') {
        const projectId = spec.data['projectId'];
        if (typeof projectId === 'string') repoDir = store.projectOf(projectId)?.workspace ?? undefined;
    }
    if (repoDir === undefined) return;
    if (!repoByDir.has(repoDir)) learnRepoOf(repoDir);
    const repo = repoByDir.get(repoDir);
    if (repo !== undefined && spec.data['repo'] !== repo) spec.data['repo'] = repo;
}

/**
 * 把**库侧派生**的只读字段抄回内存 spec（`Chat.data.number` / `data.taskDir`）。
 *
 * 这两个值都不是调用方给的，而只能由 store 算出来：
 * · `number` —— `counters` 在**落库那一刻**才发号（永不回收）；
 * · `taskDir` —— 由创建日派生（`<数据根>/tasks/<日期>/<id>`，不落库）。
 * 而内存那份 `Chat` 是 server 手写的投影（`create` / `bootstrapBots`），手写的地方不可能知道它们。
 * 不抄回来的话，`chat.list` 给出的任务就一直缺这两个键 —— 侧栏没有 `#号`（UI 读
 * `data.number`，见 entity-chat 的 `taskNumberOf`）、详情面板的「任务目录」显示「—」；
 * 重启时 `bootstrapBots()` 从库里重读才补上。用户报的「新任务没有 number」就是这个窗口
 * （库与磁盘上的 `task.md` 一直是对的，所以只有界面上看得见）。
 */
function adoptDerived(spec: Chat): void {
    adoptRepo(spec);
    if (spec.type !== 'task') return;
    const task = store.taskOf(spec.id);
    if (task === undefined) return;
    if (spec.data['number'] !== task.number) spec.data['number'] = task.number;
    const dir = store.taskDirOf(spec.id);
    if (dir !== undefined && spec.data['taskDir'] !== dir) spec.data['taskDir'] = dir;
}

/**
 * 这个房间里能不能「再起一个工作流」（u35）。
 *
 * 工作流房里跑的是某个阶段的执行者 —— 给它 `start_workflow` 工具等于允许套娃：
 * 人看到的是「我在跑的工作流自己又开了一条」，而动因藏在它的某一轮里。
 * 判据按房间类型收，而不是靠提示词嘱咐「别这么做」。
 */
export function allowsStartWorkflow(type: Chat['type']): boolean {
    return type !== 'workflow';
}

function botOf(spec: Chat): BotRuntime {
    let actor = bots.get(spec.id);
    if (actor === undefined) {
        const cwd = cwdOf(spec);
        const deps: BotRuntimeDeps = {
            spec,
            store,
            // dev 的故障注入（缺省不传 = 产品路径不变）：从宿主一路透传到 `modelOf` 的 fetch
            ...(decorateFetch === undefined ? {} : { decorateFetch }),
            // 原始请求体（u49）：旁路落盘，写失败只记 stderr，不影响模型调用
            ...(rawRequestDir === undefined
                ? {}
                : {
                      onRawRequest: (capture) => {
                          // 正文仓（##75）：内容寻址 + 每请求 manifest。旧格式不再写，
                          // 旧目录按同一份 5GB 预算滚动淘汰（见 sweepContent）。
                          recordContentRequest(config.home, capture);
                      },
                  }),
            // 身份表 = 出生模板（老库 / 还没跑 028 时成员仍用 profile id）+ 领域实例
            // （`bot-<领域>`，2026-11-29 起房间成员的默认口径）。两个 id 空间并存：
            // 实例只覆盖 identity，名字 / 颜色 / 人格 / 模型仍从它的 profile 继承。
            bots: () => botIdentitiesOf(store),
            emit: (event) => {
                broadcast(spec.id, event);
                // turn 起停 = 全实例「谁在跑」的开销点：标题栏那颗图标与侧栏每一行都靠这个
                if (event.kind === 'running') broadcastActivity();
                /*
                 * 工作流的接力钩子（2026-12-05 修回）。
                 *
                 * 迁移 051 删旧表时这里被摘掉了，注释写着「新版由 submit_step_result 驱动」。
                 * 那句话只对「bot 交了结论」的场景成立 —— 不交结论时整条链就断了：
                 * 实测 fl-01a2457a 的 bot 跑了 34 分钟一直没调 submit_step_result，
                 * 于是 run 永远停在原地。
                 *
                 * 现在把它接回来，但**语义变了**：不猜「下一步该谁」，只把「这一轮结束了」
                 * 这个事实交给引擎，由引擎看 run 状态决定（见 `onTurnEnd`）。
                 */
                if (event.kind === 'turn.end' && spec.type === 'workflow') {
                    void flowOf()
                        .onTurnEnd({ roomId: spec.id, botId: event.botId, reason: String(event.reason) })
                        .catch((error: unknown) => {
                            console.warn(
                                `[flow] turn.end 处理失败：${error instanceof Error ? error.message : String(error)}`,
                            );
                        });
                }
            },
            budget: config.compact,
            // 系统设置里的「自动压缩触发线」：thunk ⇒ 改完立刻生效，不必重建房间
            compactTriggerTokens: () => config.compact.triggerTokens,
            onCompact: (bot, event) => logCompact(spec.id, bot, event),
            // 与 `flow.templates` / `flow.specList` 同一份清单（u245）：磁盘上的自定义 spec 也要能派活
            flowTemplates: () => specChoices(),
            // bot 的「讨论 → 拆分 → 启动工作流」出口（2026-12-04）。
            // 与斜杠命令走同一个 start：units 就是工作项，originRoomId 让任务房留卡。
            startWorkflow: async (input) => {
                /*
                 * bot 的「讨论 → 启动」出口（2026-12-04 改到新版 flow）。
                 *
                 * 输入形状是需求边界（title / templateId / objective / requirements），映射成新模型：
                 * **一个 run 一个单元** —— objective + requirements 合成需求正文 `doc`，
                 * 每条需求变成一条验收项 `acceptance`。
                 *
                 * 工具原本还有一个 `items`（工作项分解，带 covers）。它在 2026-12-06 已从工具上删掉：
                 * 新模型没有工作项矩阵（表在迁移 051 删了，`flow_step_runs` 也没 unit_id），
                 * 收到也只能丢 —— 留着它只会让模型白想一遍分解。见 docs/plans/2026-12-06-workitem-vs-goal.md。
                 */
                const doc = [
                    input.objective.trim(),
                    '',
                    ...input.requirements.map((need) => `- ${need.title}（验收：${need.accept}）`),
                ].join('\n');
                const started = await flowOf().start({
                    // 这条入口的输入契约仍叫 taskId（requirements 形状，旧客户端用）
                    ownerId: input.taskId,
                    title: input.title,
                    /*
                     * 未知 spec **不静默回落**（2026-12-06 u151 修）。
                     *
                     * 早先写的是 `input.templateId in FLOW_TEMPLATE_NAMES ? input.templateId : 'dev-review'`
                     * —— 只在两个内置 id 里验，用户改过自己的 spec 之后就等于「传谁的都跑 dev-review」，
                     * 而且一声不吭。校验交给 flow.start（它知道库里有哪几条），这里原样透传。
                     */
                    specId: input.templateId,
                    doc,
                    acceptance: input.requirements.map((need) => `${need.title}（验收：${need.accept}）`),
                });
                return { runId: started.runId, roomId: started.roomId };
            },
            // 工作流步骤的结构化出口：工具调用直达引擎，不再解析正文（2026-12-01）
            stepReport: (input) => {
                // 只有新版 flow 的 room 会调这个工具（旧模型已下线）
                if (store.flowRunByRoom(input.roomId) === undefined) return;
                void flowOf()
                    .report(input)
                    .catch((error: unknown) => {
                        console.error(`[flow] 结论处理失败：${error instanceof Error ? error.message : String(error)}`);
                    });
            },
            ...(cwd === undefined ? {} : { cwd }),
            home: config.home,
            // 设备库住生产根（`~/.diy2/knowledge`），不跟着 lab 的实例根漂
            deviceHome: config.deviceHome,
            // 传 thunk 不传值：`bootstrapBots()` 建 actor 时 `codeHost` 还没赋值（见 `BotRuntimeDeps.code`）
            code: () => codeHost,
            shell: config.tools !== 'files',
            jobs: { registry: jobs },
            // 跨房间发消息（`post_room` 工具）：房间只知道自己的成员，世界地图在这里
            rooms: {
                /*
                 * 可发送目标 = **库里的全部房间**（2026-12-08 懒建后必须的）。
                 *
                 * 以前遍历 `bots.values()`：那是「已激活」的那批。启动不再预建 actor 之后，
                 * 这个清单会少掉大部分房间 —— bot 想给别的房间发消息，会看不到那些目标。
                 */
                list: (excludeRoomId) =>
                    store
                        .listChats()
                        .filter((room) => room.id !== excludeRoomId)
                        .map((room) => ({ id: room.id, name: roomTitleOf(room) })),
                post: async ({ fromRoomId, fromBotId, toRoomId, text }) => {
                    /*
                     * 目标房间**按需激活**：发消息这件事本身就要 actor 去投递，
                     * 所以这里该 `chatOf`（它会懒建）而不是只查 `bots.get`。
                     * 房间真不存在时 `chatOf` 返回 undefined —— 那时才报错。
                     */
                    const target = chatOf(toRoomId);
                    if (target === undefined) return { ok: false as const, error: `房间 ${toRoomId} 不存在` };
                    const source = chatOf(fromRoomId);
                    const bot = source?.member(fromBotId);
                    if (bot === undefined) return { ok: false as const, error: '这条消息的来源 bot 已不在房间' };
                    // 以**那个 bot**的身份发（不冒充人）：作者落库成 bot，对面看得出是谁。
                    // 来源存字段（`origin`）而不是正文前缀：前缀会被模型当正文复述，界面也没法拆。
                    // 不等对方跑完：那是「那一轮结束」才返回的，等它等于把发消息的预算耗在
                    // 等对方干活上，而且等到的只是「跑完了」—— 对方的结论并不在这里。
                    const item = await target.say({
                        text,
                        author: { id: bot.id, name: bot.name, color: bot.color, role: 'bot' },
                        // kind:'bot' —— 不许 steer 进对方的当前轮，也让人/模型看得出是另一个参与者
                        kind: 'bot',
                        origin: {
                            roomId: fromRoomId,
                            botId: bot.id,
                            name: source === undefined ? fromRoomId : roomTitleOf(source.spec),
                        },
                        awaitRecipients: false,
                    });
                    return { ok: true as const, itemId: item.id };
                },
            },
            ...(config.maxSteps === undefined ? {} : { maxSteps: config.maxSteps }),
            ...(config.bashTimeoutMs === undefined ? {} : { bashTimeoutMs: config.bashTimeoutMs }),
        };
        /*
         * **工作流房不给「再起一个工作流」的工具**（u35）。
         *
         * 2026-12-04 起「起工作流」是 bot 的一个工具（`start_workflow`），而工作流房里的 bot
         * 是那个阶段的执行者 —— 它能看见这个工具的话，会在执行阶段里另起一条 run（套娃），
         * 而人看到的是「我在跑的工作流自己又开了一条」。所以按房间类型收掉，
         * 而不是靠提示词嘱咐它「别这么做」。
         */
        if (!allowsStartWorkflow(spec.type)) delete deps.startWorkflow;
        actor = new BotRuntime(deps);
        bots.set(spec.id, actor);
        // 运行时新建的容器也要落库：不落的话重启后侧栏里就没了（消息还在，只是没入口）
        store.saveChat(spec);
        // 落库之后派生值才存在（见上）：内存 spec 是这次 list 的来源，必须当场补齐
        adoptDerived(spec);
    }
    return actor;
}

/**
 * 可选的 spec 清单（**唯一一份**）：给 bot 的 `start_workflow` 与 `flow.templates` 共用。
 *
 * 为什么不再只回内置模版（2026-12-11，u245 实测踩到）：`start_workflow` 的
 * `templates()` 以前直接列 `BUILTIN_SPEC_NAMES`，于是**自己刚在磁盘上写好的 spec 反而用不了**
 * —— 工具报「没有这个工作流模板：cleanup（可用的：dev-review / dev-review-pr）」，
 * 而 `flow.specList` 里明明有它。两个列表各读一处源，就必然对不上。
 *
 * 现在与 `specList` 走**同一条路**：磁盘最新版 → 库 → 内置（`listSpecIds` + `specOf`）。
 * 读不出来的（目录坏了 / 解析失败）退回 id 当名字，不让整个列表炸掉。
 */
function specChoices(): { id: string; name: string }[] {
    return flowOf()
        .listSpecIds()
        .map((id) => {
            try {
                return { id, name: flowOf().specOf(id).name };
            } catch {
                return { id, name: id };
            }
        });
}

/** 新版工作流宿主（单单元 + 阶段序列，2026-12-04）：与旧的并存，写 flow_runs */
let flowHostInstance: ReturnType<typeof createFlowHost> | undefined;
function flowOf(): ReturnType<typeof createFlowHost> {
    flowHostInstance ??= createFlowHost({
        store,
        home: config.home,
        botOf,
        newEntityId,
        sayAsBot: async (roomId, botId, text, meta) => {
            let actor = bots.get(roomId);
            // 成员自愈（2026-12-05 实测踩到）：成员现在由 `membersOf` 现派生（2026-12-10 删了
            // `room_members`），所以只要重建 actor 就能拿到最新名单 —— 不再需要「先写库再重建」。
            if (actor === undefined || actor.member(botId) === undefined) {
                const room = store.listChats().find((item) => item.id === roomId);
                if (room !== undefined) {
                    bots.delete(roomId);
                    actor = botOf({ ...room, members: membersOf(room.id, room.type) });
                }
            }
            if (actor === undefined) return;
            const bot = actor.member(botId);
            if (bot === undefined) {
                console.warn(`[flow] 发不出去：${botId} 不在房间 ${roomId}`);
                return;
            }
            await actor.say({
                text: `@${bot.name} ${text}`,
                author: { id: 'workflow', name: '工作流', color: '#a1a1aa', role: 'system' },
                kind: 'system',
                recipients: [bot.id],
                scope: 'room',
                ...(meta === undefined ? {} : { workflow: meta }),
                awaitRecipients: false,
            });
        },
        /*
         * 事件消息（进上下文但不叫醒）—— 与账本 / journal 事件同一条通道 `sayEvent`。
         *
         * 与 `saySystem` 分开的理由见 FlowHostDeps 的注释：`saySystem` 是「给界面看的通知」，
         * 这个是「环境变了，模型下一轮要看到」。workflow 的 spec 推送用它（用户 2026-12-06 选）。
         */
        saySystemEvent: async (roomId, text) => {
            const actor = bots.get(roomId);
            if (actor === undefined) return;
            await actor.sayEvent({
                text,
                author: { id: 'system:workflow', name: '工作流', color: '#a1a1aa', role: 'system' },
            });
        },
        saySystem: async (roomId, text) => {
            const actor = bots.get(roomId);
            if (actor === undefined) return;
            await actor.say({
                text,
                author: { id: 'workflow', name: '工作流', color: '#a1a1aa', role: 'system' },
                kind: 'system',
                scope: 'ui',
                quiet: true,
            });
        },
        sayHuman: async (roomId, text) => {
            const actor = bots.get(roomId);
            if (actor === undefined) return;
            // `role` **必须显式给 human**：信封的 `chat[].from` 就靠它（缺了会被当成 agent，
            // 于是模型把工作流代发的人类指令看成“另一个 bot 说的”）。原先这里是 `as never` 敷衍掉的。
            await actor.say({
                text,
                author: { id: 'human:我', name: '我', color: '#f59e0b', role: 'human' },
                quiet: true,
            });
        },
        updateRoomData: (roomId, data) => {
            const actor = bots.get(roomId);
            if (actor === undefined) return;
            actor.update({ data });
        },
        refreshRoom: (roomId) => {
            const room = store.listChats().find((item) => item.id === roomId);
            if (room === undefined) return;
            bots.delete(roomId);
            botOf(room);
        },
        isRoomBusy: (roomId) => bots.get(roomId)?.busy() === true,
        // 判死的「真实心跳」：这个房间最后一条消息的时刻。
        // 拿 step.updated_at 计时不行 —— 它只在 launch() 写一次，bot 干多久都不动
        // （2026-12-05 实测：bot 一直在干活，却在第 6 分钟被判「没动静」）。
        lastActivityOf: (roomId) => store.lastItemAtByRoom([roomId])[roomId],
        cancelTurn: (roomId) => {
            bots.get(roomId)?.cancel();
        },
        /**
         * 把房间成员整体设成这一批（2026-12-06，u184）。
         *
         * 推送 spec 后阶段变了，房间里的人也要跟着变：新阶段的 bot 要进来、
         * 被删阶段的 bot 要退出去（用户原话：「如果删了 node，但 bot 还留在 room，也不对」）。
         *
         * 三个细节：
         * · 成员要带 **profileId**，否则 @ 列表显示成 `bot-fl-xxx:dev` 这种 id（2026-12-05 实测）；
         * · 位置按传入顺序（任务 bot 在第一，后面按阶段顺序），@ 列表才跟阶段顺序一致；
         * · `persona` 保留原有值 —— 它是人在界面上给这个 bot 设的人格覆盖，
         *   重算成员不该把人设的东西抹掉。
         */
        setRoomMembers: (roomId, botIds) => {
            const room = store.listChats().find((item) => item.id === roomId);
            if (room === undefined) return;
            const botRows = new Map(store.listBots().map((row) => [row.id, row] as const));
            const personaOf = new Map(room.members.map((member) => [member.botId, member.persona] as const));
            const members = botIds.flatMap((botId, index) => {
                const row = botRows.get(botId);
                // 拿不到行 = 这个 bot 已被软删 / 不存在，不进成员（否则会多一个叫不出名字的幽灵）
                if (row === undefined) return [];
                const persona = personaOf.get(botId);
                return [
                    {
                        botId,
                        position: index,
                        ...(persona === undefined ? {} : { persona }),
                    },
                ];
            });
            /*
             * 房间在内存里就交给 actor（@ 列表 / 能叫醒的人立刻生效）；不在内存里什么都不用做 ——
             * 成员是 `membersOf` 现派生的，下次加载时自然读到新的（2026-12-10 起不再写 `room_members`）。
             */
            const actor = bots.get(roomId);
            if (actor !== undefined) actor.syncMember(members);
        },
    });
    return flowHostInstance;
}

/**
 * 账本里的一条 → 界面画的那一条（`diy2.jobs.list` 的项）。
 *
 * 时间基准取**现在**：运行中的那条每次拉都该长一点（界面那个秒表靠它跳），
 * 而终态的时长就定在 `endedAt` 上 —— 两者不是一个公式，不能图省事都传 startedAt。
 */
function jobRowOf(info: ReturnType<ReturnType<typeof createJobRegistry>['list']>[number]): JobRunRow {
    const now = Date.now();
    const end = info.endedAt ?? now;
    return {
        id: info.id,
        state: info.state,
        startedAt: info.startedAt,
        ...(info.endedAt === undefined ? {} : { endedAt: info.endedAt }),
        durationMs: Math.max(0, end - info.startedAt),
        command: info.command,
        ...(info.title === undefined ? {} : { title: info.title }),
        cwd: info.cwd,
        logPath: info.logPath,
        ...(info.pid === undefined ? {} : { pid: info.pid }),
        ...(info.exitCode === undefined ? {} : { exitCode: info.exitCode }),
        ...(info.signal === undefined ? {} : { signal: info.signal }),
        ...(info.error === undefined ? {} : { error: info.error }),
        // 只报「确实没人接」：true / undefined 都不写，界面只在能报警时才多一个标记
        ...(info.delivered === false ? { delivered: false } : {}),
        ...(info.origin === undefined
            ? {}
            : {
                  origin: {
                      taskUri: info.origin.taskUri,
                      ...(info.origin.turnId === undefined ? {} : { turnId: info.origin.turnId }),
                  },
              }),
    };
}

/**
 * 压缩是一等事件：改预算前先看这行。
 *
 * 2026-11-29：**摘要成没成**必须能查。此前 `summary` / `summaryError` 只挂在内存的
 * `CompactEvent` 上（最多 10 条、重启即丢），日志里也没有这两个字段 —— 于是一个房间压缩了
 * 87 次之后，「哪几次摘要失败了」在落盘层完全查不到，只能从会话里那段文本反推。
 *
 * 落盘位置是**会话日志**（`sessions/<room>__<bot>.jsonl` 的 `type:'compact'` 行），
 * 不是房间的 events 表：压缩只跟某个 bot 的这段会话相关，房间可能有多个 bot、各压各的。
 * 这里只负责把这行**也**打进日志（运维看 tail 时不必翻会话文件）。
 */
function logCompact(roomId: string, bot: Bot, event: CompactEvent): void {
    const before = `${event.before.entries}msgs/${event.before.chars}c`;
    const after = `${event.after.entries}msgs/${event.after.chars}c`;
    const usage = event.usage === undefined ? '' : ` usage=${event.usage.inputTokens}/${event.usage.outputTokens}`;
    const summaryChars = event.summary?.length ?? 0;
    const fields = {
        turn: event.turn,
        strategy: event.strategy,
        before,
        after,
        dropped: event.dropped,
        durationMs: event.durationMs,
        // 「这次有没有生成新摘要」与「失败原因」—— 压缩的有效性只看这两个字段
        summarized: event.summarized === true,
        ...(summaryChars > 0 ? { summaryChars } : {}),
        ...(event.summaryError === undefined ? {} : { summaryError: event.summaryError }),
        ...(event.usage === undefined ? {} : { usage }),
    };
    // 压缩账**不落这里**：它是会话级的（每个 bot 一份 `sessions/<room>__<bot>.jsonl`），
    // 由 `TurnEngine` 自己写 `type:'compact'` 记录（见 entity-runtime/turn-engine.ts）。
    // 房间的 events 表只放「房间里发生的事」（unit / artifact / journal），
    // 把每次压缩塞进去会让它变成运维流水，且丢掉「是哪个 bot 的会话」。
    log.info(`压缩 ${bot.name} @${roomId}`, fields);
}

/**
 * 取房间 actor：**没有就现造**（2026-12-08 懒建）。
 *
 * 为什么变了：启动时逐个房间 `new BotRuntime` 的代价是「房间数 × 每房一次会话重放」——
 * 真库 CPU profile 里 `bootstrapBots` 占启动的 **92.3%**、其中 `BotRuntime` 构造占 **90.8%**
 * （`sessionOf` 55% + `primeResumeSpend` 33.5%，两者都在重放 `.jsonl`）。
 * 而用户要的只是「把库里的列表显示出来」——列表数据全在 `store` 里，不需要 actor。
 *
 * 现在 actor 是**第一次真的要用它**（发消息 / 跑工具 / 续跑）才建。没人打开的房间
 * 一辈子不构造，会话文件一次都不读。
 *
 * 为什么允许 `rooms` 比库里的房间少：`rooms` 从「全部房间的真源」退化成
 * 「**已激活房间的缓存**」。真源是 `store.listChats()`。任何遍历「所有房间」的地方
 * （侧栏 / 活动帧 / 角色刷新）都不能再拿 `bots.values()` 当全集 —— 详见各调用点的注释。
 */
function chatOf(id: string): BotRuntime | undefined {
    const hot = bots.get(id);
    if (hot !== undefined) return hot;
    const spec = store.listChats().find((room) => room.id === id);
    /*
     * 成员得现派生（2026-12-10，`room_members` 已删）：`listChats()` 只给任务 / 项目房派生成员，
     * 工作流房的名单得由宿主按 `flow_runs` 拼 —— 直接拿库里那份当 spec，工作流房会是零成员。
     */
    return spec === undefined ? undefined : botOf({ ...spec, members: membersOf(spec.id, spec.type) });
}

/** RPC 版取房间：不存在就抛（HTTP 路由那边是 json 404，这里是异常） */
function requireRoom(id: string): BotRuntime {
    const actor = chatOf(id);
    if (actor === undefined) throw new Error(`房间不存在：${id}`);
    return actor;
}

/**
 * 工作流房间 → 它对应的 run（`flow_runs` 那一行）。非工作流房间 / 数据没跟上 → undefined。
 *
 * **只在这一个函数里认 `room.data` 的字段名**（2026-12-06 评审的回归根因）：
 * 原先 chat.send 里两处各写一遍 `actor.spec.data as { flowRunId?: string }`，投影改名成
 * `runId` 之后它们读到的恒为 `undefined` —— 于是**在工作流房间不带 @ 说话会退回任务助手**、
 * @ 人的成员自愈也不再跑，而类型系统一声没吭（`as` 断言把不存在的键变成了合法的 `undefined`）。
 * 现在两个名字都认（投影那边也两个都写），改名只需要改这里一处。
 */
export function flowRunOfRoom(store: Pick<Store, 'flowRunOf'>, room: Chat): FlowRun | undefined {
    if (room.type !== 'workflow') return undefined;
    const id = room.data['runId'] ?? room.data['flowRunId'];
    if (typeof id !== 'string' || id === '') return undefined;
    return store.flowRunOf(id);
}

/** 房间的显示名：任务标题 / 项目名（Chat 自己没有 name，见 protocol 里那段注释） */
function roomTitleOf(room: Chat): string {
    const title = room.data['title'];
    if (typeof title === 'string' && title !== '') return title;
    const name = room.data['name'];
    return typeof name === 'string' && name !== '' ? name : room.id;
}

// ─── 启动装配：角色兜底 + 把库里的房间实例化 ────────────────────

/**
 * 启动装配。**它不种任何东西**（所以也不叫 `seed` 了，2026-11-29）。
 *
 * 改名原因：原名 `seed` 与它现在干的事不符 —— 用户看到日志里一排 `seed.room[...]` 会以为
 * 进程还在种示例数据（实测问过「还有 seed？」）。现在打点前缀是 `bootstrap.`，装配汇总那行
 * 也从 `seed=…` 变成 `bootstrap=…`。
 *
 * **不种任何示例容器**：以前这里写死 `proj:diy` / `proj:cops` / `task:t-001` 三个常量，
 * 注释说「只在全新数据根里建」，实现却无条件把三个房间 `saveChat` 回去 —— 用户删掉的
 * 示例房间重启就复活。示例数据属于开发材料，住 `./sha.sh seed`（`scripts/seed-diy2-sample.mts`），
 * 启动路径只认库。
 *
 * 角色仍然是类型级的：这里保留「全新库给三类默认人格」与「某类角色被删光就补一个」两项。
 * 后者是兜底而不是示例：类型级角色为空 ⇒ 那类房间零成员 ⇒ 派生不出人、发消息没人应答。
 * 不建「每容器一个 bot」—— 老库的 35 个 bot 已由 db.ts 的 migrateBots 折成角色。
 */
async function bootstrapBots(): Promise<void> {
    // `listChats` 只取一次：原先为「修孤儿类型」和「实例化」各读了一遍（同一份数据，两次全表）。
    const rooms = timed('bootstrap.listChats', () => store.listChats(), 20);

    // 先修一遍孤儿类型：某个类型的角色被删光（手改库 / 老库迁进来的自定义类型）时，
    // 那类房间会零成员 —— 派生不出人，发消息没人应答。补一个默认角色把它救回来。

    for (const room of rooms) {
        // 成员是派生的，库里的 `room_members` 只是历史（实体级覆盖留到以后）
        const spec: Chat = { ...room, members: membersOf(room.id, room.type) };
        // 分段打点（账本 lag-boot）：真库实测这里是启动卡顿的全部来源，必须能按房间看耗时。
        // 房间数有限（十几个），label 带 id 不会造成高基数。
        timed(
            `bootstrap.room[${spec.id}]`,
            () => {
                /*
                 * `saveChat` 与成员表都不在这里写了（2026-12-10，u235 步 D）：
                 * 成员是 `membersOf` 派生的，`room_members` 已经退役。
                 * 这一段保留只为打点（真库实测这里是启动卡顿的全部来源，得能按房间看耗时）。
                 */
            },
            20,
        );
        // ── 这里**不再构造 actor**（2026-12-08，启动慢的根因）──────────────
        //
        // 以前每个房间都会 `botOf(spec)`：`new BotRuntime` 要建 TimelineLog、恢复提问、
        // **给每个成员建 session 并重放他的 `.jsonl`**、再 `primeResumeSpend()` 重放一遍。
        // 真库 CPU profile（cpu-2026-12-08T18-47-59）：
        //   bootstrapBots 92.3% → BotRuntime 构造 90.8%（sessionOf 55% + primeResumeSpend 33.5%）
        // 一份 101MB 的会话文件被 7 个房间各读一遍，于是单房 2~5 秒、整段装配 12 秒、
        // 期间事件循环卡 3~5 秒（`[diy2:lag]` 那一排）。
        //
        // 而启动期**根本不需要 actor**：侧栏要的数据全在 `store` 里，续跑也只针对
        // 少数「上次没跑完」的房间。现在 actor 由 `chatOf()` 按需懒建 ——
        // 没人打开的房间，会话文件一次都不读。
        //
        // 续跑也不在这里点火（2026-11-29 起就是）：入口在 listen 之后调 `app.resume()`。
        // 每个房间之间让出一次事件循环（2026-11-28，账本 lag-boot）：即便将来这段再长出重活，
        // 也不该一次占满事件循环。
        await new Promise<void>((resolve) => setImmediate(resolve));
    }
}

/**
 * 续跑所有房间的未投递消息（`BotRuntime.recover()`）。
 *
 * 拆出来是因为**时机**：以前它在 `bootstrapBots()` 末尾、`listen()` 之前跟着跑，于是「端口还没人
 * 能连」时三个房间的续跑已经各自 await compact() → 主请求，UI 一打开看到的就是一屏
 * 429 / 压缩日志。现在由入口在 listen 成功后调（生产 `index.ts`、dev `dev.ts`）。
 *
 * **串行**（2026-11-25）：房间一个一个续，前一个跑到收尾（`recover()` 的 Promise 在
 * 那一轮结束时 resolve）再放下一个。以前一口气全排出去，房间一多就是同一秒里十几个
 * 请求撞网关（turn 180 实测：三次启动压缩 5.8s / 6.5s / 17.3s，前两次压完仍超预算）。
 * 串行的代价是「最后一个房间要等前面都跑完」—— 但这是背景活，界面在 listen 之后
 * 就已经可用，不存在“等它才看到 UI”。
 *
 * 单个房间抛错不阻断后面：`recover()` 内部已经逐条兜住，这里再兜一层房间级的。
 */
/** 已完结投递的保留期：正文留 7 天，整行留 30 天（`pruneDeliveries`） */
const DELIVERY_TEXT_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const DELIVERY_ROW_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * 「这条未投递还算不算**上次遗留**」的窗口（2026-12-08）。
 *
 * 判据：房间最近一次产出（`entity_items` 最后一条的时刻）距今超过这个窗口，才把它算成
 * 「上次没跑完」。窗口内还有产出 ⇒ 它**此刻正在跑**，那条 `working` 是正常的在途状态，
 * 不该拿它去打扰人。
 *
 * 为什么是 2 分钟：正常一轮里工具执行、模型流式输出都可能安静一阵（长命令跑 60~90 秒很常见），
 * 而「进程死了」的特征是**再也不会有产出**。2 分钟既不会把「正在跑一条慢命令」误判成孤儿，
 * 又能在真孤儿出现后很快提示人。宁可晚 2 分钟提示，也别在正常干活时一直弹。
 */
const RECOVERY_STALE_MS = 2 * 60 * 1000;

/**
 * 看门狗的停止函数（`resume()` 里起，重复 resume 时先停旧的再起新的）。
 *
 * 为什么要在意重复：`resume()` 不是只调一次的地方（测试、以及将来可能的「热重启续跑」），
 * 每次起一条新定时器而不停旧的，会变成 N 条回路同时扫同一批 run。
 */
let stopWatchdog: (() => void) | undefined;

/**
 * 起看门狗（**不受 `--resume` 开关控制**，与 `resume()` 平级、由入口无条件调用）。
 *
 * 为什么不能塞进 `resume()`：`resumeIfEnabled` 在 `--resume off`（lab 缺省）时整个跳过，
 * 于是看门狗一起不启动 —— 实测 lab 重启后那条卡了两小时的 run 依旧 `running`，
 * 代码明明写好了却没跑起来。
 *
 * 为什么「收口卡死」不该算续跑：续跑是**替人把没做完的事推下去**（会发指令、会动分支），
 * 拿生产库副本起来时必须能关掉；而收口是**把已经不存在的执行主体标成事实**
 * （房间不忙 + 超窗口才动手），它不推进任何东西，关掉只会让界面一直显示「在跑」。
 * 两者风险不同，不该共用一个开关。
 */
function startFlowWatchdog(): void {
    stopWatchdog?.();
    try {
        stopWatchdog = flowOf().startWatchdog();
    } catch (error) {
        log.warn('看门狗启动失败（不影响启动）', { error: (error as Error).message });
    }
}

async function resume(): Promise<void> {
    // 先收拾已完结的投递（2026-11-28）：deliveries 现在自带正文，不清就是每句都按成员数
    // 永久留一份。只动终态（delivered / failed / cancelled），pending / working 一条不动。
    // 放在续跑之前：续跑时表已经瘦一圈。
    try {
        const { cleared, dropped } = store.pruneDeliveries({
            clearTextBefore: Date.now() - DELIVERY_TEXT_KEEP_MS,
            dropBefore: Date.now() - DELIVERY_ROW_KEEP_MS,
        });
        if (cleared > 0 || dropped > 0) log.info('清理已完结投递', { cleared, dropped });
    } catch (error) {
        log.warn('清理投递失败（不影响启动）', { error: (error as Error).message });
    }
    /*
     * 调试产物的保留期（2026-12-11，u243）：`log/profile` 与 `log/request` 以前没有上限，
     * 生产实测 535MB + 176MB。按**时间**清（缺省 7 天），不按体积 —— 理由见 retention.ts。
     * 只清自己认识的文件名，认不出来的一律留着。
     */
    try {
        const pruned = await pruneDebugLogs({ home: config.home });
        if (pruned.removed > 0) {
            log.info('清理过期调试产物', {
                removed: pruned.removed,
                mb: Math.round(pruned.bytes / 1024 / 1024),
            });
        }
    } catch (error) {
        log.warn('清理调试产物失败（不影响启动）', { error: (error as Error).message });
    }
    /*
     * 正文仓的体积纪律（##75，用户 2026-12-12：5GB 上限、滚动淘汰、至少保留今天）。
     * 与上面的「按时间保留」互补：那边管「超过 7 天的没价值」，这里管「总共别超过 5GB」。
     */
    try {
        const swept = await sweepContent(config.home);
        if (swept.removedDays.length > 0 || swept.removedBlobs > 0) {
            log.info('正文仓滚动淘汰', {
                days: swept.removedDays,
                blobs: swept.removedBlobs,
                mb: Math.round(swept.bytes / 1024 / 1024),
            });
        }
        if (swept.overBudget) log.warn('正文仓仍超预算（今天自己就超了，按规矩今天不删）', { dir: contentDirOf(config.home) });
    } catch (error) {
        log.warn('正文仓淘汰失败（不影响启动）', { error: (error as Error).message });
    }
    /*
     * 各房间**并发**续跑，而不是串行等。
     *
     * 为什么改（2026-12-06 实测）：`recover()` 的 Promise 要到**整轮对话跑完**才 resolve
     * （它 `await post()`，而 post 等 bot 把这一轮干完）。串行意味着：
     * 第一个房间有个待投递 → 真跑一轮几分钟 → 后面 12 个房间全在排队等。
     * 实测 `fl-01a2457a-room` 重投时卡住，`fl-01a246dc-room` 那条 working 投递
     * 从头到尾没被碰过 —— 队列被前面堵死，永远轮不到。
     *
     * 并发之后每房间各自推进，谁也堵不住谁。原本的「串行是为了避免同时向网关发请求
     * 导致 429」这条理由仍然成立 —— 所以并发度交给 provider 侧的限流去管，
     * 而不是用「一个房间卡住全部」这种土办法（那是拿正确性换限流）。
     *
     * 单个房间失败/超时不影响其余：recover 内部已逐条兜住，这里再兜一层房间级。
     */
    await recoverAll(bots, (roomId, error) => {
        log.warn('续跑房间失败', { roomId, error: (error as Error).message });
    });
    /*
     * 把活跃的工作流挂回来（2026-12-05）。
     *
     * 放在房间续跑之后：`recoverActive` 要问「房间忙不忙」来判该不该推，
     * 而那个信号来自房间的 session —— 房间没恢复完就问，会得到「都不忙」的错误结论。
     *
     * 为什么需要这一步：以前工作流没有任何「加载」入口，推进只发生在
     * `start` / `report` / 人点按钮这几个瞬间。进程一重启，库里 `running` 的 run
     * 就再也没人管了 —— 界面看到的是永远「处理中」。
     *
     * **注意它在 `resume()` 里面**：`recoverActive` 会重新给 bot 发指令（`tick`），
     * 和续跑未投递消息是同一类会「动手」的活。lab 拿生产库副本起来时必须一起被
     * `--resume off` 挡住，否则两个实例各推各的、动同一个分支（`resume.ts` 的由来）。
     */
    flowOf().recoverActive();
}

// 装配动作（bootstrap + 草稿清理）在 `createDiy2App` 里做：顶层语句等于「import 即启动」，
// 而 import 的时机不再由本模块决定（生产入口 / dev 入口 / bin 都可能先 import）。

// ─── 工具 ─────────────────────────────────────────────────────────

function json(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
}

/** 单条草稿上限：超了宁可拒（413）也不静默截断用户打的字 */
function tooLargeDraft(value: unknown): boolean {
    const serialized = JSON.stringify(value);
    return serialized !== undefined && Buffer.byteLength(serialized, 'utf8') > 256 * 1024;
}

/**
 * 新建一个角色。`primary` 缺省 = 「该类型还没有 primary」—— 第一个角色自动当默认应答，
 * 之后新建的都是候补（用户可以在角色页改）。
 */

/**
 * 行的形状：**房间骨架 + 域字段摊平**，没有 `data` 这一层（2026-12-11，u248「消除 room」）。
 *
 * `room.data` 是房间替域对象抄的一份快照 —— 名字 / 状态 / 编号 / 归属 / 目录的真源分别在
 * task / project / `flow_runs` 上，`listChats()` 时从域现拼出来（`flowRoomData` 等），再塞进
 * `data` 这一层。UI 因此得写 `room.data['status']` —— 读的人看不出这东西是谁说的，
 * 还容易以为房间自己存了状态。
 *
 * 现在直接摊在行上：`room.status` / `room.title` / `room.projectId` ……
 * 骨架（`id` / `type` / `members`）**优先**：域字段不许覆盖它们。
 */
function domainRowOf(room: Chat): Omit<Chat, 'data'> & Record<string, unknown> {
    const { data, ...skeleton } = room;
    return { ...data, ...skeleton };
}

/** 一类房间的成员名单：**派生的**，不看 room_members（见 protocol 的 membersOfType） */
/**
 * 房间的成员：**它自己的 bot**（`bots` 表里 domain_id = 房间 id 的那行）优先；
 * 老库还没跑 028 时退回「按类型取模板」的旧口径。
 *
 * 2026-11-29：`botId` 的语义在这里从 profile id 换成**实例 id**（`bot-<领域>`）。
 * 会话文件名 / `deliveries.bot_id` 都由它派生，所以 029 迁移必须和这里同批上线。
 */
function membersOf(roomId: string, type: string): ChatMember[] {
    /*
     * **工作流房间 = 单 bot（2026-12-08 用户裁：保持默认为单一 bot 形式）**。
     *
     * 旧口径（2026-12-05）是「阶段 bot 各占一个席位 + 任务 bot 当 owner」，那来自当时
     * 「一个节点一个 bot」的设计。u198 已裁定「一 room 一 bot：节点只是同一个 bot 的不同要求」
     * （`use: owner` 默认），于是阶段之间**没有区分执行者的必要**，成员表也就不该再按阶段展开：
     *
     *   · `run.bots` 里那些 id 可能全指向同一个 bot（默认），展开只会重复；
     *   · 旧 run 的快照里还是「每阶段一个 bot」，bot 行删了之后 `rows.get()` 拿不到 ——
     *     那就会返回一批只有 id、没有 profileId 的成员，@ 列表显示 `bot-fl-xxx:dev` 这种原名；
     *   · 判据应当取自**现实**：这个 room 现在到底还活哪个 bot。
     *
     * 所以这里**只给 owner 一个** —— 与 `start()` / `reconcileStageBots()` 写入的那一份
     * 必须完全一致，否则两边各算一套：`start()` 存 1 个、这里现拼 2 个，`chat.list`
     * 就会变回多 bot（`spec.members` 正是用它覆盖的）。
     */
    if (type === 'workflow') {
        const run = store.flowRunByRoom(roomId);
        if (run !== undefined) {
            /*
             * 一房一 bot（2026-12-11）：阶段 bot 已经不存在，成员就是 owner bot。
             * owner 拿不到（归属被删）→ 空成员（房间仍然存在，只是没人应答）。
             */
            const owner = store.ensureBot(run.ownerType, run.ownerId);
            return owner === undefined ? [] : [{ botId: owner }];
        }
    }
    const own = store.listBots().find((bot) => bot.domainId === roomId);
    if (own !== undefined) return [{ botId: own.id }];
    return [{ botId: store.ensureBot(type, roomId) }];
}

/**
 * 角色变了 ⇒ 该类型所有房间的成员跟着换。
 *
 * 不这么做的话，新建的角色要等进程重启才出现在房间里（成员是启动时派生的），
 * 而用户刚在角色页上点了「保存」。
 */
function refreshRoomsOf(type: string): void {
    /*
     * 不落库了（2026-12-10，u235 步 D）：成员是 `membersOf` **现派生**的，`room_members` 已退役 ——
     * 没激活的房间下次打开时自己会算，不需要提前「盖一遍库」。
     * 剩下要推的只有内存侧的 actor（名字 / 人格 / 模型改在成员**身上**）。
     */
    // 已激活的房间推内存侧（改的是**成员身上**的名字 / 人格 / 模型，不只是名单）
    for (const actor of bots.values()) {
        if (actor.spec.type !== type) continue;
        // 逐房算：每个房间的 bot 是**自己的那一个**，不能拿一个名单套所有房间
        const members = membersOf(actor.spec.id, actor.spec.type);
        if (!sameMembers(actor.spec.members, members)) actor.syncMember(members);
        // 名单没变也要推：改名 / 改人格 / 换模型都发生在成员**身上**，不是名单里
        actor.refreshIdentities();
    }
}

function sameMembers(left: readonly ChatMember[], right: readonly ChatMember[]): boolean {
    if (left.length !== right.length) return false;
    return left.every((member, index) => {
        const other = right[index];
        return other !== undefined && member.botId === other.botId;
    });
}

// ─── 回包瘦身 ────────────────────────────────────────────

/**
 * `chat.history` 回包里 **tool 条目的 result 上限（字符）**。
 *
 * 2026-11-26 实测（CDP tracing + WebSocket 字节统计）：一个 6183 条的房间回包是
 * **28 MB**，其中 tool 条目占 **27.4 MB**（最长一条 9.5 MB）—— 前端 JSON.parse +
 * 渲染要 **2.9~3.3 秒**，每次切房间都重来；tracing 里就是一个匿名函数连跑 2.9s，
 * 用户点输入框得给它让路（“点输入框几秒钟”）。
 *
 * 工具输出是**过程**：时间线上看的是“跑了什么、成不成、大概什么结果”，
 * 不需要把 9.5MB 的 stdout 发到浏览器。完整原文仍在库里（`toolout/` + items），
 * 要全文从服务端取 —— 截断处会写明原文多少字，不假装这就是全部。
 *
 * **体积是「条数 × 阈值 × 编码开销」**（同日三改，每改一次都实测）：
 *   2000 字 × 5404 条 ≈ 10.7MB  → longtask 仍 2.7s
 *    400 字 × 5404 条 ≈  6.8MB  → longtask 1.9s（中文 UTF-8 是 3 字节/字，400「字符」
 *                                 在 JSON 里约 1.2KB，乘 5404 条就是 6.5MB）
 *    120 字 × 5404 条 ≈  2.0MB  → 目标
 * 一路降到 120：这里要的是「这条命令干了什么、结果开头什么样」，不是输出全文。
 * 原文一直在库里，点开看全文那件事该由一条**单独取**的接口承担，不该塞进历史回包
 *（`GET /api/tool-output?call=<itemId>` —— 外置的读文件，库内的读 `data.result`）。
 *
 * 只裁 **history 这一条路**（侧栏 / `bots.rows` 不碰它）。
 *
 * 120 与外置阈值是**同一个数字**（`TOOL_RESULT_OFFLOAD_CHARS`，2026-11-30 同源）：
 * 两边各写一份时，120 字 ~ 64KB 的输出既没落盘、又被裁掉，全文谁都取不回来
 * （账本 `tool-fulltext`）。现在「被裁的一定有 ref」。
 */
const HISTORY_TOOL_RESULT_CHARS = TOOL_RESULT_OFFLOAD_CHARS;

/**
 * 一段预览文本裁到阈值（裁了才返回，没裁返回 undefined —— 别造新对象）。
 */
function cutPreview(text: string): string | undefined {
    if (text.length <= HISTORY_TOOL_RESULT_CHARS) return undefined;
    return `${text.slice(0, HISTORY_TOOL_RESULT_CHARS)}\n…（历史里只带前 ${HISTORY_TOOL_RESULT_CHARS} 字）`;
}

/**
 * 把历史里的超大 tool 结果裁到 `HISTORY_TOOL_RESULT_CHARS`（不改变其他条目）。
 * 导出只为了能被单测钉住（它是回包体积的唯一闸门）。
 *
 * 两条路都要裁，**漏一条等于白裁**：
 *   · `data.result` —— 正文在库内（老数据 / 结构化结果）；
 *   · `data.output.preview` —— 正文在库外（2026-11-30 起 `> 120 字` 就外置，条目里
 *     **没有 result**，只剩头尾各最多 40 行 / 8000 字的预览）。只裁 result 时，这些条目
 *     每条最多驮 16KB 回包 —— 实测一个库 43086 条工具里 38625 条 >120 字，回包体积
 *     直接回到 2026-11-26 瘦身前。全文本来就能按 `output.ref` 单独取（`/api/tool-output`），
 *     预览回到 120 字是与 result 一致的行为。
 */
export function trimToolResults(items: Item[]): Item[] {
    return items.map((item) => {
        if (item.type !== 'tool') return item;
        const data = item.data;
        let next = data;
        const result = data.result;
        if (typeof result === 'string' && result.length > HISTORY_TOOL_RESULT_CHARS) {
            next = {
                ...next,
                result: `${result.slice(0, HISTORY_TOOL_RESULT_CHARS)}\n\n…（历史里只带前 ${HISTORY_TOOL_RESULT_CHARS} 字，原文 ${result.length} 字）`,
            };
        }
        const output = data.output;
        if (output !== undefined) {
            const head = cutPreview(output.preview.head);
            const tail = cutPreview(output.preview.tail);
            if (head !== undefined || tail !== undefined) {
                next = {
                    ...next,
                    output: {
                        ...output,
                        preview: { head: head ?? output.preview.head, tail: tail ?? output.preview.tail },
                    },
                };
            }
        }
        return next === data ? item : { ...item, data: next };
    });
}

// ─── 路由 ─────────────────────────────────────────────────────────

/**
 * 聊天历史**默认只发最近的这么多条**（2026-11-26）。
 *
 * 数字来源：实测每条约 1 KB（裁过 tool 结果后），6000 条的房间里 5.7 MB 的回包会让
 * 主线程一次性 parse + 渲染 2~5 秒。400 条 ≈ 400 KB，能盖住“打开就看到最近发生了什么”。
 */
const HISTORY_LIMIT = 400;

const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    // 请求耗时只按白名单路由记（httpRouteOf），原始 path 带 roomId / botId，绝不进指标。
    // 用 finish 而不是 try/finally：SSE 是长连接，只有 finish 才是「真的答完了」。
    const started = performance.now();
    res.once('finish', () =>
        recordHttpRequest(httpRouteOf(url.pathname), res.statusCode, (performance.now() - started) / 1000),
    );

    try {
        // GET /api/info —— 实例自报身份（探活判据：`app` + `home`）。端口/pid 都是缓存，
        // 「谁在监听这个端口、用哪个数据根」只有监听者自己答得准（仓库 ##328 同一现场）。
        if (req.method === 'GET' && url.pathname === '/api/info') {
            json(res, 200, info());
            return;
        }

        // 迁移闸门的探针：真 app 直接答「不用迁了」。
        // 回 404 会让浏览器控制台多两条红字 —— UI 里「console 零错误」是硬规矩，
        // 而且探针本来是正常流程的一环，不是「找不到」。
        if (req.method === 'GET' && url.pathname === '/api/migrate/state') {
            json(res, 200, { mode: 'ready' });
            return;
        }

        // GET /api/metrics —— 事件循环延迟快照（2026-11-26：页面慢时先看这里）。
        // 为什么单独一个端点而不是塞进 /api/info：探活每几秒打一次 info，
        // 而 lag 是排障用的低频读，混进去只会让探活回包变大。
        if (req.method === 'GET' && url.pathname === '/api/metrics') {
            json(res, 200, { lag: lagMonitor?.snapshot() ?? null });
            return;
        }

        // GET /api/health —— **一句话结论**：这台实例健不健康、慢在哪（u56）。
        //
        // 为什么不让人/bot 自己读 /metrics：Prometheus 文本是给机器扫的，判断（阈值、
        // 「数据涨了会让每轮收尾变慢」这层因果）写在指标里既难读又难改。这里给出
        // verdict + 逐条 finding（带 hint）+ 最慢的几项，bot 直接念给人听就够。
        //
        // 成本：footprint 有 15 秒缓存；slowest 直接读内存 span 环（不读盘）。
        if (req.method === 'GET' && url.pathname === '/api/health') {
            const snapshot = lagMonitor?.snapshot();
            let dbBytes: number | undefined;
            try {
                // sync-io-ok: 三次 stat（低频，人/bot 主动问健康时才走），不在事件流里。
                // **必须带上 -wal / -shm**：切了 WAL 之后主文件可以长时间很小，而真正的写入
                // 都在 wal 里 —— 只看主文件会把「库已经膨胀」报成健康。
                dbBytes = [config.dbPath, `${config.dbPath}-wal`, `${config.dbPath}-shm`].reduce(
                    (sum, file) => sum + sizeOf(file),
                    0,
                );
            } catch {
                dbBytes = undefined;
            }
            json(
                res,
                200,
                healthOf({
                    footprint: footprintOf(config.home),
                    ...(snapshot === undefined
                        ? {}
                        : { lag: { max: snapshot.max, mean: snapshot.mean, cpuRatio: snapshot.cpuRatio } }),
                    ...(dbBytes === undefined ? {} : { dbBytes }),
                    // 启动尖峰不算故障（见 health.ts::HealthInput.uptimeMs）
                    uptimeMs: Math.round(process.uptime() * 1000),
                    rssBytes: process.memoryUsage().rss,
                    slowest: slowestSpansOf(500),
                    // 启动风暴（u?）：最近 10 分钟被拉起几次 —— 只有启动史答得出来（见 ./boot-history）
                    restarts: await restartStats(config.home),
                }),
            );
            return;
        }

        // GET /api/tool-output?call=<itemId> —— 工具输出的**原文**。
        //
        // 为什么必须经过库：调用方只给条目 id（`tool-<toolCallId>`，全局唯一），路径从
        // item 里的 `data.output.ref` 取 —— **绝不接受调用方传路径**，否则客户端能枚举
        // `runs/tool/` 下任何文件（含别的房间的输出）。路径安全 + Range + HEAD 都在
        // `./tool-output-read`；这里只做「id → ref / result」这一步。
        //
        // 两种来源（2026-11-30）：
        //   · `data.output` 有值 ⇒ 正文在库外文件里（投影层只留 ref + 头尾预览）；
        //   · 否则看 `data.result` ⇒ 老数据 / 结构化结果，正文就在条目里。
        // 以前只服务第一种，第二种回 404「不在库外」—— 于是 120 字 ~ 64KB 的输出在界面上
        // 只剩一句「历史里只带前 120 字」，人核对不了 bot 当时看到了什么（账本 `tool-fulltext`）。
        if (req.method === 'GET' || req.method === 'HEAD') {
            // GET /api/reasoning?bot=<id>&turn=<n> —— 一轮里模型思考的**全文**。
            //
            // 为什么单开一只：时间线里的思考条目只存开头 400 字（投影层 `REASONING_PREVIEW_CHARS`），
            // 会话首屏不该为「人均 36% 的消息带思考」付传输代价（2026-12-13 用户：惰性加载）。
            // 全文真源是 `bot_messages`（运行时本来就得存完整消息给模型看），这里只按 bot+turn 挑出来。
            if (url.pathname === '/api/reasoning') {
                const botId = url.searchParams.get('bot') ?? '';
                const turn = Number(url.searchParams.get('turn') ?? '');
                if (botId === '' || !Number.isFinite(turn)) {
                    json(res, 400, { error: '要 bot 与 turn' });
                    return;
                }
                const parts: string[] = [];
                for (const row of store.botMessagesOf(botId)) {
                    if (row.turn !== turn) continue;
                    const content = (row.message as { content?: unknown } | null)?.content;
                    if (!Array.isArray(content)) continue;
                    for (const part of content) {
                        if (part === null || typeof part !== 'object') continue;
                        if ((part as { type?: unknown }).type !== 'reasoning') continue;
                        const text = (part as { text?: unknown }).text;
                        if (typeof text === 'string' && text !== '') parts.push(text);
                    }
                }
                if (parts.length === 0) {
                    json(res, 404, { error: '这一轮没存下思考正文' });
                    return;
                }
                res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
                res.end(parts.join('\n\n'));
                return;
            }
            if (url.pathname === '/api/tool-output') {
                const itemId = url.searchParams.get('call') ?? '';
                const found =
                    itemId === '' ? undefined : store.itemsByIds([itemId]).find((entry) => entry.type === 'tool');
                if (found === undefined || found.type !== 'tool') {
                    json(res, 404, { error: '没有这条工具输出' });
                    return;
                }
                if (found.data.output !== undefined) {
                    await serveToolOutput({ home: config.home, req, res, ref: found.data.output.ref });
                    return;
                }
                const result = found.data.result;
                if (result === undefined) {
                    json(res, 404, { error: '这条工具没有输出正文（运行中，或失败时本就不留结果）' });
                    return;
                }
                // 非字符串（stdout/stderr 对象、图片块…）照样能看：JSON 化比「回 404」诚实
                serveInlineText({
                    req,
                    res,
                    text: typeof result === 'string' ? result : JSON.stringify(result, null, 2),
                });
                return;
            }
        }

        // GET /api/traces/recent —— **内存里**最近的 span（u10）。
        //
        // 为什么要有这条：文件出口是批处理 + 按天轮转（刚发生的要等 5s 那一批才落盘），
        // 外部后端可能没配 / 连不上 / 只采样一部分。而「刚刚这一轮跑了什么」应当立刻能读。
        //
        // ⚠️ 这些数据**不出本机**（内存 → 本机 HTTP → 本机界面），所以保留完整路径；
        // 谁要往外发，必须自己过一遍 `./redact`（见 `./span-ring` 文件头的脱敏边界）。
        if (req.method === 'GET' && url.pathname === '/api/traces/recent') {
            const limitRaw = url.searchParams.get('limit');
            const limit = limitRaw === null ? undefined : Number.parseInt(limitRaw, 10);
            const traceId = url.searchParams.get('trace_id') ?? undefined;
            // `turn_id` 才是界面手里的那个 id（traceId 是内部的）。子 span 现在也带
            // `diy2.turn.id`（见 entity-runtime 的 `tracing.ts`），所以按轮筛是一次遍历。
            const turnId = url.searchParams.get('turn_id') ?? undefined;
            // `room` = 界面手里的房间 id（u51）：给内存环**兜底读盘**用。
            // 不传就还是纯内存口径（CLI / 别的调用方维持原样）。
            const room = url.searchParams.get('room') ?? undefined;
            const ring = tracing?.recentSpans;
            if (ring === undefined) {
                json(res, 200, { enabled: false, stats: null, spans: [] });
                return;
            }
            const max = limit === undefined || Number.isNaN(limit) ? undefined : Math.max(1, Math.min(limit, 1000));
            json(
                res,
                200,
                recentSpansOf({
                    home: config.home,
                    input: {
                        ...(max === undefined ? {} : { limit: max }),
                        ...(traceId === undefined ? {} : { traceId }),
                        ...(turnId === undefined ? {} : { turnId }),
                        ...(room === undefined || room === '' ? {} : { roomId: room }),
                    },
                }),
            );
            return;
        }

        // GET /api/traces/inspect?turn=<turnId> —— **某一轮到底发了什么**（u31 的数据源）。
        //
        // 为什么不在内存 span 上做：内存环单条属性预算 4 KB（`span-ring.ts`），真机上一轮
        // 的 system 是 38 KB，读出来是 `<省略 4196 字节>` —— 界面上「点开看全文」就永远看
        // 不到正文。所以配比是：**指标看内存（即时、已压过），全文看这里（落盘、按需点开）**。
        //
        // 为什么不走 `traces.inspect` 那条 RPC：那个 handler 的 `home` 缺省是 `~/.diy2`
        // （CLI 视角），从实例内调用会读到**另一个数据根**；这里 `config.home` 才是本实例的。
        if (req.method === 'GET' && url.pathname === '/api/traces/inspect') {
            const turnId = url.searchParams.get('turn');
            if (turnId === null || turnId === '') {
                json(res, 400, { error: '需要 turn 参数（turn-xxxx）' });
                return;
            }
            const botId = url.searchParams.get('bot') ?? undefined;
            try {
                // sync-io-ok: 人在界面上点开某一行才读一次，量是当天 trace 文件（几十 MB 内）；
                // 不在请求热路径上，也不在流式循环里。真要更细再改异步。
                json(res, 200, await inspectTurn({ home: config.home, turnId, ...(botId === undefined ? {} : { botId }) }));
            } catch (error) {
                json(res, 500, { error: error instanceof Error ? error.message : String(error) });
            }
            return;
        }

        // GET /api/traces/raw?turn=<turnId>&seq=<n> —— **逐字节的原始请求体**（u49）。
        //
        // 与 inspect 的分工：inspect 给「结构化视图」（三段 / 分节 / 逐条，来自 span 与
        // 会话日志，正文受预算截断）；这里给**原件** —— 上游真正收到的那串字节，用来复现 / 对账。
        // 按 turnId+seq 定位，读出来先比 sha256，对不上就直说「不是原件」。
        if (req.method === 'GET' && url.pathname === '/api/traces/raw') {
            const turnId = url.searchParams.get('turn');
            const seq = Number(url.searchParams.get('seq') ?? '');
            if (turnId === null || turnId === '' || !Number.isFinite(seq) || seq <= 0) {
                json(res, 400, { error: '需要 turn（turn-xxxx）与 seq（>=1）' });
                return;
            }
            const result = await readRawRequest({ dir: join(config.home, 'log', 'request'), turnId, seq });
            json(
                res,
                result.ok ? 200 : 404,
                result.ok ? { ok: true, ...result.record } : { ok: false, reason: result.reason },
            );
            return;
        }

        // GET /api/traces/content?turn=&seq= —— 内容仓里的**分段正文**（##79）。
        //
        // 与 /api/traces/raw 的分工：raw 是旧的「一次请求存一份整包」（u49，已停写，只给历史轮次
        // 兜底）；这里是新内容仓（##75）—— 按 turn+seq 找 manifest，正文按 sha 从 blob 取。
        // 返回的 `body` 是**重组**出来的（`reconstructed: true`）：逐字节原件不再单独保存，
        // 要「复现/对账」看分段原文 + 每段 sha 就够了。
        if (req.method === 'GET' && url.pathname === '/api/traces/content') {
            const turnId = url.searchParams.get('turn');
            const seq = Number(url.searchParams.get('seq') ?? '');
            if (turnId === null || turnId === '' || !Number.isFinite(seq) || seq <= 0) {
                json(res, 400, { error: '需要 turn（turn-xxxx）与 seq（>=1）' });
                return;
            }
            // 读法只有一份（`./traces-read` 的 `stepOf`）：CLI、`api.traces.step`、这个端点都走它 ——
            // 否则「界面看到的 system」与「bot 读到的」会各有一套（真机踩过：`role: system` 与
            // `message:system` 两种形状，一种认、一种不认）。
            try {
                const result = await stepOf({ home: config.home, turnId, seq });
                json(res, result.ok ? 200 : 404, result);
            } catch (error) {
                json(res, 500, { ok: false, reason: error instanceof Error ? error.message : String(error) });
            }
            return;
        }

        // GET /api/traces/turn?turn=<turnId>[&seq=<n>] —— **一轮的全文概览**（u13）。
        //
        // 与 /api/traces/content 的分工：那个给「某一步的原文」（重组 body、逐段）；
        // 这里给「这一轮全部步」：每步的段与字节、system 的 preamble/help/vars 分节、
        // 以及「与上一步比哪几段变了」。数据同样出自正文仓 —— 只是按轮组织，
        // 省得人一步步点开（也才能看出「这一轮 system 有没有被改写」）。
        if (req.method === 'GET' && url.pathname === '/api/traces/turn') {
            const turnId = url.searchParams.get('turn');
            if (turnId === null || turnId === '') {
                json(res, 400, { error: '需要 turn 参数（turn-xxxx）' });
                return;
            }
            const seqRaw = url.searchParams.get('seq');
            const seq = seqRaw === null || seqRaw === '' ? undefined : Number(seqRaw);
            try {
                // 与 CLI `traces show` / `api.traces.turn` 同一份实现（`./traces-read`）
                json(res, 200, await readTurnOf({ home: config.home, turnId, ...(seq === undefined ? {} : { seq }) }));
            } catch (error) {
                json(res, 500, { error: error instanceof Error ? error.message : String(error) });
            }
            return;
        }

        // GET /metrics —— Prometheus 文本（VictoriaMetrics / promtop / 外部监控读它）。
        // 与 /api/metrics 同源，但多给累计 counter 与进程/机器水位；UI 人读仍用 /api/metrics。
        if (req.method === 'GET' && url.pathname === '/metrics') {
            const text = renderPrometheus(lagMonitor, {
                home: config.home,
                launch: config.launch,
                env: config.env,
                dbPath: config.dbPath,
                // 数据体积（u56）：与 /api/health 吃同一份 15 秒缓存
                footprint: footprintOf(config.home),
                // 启动风暴：与 /api/health 同源（同一个窗口、同一份阈值）
                restarts: await restartStats(config.home),
            });
            res.writeHead(200, {
                'content-type': 'text/plain; version=0.0.4; charset=utf-8',
                'cache-control': 'no-store',
            });
            res.end(text);
            return;
        }

        // 仓库里的文档 / demo 页（产物的「文档」类）：`/repo/<仓库相对路径>`
        // 放在静态之前 —— `/repo/…` 不可能是 UI 的路由，先判少一次文件探测。
        if ((req.method === 'GET' || req.method === 'HEAD') && serveRepoFile !== undefined) {
            if (await serveRepoFile(url.pathname, res)) return;
        }

        // 静态资源 / SPA 路由：/api 之外的 GET 交给 UI 产物
        if (req.method === 'GET' && !url.pathname.startsWith('/api') && serveStatic !== undefined) {
            if (await serveStatic(url.pathname, res)) return;
        }

        json(res, 404, { error: `unknown ${req.method ?? '?'} ${url.pathname}` });
    } catch (error) {
        json(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
};

// ─── 装配入口（唯一） ──────────────────────────────────────────────

/** `/api/info` 的回包；`port` 为 null = 还没监听（dev 的 SSR 预装配阶段） */
export interface Diy2AppInfo {
    app: typeof APP_ID;
    pid: number;
    port: number | null;
    home: string;
    env: string;
    /** 入口名（老字段名 variant 仍然保留给读者，值 = launch） */
    variant: string;
    launch: string | null;
    name: string | null;
    tools: 'shell' | 'files';
    /**
     * 前端监控配置（u58）：`DIY_SENTRY_DSN` 配了才给，否则 null = 前端不启用。
     *
     * 为什么由服务端下发而不是前端读 `import.meta.env`：DSN 是运行期配置（换后端不用重新构建），
     * 而且前端构建产物是**同一个**给所有实例用的 —— 打包时写死就变成「所有实例推同一个 DSN」。
     */
    monitor: MonitorConfig | null;
}

export interface Diy2App {
    /** 静态资源要 await 磁盘，所以是 Promise —— 错误已在内部 try/catch 收掉，不会 reject */
    handle: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
    /**
     * 续跑：把各房间没投递完的消息重新点着（`recover()`）。
     *
     * **必须在监听之后调**（##554 后续）：它一调就会发 LLM 请求，而在监听之前点火等于
     * 「UI 还没人能连上，模型配额已经开始烧」—— 启动顺序里最贵的这一步不该抢在门打开之前。
     */
    /** 串行续跑所有房间（拿到 Promise 是为了测试 / 优雅关闭能等它）；入口不必 await */
    resume: () => Promise<void>;
    /**
     * 起看门狗：定时收口「房间不忙且超窗口」的执行。
     *
     * **与 `resume` 分开、且不受 `--resume` 开关控制**：`resume` 会发指令、会动分支，
     * 拿生产库副本起来时必须能关；看门狗只把「已经没有执行主体」这个事实写进库，
     * 不推进任何东西。两者风险不同，不该共用一个开关（实测：塞在 resume 里时
     * lab 缺省 `--resume off`，看门狗整个不启动，卡两小时的 run 依旧显示「在跑」）。
     */
    startWatchdog: () => void;
    /** 停看门狗（`close` 时顺手调；测试收尾用） */
    stopWatchdog: () => void;
    /**
     * 处理一条 HTTP upgrade（`/rpc` 归这里，返回 true；其余返回 false 交给别人 ——
     * dev 里 vite 的 HMR 也走 upgrade 通道，**不要动不是自己的 socket**）。
     */
    handleUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => boolean;
    /** 当前 WS 连接与它们正在订阅的房间（dev app / 排查用） */
    rpcStreams: () => RpcStreamInfo[];
    info: () => Diy2AppInfo;
    /** 关闭所有 SSE / WS 订阅（进程退出 / dev 重启前调用；sqlite 由进程退出收尾） */
    close: () => void;
}

/*
 * 「某个成员上一轮的结局」查询器已移到 `@diy-agent/entity-runtime` 的 `createTurnLookup`
 * （`chat.list` 与 `bots.rows` 共用一份，判据在 `bot-status.ts`）。
 */

/**
 * 装配一个 diy2 应用（**不监听端口**）。
 *
 * @param opts.config 运行配置（`./config` 的唯一真源）
 * @param opts.webDir 静态服务目录：`null` = 明确不要（dev 交给 vite）；`undefined` = 用 config 的
 * @param opts.port   实际监听端口（`() => server.address().port`；dev 单端口时由调用方给）
 */
/**
 * 调用链句柄（模块级，与 `decorateFetch` 同一种写法：装配期写入、请求期只读）。
 *
 * 只在 `/api/traces/recent` 里读 —— 别的地方要观测数据请走 `./trace` 的返回值。
 */
let tracing: Tracing | undefined;

/**
 * 最近的 span：先内存环、缺这个房间就读盘。
 *
 * 一份实现两个入口：HTTP `/api/traces/recent`（人看执行视图）与 `api.traces.recent`
 * （code tool / 别的 bot 做分析，u84）—— 两边口径必须一致，否则「界面卡了、bot 说没问题」。
 *
 * 内存环里**没有这个房间的 span** 时读盘（2026-12-11 真机：生产实例重启过 /
 * 被别的房间挤出 500 条窗口 → 执行视图一片空白，而盘上有 345 条）。盘上也没有才如实回答空。
 */
function recentSpansOf(opts: {
    home: string;
    input: { roomId?: string; turnId?: string; traceId?: string; limit?: number };
}): {
    enabled: boolean;
    stats: unknown;
    source: 'memory' | 'disk';
    disk?: { files: number; bytes: number; scanned: number };
    spans: readonly RecentSpanEntry[];
} {
    const ring = tracing?.recentSpans;
    if (ring === undefined) return { enabled: false, stats: null, source: 'memory', spans: [] };
    const { roomId, turnId, traceId, limit } = opts.input;
    const ringSpans = ring.recent(limit, {
        ...(traceId === undefined ? {} : { traceId }),
        ...(turnId === undefined ? {} : { turnId }),
    });
    const roomOfSpan = (span: RecentSpanEntry): string | undefined => {
        const attrs = span.attrs;
        const conversation = attrs?.['gen_ai.conversation.id'];
        if (typeof conversation === 'string' && conversation !== '') return conversation;
        const roomAttr = attrs?.['diy2.room.id'];
        return typeof roomAttr === 'string' && roomAttr !== '' ? roomAttr : undefined;
    };
    if (roomId === undefined || roomId === '') {
        return { enabled: true, stats: ring.stats(), source: 'memory', spans: ringSpans };
    }
    const ofRoom = ringSpans.filter((span) => roomOfSpan(span) === roomId);
    if (ofRoom.length > 0) return { enabled: true, stats: ring.stats(), source: 'memory', spans: ofRoom };
    const fromDisk = recentSpansFromDisk({
        home: opts.home,
        roomId,
        ...(limit === undefined ? {} : { limit }),
    });
    return { enabled: true, stats: ring.stats(), source: 'disk', disk: fromDisk.stats, spans: fromDisk.spans };
}

/**
 * 内存 span 环里最慢的几项（u56）—— 「慢在哪」的那一半。
 *
 * 为什么从环里取而不是读盘：人在界面上问「现在为什么慢」时要的是立刻的答案；
 * 环里已经有最近 500 条会话 span，按 duration 排一下就够。真要看全文再点进「执行」视图。
 */
function slowestSpansOf(limit: number): SlowItem[] {
    const ring = tracing?.recentSpans;
    if (ring === undefined) return [];
    const spans = ring.recent(limit);
    const items: SlowItem[] = [];
    for (const span of spans) {
        // 容器 span（turn / step）的时长 = 它包含的那些步之和，永远最"慢"，
        // 却指不出任何可行动的东西 —— 判据与 `/api/health` 共用 `health.ts` 的那一份，
        // 免得两处列表各写一份、慢慢漂移。
        if (isContainerSpan(span.name)) continue;
        const ms = typeof span.duration_ms === 'number' ? span.duration_ms : 0;
        if (ms <= 0) continue;
        items.push({
            name: span.name,
            ms,
            ...(span.at === undefined ? {} : { at: span.at }),
            ...(span.trace_id === undefined ? {} : { traceId: span.trace_id }),
        });
    }
    items.sort((a, b) => b.ms - a.ms);
    return items.slice(0, 5);
}

/**
 * 文件大小（不存在 / 读不了 = 0）。同步是**故意的**：它只在人/bot 主动问健康时走，
 * 一次三个 stat、不在事件流上；异步化只会让端点多一个 async 却拿不到确切数。
 */
function sizeOf(file: string): number {
    try {
        return statSync(file).size; // sync-io-ok: /api/health 每次最多三次 stat，低频、不在事件流里
    } catch {
        return 0;
    }
}

export async function createDiy2App(opts: {
    config: Diy2Config;
    webDir?: string | null | undefined;
    port?: () => number | null;
    /**
     * 包在模型请求最底层 fetch 外面的装饰器（缺省不装）—— **只给 dev 的故障注入用**
     * （`./dev-chaos`：造 429 / 断流 / 首包长尾，验重试与「重试中」那一行）。
     *
     * 生产入口永远不传：不传时一条 `decorateFetch` 都不会进到 `BotRuntimeDeps`，
     * 与改动前逐字节相同（见 `providers.ts::modelOf` 的同名参数）。
     */
    decorateFetch?: (next: typeof globalThis.fetch) => typeof globalThis.fetch;
    /**
     * 前端监控配置的取值器（缺省 = 只看 `DIY_SENTRY_DSN`）。
     *
     * 为什么是**函数**而不是值：受管服务（Bugsink）是启动后异步拉起的，拉起来之后
     * `/api/info` 才该开始下发 DSN —— 装配那一刻算一次，等于永远拿不到（u64 的坑）。
     */
    monitor?: () => MonitorConfig | null;
    /**
     * dev 的故障注入器本身（只给 RPC 面用：`diy2.dev.chaos.*`）。
     *
     * 为什么把「注入器」和「装饰器」分开传：装饰器是**稳态**（每个房间构造时读一次），
     * 而注入器的剧本是**运行时可变**的（面板上一点就换）。两个都从 dev 入口来，
     * 但一个进了房间装配、一个只挂在 RPC 上 —— 混成一个参数会让「谁依赖谁」看不出来。
     */
    devChaos?: DevChaos;
    /**
     * 调用链句柄（缺省 = 没装 tracing）。
     *
     * 为什么要传进来（u10）：`/api/traces/recent` 要读**内存里**最近那些 span。
     * 入口在 `createDiy2App` 之前就装好了 tracing（日志的 trace_id 靠它），
     * 所以句柄在那时已经存在 —— 与其在 app 里再造一个模块级单例，不如显式传。
     */
    tracing?: Tracing;
}): Promise<Diy2App> {
    const monitorOf = opts.monitor ?? ((): MonitorConfig | null => monitorConfigOf(process.env, config));

    /*
     * 本 app 的启动时刻：恢复清单只认**早于它**的账（`store.interruptedByRoom`）。
     *
     * 为什么取在装配时刻而不是模块加载时刻：一个进程里可能起多个 app（测试就是），
     * 每个 app 的「上次」都是它自己之前的那份进程。
     */
    const appBootAt = Date.now();

    config = opts.config;
    tracing = opts.tracing;
    /*
     * span 一结束就推给它所属的会话（u32）——界面订阅那条房间流即可，**不必每 2 秒轮询**。
     *
     * 为什么推：轮询有 2 秒延迟（监控要实时），而每次轮询自己又带一条 rpc span ——
     * 既是噪音又是上一轮「把要看的挤出去」的元凶（`span-ring.ts` 的 `keep` 只是挡灾，
     * 根治是不再制造那批请求）。
     *
     * 路由用 `gen_ai.conversation.id`：它就是房间 id（`proj:diy` 那种）。没有会话身份的
     * span（rpc / 后台作业）不推——它们本来也不进账本。`keep` 已经先挡过一次，这里再判
     * 一次是因为**这条通道有别人在听**（聊天界面）：多余的帧都算打扰。
     */
    if (tracing !== undefined) {
        tracing.recentSpans.setOnEntry((entry) => {
            const roomId = entry.attrs?.['gen_ai.conversation.id'];
            if (typeof roomId === 'string' && roomId !== '') broadcast(roomId, { kind: 'trace', span: entry });
        });
    }
    /*
     * 「上次还有没跑完的」清单**每个实例只给一次**（2026-12-09 用户）。
     *
     * 用户原话：「点击跳过刷新后又出现……这个请求应该在启动后显示一次，点击后即消除，
     * 不应该多次显示，甚至不需要持久化存储状态就可以保证」。
     * 所以判据只存内存：交出去一次后就置位，之后（同实例内）一律给空；实例重启才重新提示。
     *
     * **放在这里不放在模块级**：模块级是“进程”，而一个进程里可能起多个 app
     * （测试就是如此，前一个实例把标记吃掉、后一个就永远看不到清单）。
     */
    let recoveryServed = false;
    // 装饰器（dev 的故障注入）**必须在建任何房间之前**落进模块级变量：
    // 房间是惰性装配的，而 `botOf` 在 `seed()` 里就会跑（比 handlers 还早）。
    decorateFetch = opts.decorateFetch;
    // 原始请求体（u49）：数据根下按天落 zstd 多帧，页面「原始」页签按 turnId+seq 取回
    rawRequestDir = join(config.home, 'log', 'request');
    devChaos = opts.devChaos;
    // null 与 undefined 是两件事：null = 「我明确不要静态服务」（dev 的页面来自 vite），
    // undefined = 「按配置来」（生产）。写成 `??` 会让 dev 在 build/prod/web 存在时**悄悄**
    // 拿到上一轮的旧壳子 —— 那种 bug 只能靠肉眼分辨「为什么改了 UI 没变」。
    /**
     * 装配分段计时（启动只发生一次，所以**每段都记**，不像 `timed` 只记超阈值的）。
     *
     * 为什么需要它（2026-11-28，账本 lag-boot）：用户报的 5875ms 卡顿，日志里
     * `[diy2:lag]` 行早于 `[diy2:boot]` 行 —— 卡在装配期，但装配里同步重活有好几处
     * （openStore 的迁移+全库自检、bootstrap 的全房间重写），光看 lag 行只能证明「卡了」，
     * 答不出「哪一段卡的」。这里逐段计时，装配结束打一行汇总，同时进 op 指标
     * （`op="boot.<阶段>"`），vmui 上能看历史趋势。
     */
    const bootTimings: Array<{ stage: string; ms: number }> = [];
    const bootStage = <T>(stage: string, fn: () => T): T => {
        const started = performance.now();
        try {
            return fn();
        } finally {
            const ms = performance.now() - started;
            bootTimings.push({ stage, ms });
            recordDuration('diy2_op_duration_seconds', [`boot.${stage}`], ms / 1000);
        }
    };
    const bootStageAsync = async <T>(stage: string, fn: () => Promise<T>): Promise<T> => {
        const started = performance.now();
        try {
            return await fn();
        } finally {
            const ms = performance.now() - started;
            bootTimings.push({ stage, ms });
            recordDuration('diy2_op_duration_seconds', [`boot.${stage}`], ms / 1000);
        }
    };

    // 仓库根拿得到才开这条路由：发布形态（npm 包）没有仓库，产物文档本来就打不开
    serveRepoFile =
        config.repoRoot === null
            ? undefined
            : bootStage('repo-files', () => createRepoFileHandler(config.repoRoot as string));
    serveStatic = await bootStageAsync('static', () =>
        createStaticHandler(opts.webDir === null ? undefined : (opts.webDir ?? config.webDir)),
    );
    // 事件循环延迟监控（./loop-lag）：从装配开始记，`/api/metrics` 读快照。
    // 重复装配（测试 / dev 重建）先把上一个停掉，不然会留两个采样器。
    // 日志出口走 appLog（本进程不直接碰 console，见 ./log）。
    lagMonitor?.stop();
    void cpuProfileWatch?.stop();
    // 卡顿归因（./profile-watch）：低采样 profiler 常开，只有 loop-lag 报过卡才把这一段
    // 落成 `.cpuprofile`。`DIY2_CPU_PROFILE=0` 可关（例如省 CPU 的压测）。
    cpuProfileWatch =
        process.env['DIY2_CPU_PROFILE'] === '0'
            ? undefined
            : startCpuProfileWatch({
                  dir: join(config.home, 'log', 'profile'),
                  log: (line) => log.warn(line),
              });
    lagMonitor = startLoopLag({
        log: (line) => log.warn(line),
        onLag: (lagMs, meta) => cpuProfileWatch?.markLag(lagMs, meta.cpuRatio),
    });
    // 启动自检（u56）：数据根已经超预算就在启动行直说一句，别等人发现「越来越慢」。
    // 只 warn 一次、不阻塞、不删数据 —— 删数据要人拍板（预算见 `./health` 的 DATA_BUDGETS）。
    try {
        const bootHealth = healthOf({
            footprint: footprintOf(config.home, { refresh: true }),
            rssBytes: process.memoryUsage().rss,
        });
        if (bootHealth.verdict !== 'ok') log.warn(`[health] ${healthLine(bootHealth)}`);
    } catch {
        // 自检失败不影响启动
    }
    // 目录快照定时刷新：启动先拉一次（ETag 命中很便宜），之后每 6 小时；关服时停
    stopSnapshotRefresh?.();
    stopSnapshotRefresh = startSnapshotRefresh(config.home);
    configureSlowLog((line) => log.warn(line));
    bots = new Map();
    subscribers = new Map();
    activitySinks = new Set();
    lastActivityKey = '';

    await mkdir(config.home, { recursive: true });
    // 慢查询埋点阈值可用环境变量临时调低（排障用：`DIY2_DB_SLOW_MS=0` 让每条查询都出 span）。
    // 缺省 10ms —— 一次请求里几百条点查都在 1ms 内，全开会把 trace 淹掉。
    const slowDbMs = Number.parseInt(process.env.DIY2_DB_SLOW_MS ?? '', 10);
    try {
        store = bootStage('openStore', () =>
            openStore(config.dbPath, Number.isNaN(slowDbMs) ? {} : { dbTracing: { slowMs: Math.max(0, slowDbMs) } }),
        );
    } catch (error) {
        // 打不开最常见的两种原因是「被占着」与「迁移失败」：前者在这里说清是谁
        const holders = describeDbHolders(dbHoldersOf(config.dbPath));
        if (holders !== undefined) {
            log.error(
                `[db] 打不开 ${config.dbPath}：被 【${holders}】 占着 —— 关掉那个进程，或换一个数据根（--home）`,
                { dbPath: config.dbPath, holders },
                error,
            );
        }
        throw error;
    }

    /*
     * 启动时先探一次写锁（用户 2026-12-10 选 wal+holder）：**先说清，而不是撞到才说**。
     *
     * WAL 下读不挡写，只剩「另一个写者」这一种会真撞；而它可能来自另一个实例 / 命令 / 脚本。
     * 探测用 `busy_timeout = 0` 的空事务（立刻返回，不阻塞启动），拿到占用者就报 pid。
     */
    {
        const probe = probeWriteLock(store.db, config.dbPath);
        const who = describeDbHolders(probe.holders);
        if (probe.held) {
            log.error(
                `[db] 写锁被占着：${who ?? '占用者查不到（lsof 没给结果）'} —— 写入会等到 5 秒后失败`,
                { dbPath: config.dbPath, holders: probe.holders.map((holder) => holder.pid) },
            );
        } else if (who !== undefined) {
            log.warn(
                `[db] 这份库同时被另一个进程开着：${who} —— WAL 下读写不互阻，但它长时间写时这里会等 5 秒`,
                { dbPath: config.dbPath, holders: probe.holders.map((holder) => holder.pid) },
            );
        }
    }

    /**
     * 任务的需求账本视图：`unitBoard` + 当前批次。
     *
     * 为什么收成一个函数：`units.get / list / text` 三条 RPC 都要同一份推导 ——
     * 各传一处会在「批内成员算不算候选」这类事上分叉，而人看界面时恰恰在核对
     * 「模型读到的和我看到的是不是同一份」（2026-12-09 / 2026-12-13）。
     */
    const boardOf = (taskId: string) => unitBoard(store.listUnits(taskId), store.activeBatchOf(taskId));

    /*
     * 内置模版 → 生产目录（2026-12-06 u164/u165，用户定的模型）。
     *
     *   「内置流程发布后的app是没办法直接改动git库的，所以内置的才是模版，初始化时把模版
     *     复制到生产环境目录 …~/.diy2/flow/specs/<每个定义放到一个目录>/版本/yaml文件」
     *
     * 幂等：判据是「这个 spec 一个版本目录都没有」——**不是**「目录不存在」。
     * 用户改过它（于是有 2/、3/）就不能再拿模版盖回去。
     *
     * ★ 为什么放在装配段而不是 `resume()` 里：**它不动 bot**，只是把本地文件种上。
     *   放 resume 里会被 `--resume off` 一起挡住 —— lab 就是这么起的，于是「初始化」
     *   在 lab 上从来没跑过（第一次接的时候实测：磁盘上什么都没有，日志也没那行）。
     *   resume 挡的是「两个实例各推各的、动同一个分支」这类动手的活，种文件不属于那类。
     */
    bootStage('seedSpecs', () => {
        const seeded = seedBuiltinSpecs(config.home, BUILTIN_FLOWS);
        if (seeded.seeded.length > 0) {
            log.info(`[flow] 内置模版已初始化到 ${specsRoot(config.home)}：${seeded.seeded.join(' / ')}`);
        }
        return seeded;
    });
    /**
     * 「某个成员上一轮的结局」查询器 —— **全进程一份、带 5s 缓存**（2026-11-26）。
     *
     * `chat.list` 与 `bots.rows` 每隔 1.5~6 秒都要这一份数据，每次重建要跑两条全表
     * json 分组（实测 529ms + 39ms）；三个 agent 在跑时它们几乎不停地跑，同连接的
     * 其他请求（chat.load / 点击后的 RPC）只能排队。缓存的理由与 TTL 取舍见
     * `createCachedTurnLookup` 的注释。
     */
    const lookupTurn = createCachedTurnLookup(store);
    /** 打点包一层：命中缓存是 Map 查（不报），未命中的那 529ms 会在日志里指名 `turnLookup` */
    const turnOf = (roomId: string, botId: string) => timed('turnLookup', () => lookupTurn(roomId, botId));

    // 作业账本要在 `bootstrapBots()` / 首个房间之前建好：`botOf` 装配工具时要用它。
    // 根目录 `<home>/log/job/runs`：与其余运行产物同根，清 home 就清干净。
    jobs = bootStage('jobs', () =>
        createJobRegistry({
            rootDir: join(config.home, 'log', 'job', 'runs'),
            // 作业起停也要推活动：作业不属于任何房间流，标题栏那颗「作业 N」靠它亮
            onChange: () => broadcastActivity(),
            // 房间已删 / 成员已退 → 回报 false：账本把结局记成 `delivered:false`（盘上 `done.json`
            // 的 `notified:false`），全局面板据此标「结局无人接」。用 `?.` 静默丢弃等于让这条活跑完
            // 之后没人知道 —— 那正是用户报的「逃逸」之一。
            onDone: (event, owner) => {
                const actor = bots.get(owner.roomId);
                if (actor === undefined) {
                    console.warn(`[job] 结束通知无人接：房间 ${owner.roomId} 已不存在（run ${event.run.id}）`);
                    return false;
                }
                return actor.notifyJobDone(owner, event);
            },
        }),
    );

    await bootStageAsync('bootstrap', bootstrapBots);

    // 对话框草稿的 owner 是 synthetic scope（`dlg:<用途>:<roomId>`）：删项目时已级联，
    // 剩下的（用户再也不打开那个对话框 / 房间 id 早就换掉）靠 TTL 收，别让库只增不减。
    const prunedDialogs = bootStage('pruneDrafts', () => store.pruneDraftOwners('dlg:', Date.now() - DIALOG_DRAFT_TTL));
    if (prunedDialogs > 0) log.info('清掉过期对话框草稿', { count: prunedDialogs });

    /**
     * diy2 的**命令面**（RPC）：浏览器侧唯一的 API（REST 已删，只剩 `/api/info` 探活）。
     *
     * handler 直接复用路由里的同一套领域操作，不再经过 req/res —— 错误用异常表达，
     * 由 rpc 传输层转成错误帧（HTTP 那边是 4xx/5xx）。
     */
    type Diy2Handlers = HandlersOf<typeof diy2Api>;

    /**
     * 附件库（懒建一次）：`<home>/blobs`。
     *
     * 与 entity-runtime 里 `defaultAttachmentReader` 写的是同一个路径 —— 上传落这里、
     * 模型侧从这里读。分叉过一次就等着「能上传但模型看不着」那种怪事。
     */
    let blobStore: ReturnType<typeof createBlobStore> | null = null;
    const blobs = (): ReturnType<typeof createBlobStore> => {
        blobStore ??= createBlobStore({ root: join(config.home, 'blobs') });
        return blobStore;
    };

    const bindDiy2Api = (server: ChannelServerBinding): void => {
        /*
         * ── 域自己的建 / 改 / 删（2026-12-11，u248「消除 room」）──
         *
         * 这三件事以前挤在 `rooms.create / update / remove` 里，入参还要带
         * `type: 'task' | 'project'` —— 一个泛型「建房」接口同时管两种域对象，
         * 正是「房」这层壳的语言。现在入口按域分开（`tasks.*` / `projects.*`），
         * 这段是它们共用的那部分：建行 + 建 bot + 建会话，改名，删（项目连带子任务）。
         */
        const createDomainRoom = (input: {
            type: 'task' | 'project';
            name: string;
            data?: Record<string, unknown>;
        }): Omit<Chat, 'data'> & Record<string, unknown> => {
            const { type, name } = input;
            const projectId = input.data?.['projectId'];
            // 归属校验的**权威在 store**（`writeTask` 拿库判断，缺了或指向不存在的项目都抛）。
            // 这里留一道只为一件事：在建房**之前**就拦掉，别先落下 entity / bots 行再失败
            // （那会留下一个没有房间的空实例）。所以判据必须与 store 一致 —— 查库，不是查内存表。
            if (type === 'task' && (typeof projectId !== 'string' || store.projectOf(projectId) === undefined)) {
                throw new Error('建任务需要有效的 projectId（任务必须有归属）');
            }
            const id = newEntityId();
            // 建房即建 bot（2026-12-09）：每个房间一个，颜色 / 人格取该类型的出厂值，
            // 不再有「先建角色模板、房间从模板派生成员」那一步
            store.ensureBot(type, id);
            const spec: Chat = {
                id,
                type,
                // 容器名跟着容器走：任务的标题 / 项目的名字都在 data 里
                data: type === 'task' ? { status: 'open', title: name, ...input.data } : { name, ...input.data },
                members: membersOf(id, type),
            };
            store.saveChat(spec);
            botOf(spec);
            // 回包与 `chat.list` **同一个形状**（域字段摊平、没有 `data`）——
            // 否则调用方要按「哪条命令」决定读 `room.data.number` 还是 `room.number`（2026-12-11 u248）
            return domainRowOf(store.listChats().find((room) => room.id === id) ?? spec);
        };

        const updateDomainRoom = (input: {
            id: string;
            name?: string;
            data?: Record<string, unknown>;
        }): Omit<Chat, 'data'> & Record<string, unknown> => {
            const actor = requireRoom(input.id);
            // 容器的名字落在自己的键上：任务叫 title，项目叫 name
            const namePatch =
                input.name === undefined ? {} : { [actor.spec.type === 'task' ? 'title' : 'name']: input.name };
            actor.update({
                ...(input.name === undefined && input.data === undefined ? {} : { data: { ...namePatch, ...input.data } }),
            });
            return domainRowOf(actor.spec);
        };

        const removeDomainRoom = (input: { id: string }): { id: string; deleted: string[] } => {
            const actor = requireRoom(input.id);
            /*
             * 级联删子任务：**查库，不查 `rooms`**（2026-12-08 懒建）。
             * 未激活的子任务不在 `rooms` 里，只遍历它会漏删 —— 那些任务会变成
             * 「项目没了、任务还在」的孤儿。
             */
            const victims =
                actor.spec.type === 'project'
                    ? [
                          input.id,
                          ...store
                              .listChats()
                              .filter((room) => room.data['projectId'] === input.id)
                              .map((room) => room.id),
                      ]
                    : [input.id];
            for (const roomId of victims) {
                bots.get(roomId)?.stop();
                bots.delete(roomId);
                store.deleteChat(roomId);
                broadcast(roomId, { kind: 'done' });
            }
            return { id: input.id, deleted: victims };
        };

        const handlers: Diy2Handlers = {
            info: async () => info(),
            usage: {
                // 看板与命令出口同一份数：只读 cost 列，不重新计价（见 entity-runtime/usage.ts）
                summary: async ({ input }) => usageSummary(store.db, input),
            },
            /**
             * 观测数据的读口（u84）：与 HTTP `/api/traces/*` **同一份实现**（`./traces-read`）。
             *
             * 为什么要进 RPC：`run_code` 里没有端口、也不知道 base URL，拼 HTTP 做不到；
             * 而别的 bot 要分析「这一轮发了什么」只能拿到对象才有用（沾 bash + 解析 JSON 就是浪费）。
             */
            traces: {
                turn: async ({ input }) =>
                    readTurnOf({
                        home: config.home,
                        ...(input.turnId === undefined ? {} : { turnId: input.turnId }),
                        ...(input.roomId === undefined ? {} : { roomId: input.roomId }),
                        ...(input.latest === undefined ? {} : { latest: input.latest }),
                        ...(input.seq === undefined ? {} : { seq: input.seq }),
                        ...(input.sinceSeq === undefined ? {} : { sinceSeq: input.sinceSeq }),
                        ...(input.limit === undefined ? {} : { limit: input.limit }),
                    }),
                step: async ({ input }) => stepOf({ home: config.home, turnId: input.turnId, seq: input.seq }),
                turns: async ({ input }) =>
                    turnsOf({
                        home: config.home,
                        roomId: input.roomId,
                        ...(input.limit === undefined ? {} : { limit: input.limit }),
                    }),
                series: async ({ input }) =>
                    seriesOf({
                        home: config.home,
                        roomId: input.roomId,
                        ...(input.limit === undefined ? {} : { limit: input.limit }),
                    }),
                recent: ({ input }) => recentSpansOf({ home: config.home, input }),
            },
            /*
             * 域自己的增删改（2026-12-11，u248）：入口按域分开，不再有泛型「建房」。
             *
             * `modelKey` 这两组都**不收**：房间/任务的模型真源在 bot 行上（`bots.update`），
             * 老 `rooms.create` 收了它也从来没落库 —— 与其继续假装支持，不如不收。
             */
            tasks: {
                create: async ({ input }) =>
                    createDomainRoom({
                        type: 'task',
                        name: input.title,
                        data: {
                            projectId: input.projectId,
                            ...(input.dir === undefined ? {} : { dir: input.dir }),
                            ...(input.body === undefined ? {} : { body: input.body }),
                        },
                    }),
                update: async ({ input }) =>
                    updateDomainRoom({
                        id: input.id,
                        ...(input.title === undefined ? {} : { name: input.title }),
                        data: {
                            ...(input.status === undefined ? {} : { status: input.status }),
                            ...(input.data ?? {}),
                        },
                    }),
                remove: async ({ input }) => removeDomainRoom({ id: input.id }),
            },
            projects: {
                create: async ({ input }) =>
                    createDomainRoom({
                        type: 'project',
                        name: input.name,
                        ...(input.dir === undefined ? {} : { data: { dir: input.dir } }),
                    }),
                update: async ({ input }) =>
                    updateDomainRoom({
                        id: input.id,
                        ...(input.name === undefined ? {} : { name: input.name }),
                        ...(input.data === undefined ? {} : { data: input.data }),
                    }),
                remove: async ({ input }) => removeDomainRoom({ id: input.id }),
            },
            bots: {
                list: async () => {
                    // 带上 domainType：界面拿它做「按类型」的展示（模型 chip 的标题等）。
                    // 身份表本身不含它（那是 `bots` 行的字段，不是化身的字段）。
                    const rows = new Map(store.listBots().map((row) => [row.id, row] as const));
                    return botIdentitiesOf(store).map((bot) => {
                        const row = rows.get(bot.id);
                        return {
                            ...bot,
                            type: row?.domainType ?? '',
                            ...(row?.reasoningEffort === undefined ? {} : { reasoningEffort: row.reasoningEffort }),
                        };
                    });
                },
                /**
                 * 每个席位一行状态：二级浮层（只要人动手的）与三级全量表**同一份**。
                 *
                 * 一行 = 房间 × 角色（成员由类型派生）。四态是**互斥单值**，优先级
                 * running > asking > needs-attention > idle —— 在跑时哪怕上一轮是错的也不催你
                 * （它自己会接着干）。
                 *
                 * 三路真源全部现成，这里**不另算一套**：在跑 = `runningBots()`、等回答 =
                 * `pendingAskRequests()` 里带 owner 的那张、上一轮结局 = `turnOf()`（与侧栏红
                 * 图标同源）。各算一份的话，「表格说出错、侧栏没事」那种对不上迟早出现。
                 */
                setModel: async ({ input }) => {
                    const bot = store.listBots().find((item) => item.id === input.botId);
                    if (bot === undefined) throw new Error(`bot 不存在：${input.botId}`);
                    store.setBotModel(input.botId, input.modelKey, input.reasoningEffort);
                    // 生效：房间的成员身份表重算（session 的 modelKey 是构造时快照 ——
                    // refreshIdentities 会把它换掉，下一轮就用新模型）
                    const roomId = bot.domainId;
                    if (roomId !== undefined) bots.get(roomId)?.refreshIdentities();
                    return { ok: true, botId: input.botId, modelKey: input.modelKey };
                },
                rows: async () => {
                    // 身份表直接从 `bots` 行现算（2026-12-09 起没有出生模板了）
                    const identities = new Map(botIdentitiesOf(store).map((bot) => [bot.id, bot] as const));
                    const instances = store.listBots();
                    const roleOf = (botId: string) => identities.get(botId);
                    /*
                     * 三级全量表要**全部房间**（2026-12-08 懒建）：
                     * 以前遍历 `bots.values()`，而现在 `rooms` 只装已激活的 ——
                     * 照旧写法，没打开的房间里那些「上轮出错」的席位就再也不出现在表里。
                     *
                     * 内存态（在跑 / 待答 / 排队）只对**已激活**的房间取：
                     *  · 在跑：没有库侧真源（见 `chat.list` 的注释），未激活 ⇒ 不可能在跑；
                     *  · 待答 / 排队：**库里有**（`asks` / `deliveries`），所以走库查覆盖全部房间。
                     */
                    const pendingAsks = store.pendingAsksByRoom();
                    const queuedAll = store.queuedByRoom();
                    const rows: BotRow[] = [];
                    for (const spec of store.listChats()) {
                        const hot = bots.get(spec.id);
                        // 一个快照拿全（2026-12-12，u262）：在跑 / 排队 都从它推，不再各问一个方法
                        const snapshots = hot?.snapshots() ?? [];
                        const running = new Set(snapshots.filter((snapshot) => snapshot.running).map((snapshot) => snapshot.botId));
                        /*
                         * 提问的 `owner` 才是「谁在等回答」；老数据 / 非成员发起的归不到人，不进表。
                         *
                         * 库侧只有题干（`pendingAsksByRoom`），没有 owner —— 所以 owner 仍从
                         * 已激活的 actor 取；未激活的房间给不出 owner 就**不进表**（与老口径一致：
                         * 归不到人的不进表）。这是有意的取舍：宁可少一行，也不凭空造一个 owner。
                         */
                        const asking = new Map<string, AskRequest>();
                        for (const request of hot?.pendingAskRequests() ?? []) {
                            if (request.owner !== undefined && !asking.has(request.owner)) {
                                asking.set(request.owner, request);
                            }
                        }
                        /*
                         * 排队数：**按 bot 的细粒度只能问 actor**（`queuedByBot`）；未激活的房间
                         * 退到库侧的「这个房间一共几条」（`queuedAll`）—— 页面至少要能看见
                         * 「这房间有活在排队」，不能让「没打开过」等于「没排队」。
                         */
                        const queued = new Map(
                            snapshots.filter((snapshot) => snapshot.queued > 0).map((snapshot) => [snapshot.botId, snapshot.queued]),
                        );
                        /*
                         * 候选成员 = 房间成员。
                         *
                         * 2026-12-06（u158/u163）：原来这里分两支 —— 普通房间用 `spec.members`，
                         * 工作流房间用「run 的 step_bots」。后半支**从未生效过**：
                         *   · `workflow_runs` 表已在迁移 051 删除，`workflowRunByRoom` 包着
                         *     try/catch 永远返回 undefined；
                         *   · 就算不删表，新的 `flow_runs` 也没有 `step_bots` 这列 ——
                         *     步骤 bot 在 flow 模型里是按 `spec` 的阶段现建的，不存在 run 上。
                         * 所以那支一直是死路，只是让读代码的人以为「step_bots 才是真相」。
                         * 旧引擎整体删除时一并收掉，现在只有一份真相。
                         */
                        const candidates: { botId: string; stepName: string }[] = spec.members.map((member) => ({
                            botId: member.botId,
                            stepName: '',
                        }));
                        for (const candidate of candidates) {
                            const role = roleOf(candidate.botId);
                            const instance = instances.find((bot) => bot.id === candidate.botId);
                            const modelKey = instance?.modelKey ?? role?.modelKey;
                            const turn = turnOf(spec.id, candidate.botId);
                            const ask = asking.get(candidate.botId);
                            // 唯一派生点（`protocol/bot-phase.ts`）：running > asking >
                            // needs-attention > idle。别在这里再写一遍优先级 —— 之前就是
                            // 这里一条 if 链、`chat.list` 另一条，两边慢慢走散。
                            const state: BotPhase = botPhaseOf({
                                running: running.has(candidate.botId),
                                asking: ask !== undefined,
                                outcome: turn?.outcome,
                            });
                            /*
                             * 排队数：先问 actor（**按 bot** 的细粒度，只有激活的房间才给得出）。
                             *
                             * 未激活的房间退到库侧的「这房间一共几条」—— 但那份数**分不出是谁**
                             * （`deliveries` 里明明有 bot_id，这里没按 bot 分组，为的是省一次查询）。
                             * 所以只挂在**第一个席位**上：每个席位都挂一遍会把同一个房间的总数
                             * 重复显示成 N 份，比不显示更误导。至少「这房间有活在排队」看得见。
                             */
                            const waiting =
                                queued.get(candidate.botId) ??
                                (hot === undefined && candidate === candidates[0] ? (queuedAll[spec.id] ?? 0) : 0);
                            rows.push({
                                roomId: spec.id,
                                roomTitle: roomTitleOf(spec),
                                roomType:
                                    spec.type === 'project'
                                        ? 'project'
                                        : spec.type === 'workflow'
                                          ? 'workflow'
                                          : 'task',
                                botId: candidate.botId,
                                botName:
                                    candidate.stepName !== '' ? candidate.stepName : (role?.name ?? candidate.botId),
                                botColor: role?.color ?? '#8b8b8b',
                                ...(typeof modelKey !== 'string' || modelKey.trim() === '' ? {} : { modelKey }),
                                state,
                                ...(turn === undefined
                                    ? {}
                                    : {
                                          outcome: turn.outcome,
                                          ...(turn.message === undefined ? {} : { outcomeMessage: turn.message }),
                                          lastTurnAt: turn.at,
                                      }),
                                ...(ask === undefined
                                    ? {}
                                    : { askId: ask.askId, askTitle: ask.questions[0]?.question ?? '' }),
                                ...(waiting === 0 ? {} : { queued: waiting }),
                            });
                        }
                    }
                    return { rows };
                },
                /**
                 * 批量「继续」：给选中的 (房间, 席位) 各发一条「继续」（已在跑的跳过）。
                 *
                 * 这是**派活**不是重启进程 —— bot 没有 start/stop 状态机，它只是房间成员；
                 * 「接着干」就是再给它一句话。所以走 `say` 的 recipients 定向，不新造一条
                 * 控制面（否则「继续」和「发消息」会成为两套语义）。
                 *
                 * 同一房间选中的多个席位合成**一条**消息：时间线上只出现一次「继续」，
                 * 各自的上下文各自接着跑。
                 */
                retry: async ({ input }) => {
                    const byRoom = new Map<string, string[]>();
                    for (const target of input.targets) {
                        const list = byRoom.get(target.roomId) ?? [];
                        if (!list.includes(target.botId)) list.push(target.botId);
                        byRoom.set(target.roomId, list);
                    }
                    const started: Array<{ roomId: string; botIds: string[] }> = [];
                    const skipped: Array<{ roomId: string; botId: string; reason: string }> = [];
                    for (const [roomId, botIds] of byRoom) {
                        const actor = chatOf(roomId);
                        if (actor === undefined) {
                            for (const botId of botIds) skipped.push({ roomId, botId, reason: '房间不存在' });
                            continue;
                        }
                        const members = new Set(actor.spec.members.map((member) => member.botId));
                        const running = new Set(actor.runningBots());
                        const targets = botIds.filter((botId) => {
                            if (!members.has(botId)) {
                                skipped.push({ roomId, botId, reason: '不是这个房间的成员' });
                                return false;
                            }
                            if (running.has(botId)) {
                                skipped.push({ roomId, botId, reason: '正在跑' });
                                return false;
                            }
                            return true;
                        });
                        if (targets.length === 0) continue;
                        started.push({ roomId, botIds: targets });
                        void actor
                            .say({ text: RETRY_TEXT, author: HUMAN, recipients: targets })
                            .catch((error: unknown) => {
                                broadcast(roomId, {
                                    kind: 'error',
                                    message: error instanceof Error ? error.message : String(error),
                                });
                            });
                    }
                    return { started, skipped };
                },
            },
            chat: {
                // 跨 bot 通信：author 必传，查不到就报错（不兜底成人类，也不静默忽略）
                post: async ({ input }) => {
                    const actor = requireRoom(input.id);
                    // author 接受两种 id：实例 id（`bot-<领域>`，新口径）或 profile id（老调用方）。
                    // 落库的 author.id 统一用**这个房间自己的实例 id** —— 历史消息才追得回是谁。
                    const member = actor.spec.members.find((item) => item.botId === input.author);
                    if (member === undefined) throw new Error(`rooms/post-unknown-author: ${input.author}`);
                    const bot = botIdentitiesOf(store).find((item) => item.id === member.botId);
                    if (bot === undefined) throw new Error(`rooms/post-unknown-author: ${input.author}`);
                    await actor.say({
                        text: input.text,
                        author: { id: bot.id, name: bot.name, color: bot.color, role: 'bot' },
                    });
                    return { ok: true };
                },
                /*
                 * `create` / `update` / `remove` **已移到 `tasks.*` / `projects.*`**（2026-12-11，u248）：
                 * 它们做的是域写入（建任务 / 建项目 / 改名 / 删容器连带子任务），不是「房间」的动作。
                 * 留在这里只会让「房」看起来有生命周期 —— 而它只是域实体的会话面。
                 */
                list: async () => {
                    // 打点：这三条是侧栏每次刷新都要跑的同步 SQL（实测冷库里 lastItemPerBot
                    // 529ms、其余几十 ms），卡住时日志里必须看得见是谁（./loop-lag）
                    const draftOwners = store.draftOwnersByKind();
                    const withInputDraft = new Set(draftOwners.input);
                    /*
                     * **房间全集从库里取，不从 `rooms` 取**（2026-12-08 懒建）。
                     *
                     * `rooms` 现在是「已激活的缓存」：没打开过的房间不在里面。而侧栏要的是
                     * **全部**房间 —— 那是 `store.listChats()`。
                     *
                     * 这一改正是启动提速的关键：以前这条 RPC 遍历 `bots.values()`，
                     * 而 `rooms` 装满 83 个房间的前提是启动时把它们全构造出来。现在
                     * 列表只读库（本来就这么设计：`listChats` 是投影），一个 actor 都不用建。
                     */
                    // 成员现派生（2026-12-10，`room_members` 已删）—— 工作流房的名单库侧拼不出来
                    const allRooms = store.listChats().map((room) => {
                        // 列表从库投影、不经过 actor（懒建），派生字段得在这里补：
                        // 不补的话侧栏/引用拿不到 `data.repo`（PR 引用就永远没有链接）
                        adoptRepo(room);
                        return { ...room, members: membersOf(room.id, room.type) };
                    });
                    const roomIds = allRooms.map((room) => room.id);
                    const lastItemAt = timed('chat.list.lastItemAtByRoom', () => store.lastItemAtByRoom(roomIds));
                    // 未读：只对有水位记录的房间逐个 count（没读过 = 0，见 store.unreadByRoom）
                    const unread = timed('chat.list.unreadByRoom', () => store.unreadByRoom());
                    /*
                     * 「排队中的投递」与「待答提问」的**库侧来源**（懒建之后必须走这里）。
                     *
                     * 以前这两项读 actor 的内存态（`queuedByBot()` / `pendingAskRequests()`），
                     * 于是「列表里看不出这房间在排队 / 在等你回答」这件事被绑在「actor 已存在」上。
                     * 但它们本来就有库：`queuedByBot` 内部就是数 `pendingDeliveries`，
                     * `AskGate` 的待答也是从 `asks` 表恢复出来的。这里一次查全量，比逐房间问 actor 更省。
                     */
                    const queuedByRoom = timed('chat.list.queuedByRoom', () => store.queuedByRoom());
                    const pendingAsksOf = timed('chat.list.pendingAsks', () => store.pendingAsksByRoom());
                    // 「上一轮出错的成员」：侧栏图标要变红（用户 2026-11-26：表格说「出错」而侧栏
                    // 图标没变，两处不一致）。数据与 `bots.rows` 同源（`turnLookupOf`），不各算一份。
                    // 打点包住**取数**那一下：命中缓存时是个 Map 查（<1ms），未命中才是 529ms
                    return allRooms.map((room) => {
                        const id = room.id;
                        const at = lastItemAt[id];
                        /*
                         * `running` 是**唯一**只能问内存的一项（「此刻哪个 bot 的 turn 在跑」）：
                         * 它没有库侧真源（`turn_open` 是崩溃残轮标记，不是活跃状态）。
                         * 所以只对**已激活**的房间查 —— 没激活的房间不可能在跑。
                         */
                        const hot = bots.get(id);
                        const running = hot === undefined ? 0 : hot.runningBots().length;
                        const pendingAskTitles = pendingAsksOf[id] ?? [];
                        const pendingAsks = pendingAskTitles.length;
                        // 上一轮结局不是 done 的成员数 —— **不排除在跑的**（用户 2026-11-26 原话：
                        // “表格说「出错」，左侧导航栏的任务图标也应该变状态”）。
                        // 之前排除在跑的理由是“它此刻正在挣扎”，但那样恰好把最该看见的情况
                        // （上轮被中断、这轮在重试）藏掉了：表格里写着「上轮 · 中断」，图标却什么都不说。
                        // 两件事本来就能并存 —— 红图标 = 上一轮有问题，绿点 = 此刻在跑。
                        let broken = 0;
                        for (const member of room.members) {
                            const turn = turnOf(id, member.botId);
                            // 「要你看」= 可继续 + 失败（`needsAttentionOutcome`）。
                            // 两条口径与 BotRow.state 共用同一个函数，但**这一个不排除在跑的**：
                            // 2026-11-26 用户要求「表格说第 N 轮出错，左侧图标也应变状态」，
                            // 在跑的成员上一轮有问题也要看得见（红图标与绿点呼吸并存）。
                            // 2026-11-29 修的一个旧病：`interrupted`（用户自己按停）以前也算错，
                            // 于是点过停止的席位会一直红着 —— 与「取消不算失败」同一个道理。
                            if (needsAttentionOutcome(turn?.outcome)) broken += 1;
                        }
                        // 排队中的投递（含重启后的待续跑）：以前列表里没有这个数，
                        // 于是房间「看着没事、其实排着队」或「明明在干、只是还没轮到它」都看不见
                        const queued = queuedByRoom[id] ?? 0;
                        return {
                            ...domainRowOf(room),
                            hasDraft: withInputDraft.has(id),
                            ...(running === 0 ? {} : { running }),
                            ...(queued === 0 ? {} : { queued }),
                            ...(pendingAsks === 0 ? {} : { pendingAsks }),
                            // 带题干：侧栏 ? 的 tooltip 要说清「问的是什么」，只说个数进房间还得自己翻
                            ...(pendingAsks === 0 ? {} : { pendingAskTitles }),
                            ...(at === undefined ? {} : { lastActivityAt: at }),
                            ...((unread[id] ?? 0) === 0 ? {} : { unread: unread[id] }),
                            ...(broken === 0 ? {} : { broken }),
                        };
                    });
                },
                /**
                 * 上报未读水位（房间打开且页面可见时由 UI 调）。
                 * 只前进不后退 —— 多个标签页 / 迟到的旧上报不能把水位拉回去。
                 */
                markRead: async ({ input }) => {
                    store.markRead(input.id, input.seq);
                    return { ok: true, seq: store.readSeqOf(input.id) ?? input.seq };
                },
                /*
                 * `rooms.status` / `rooms.setStatus`（active / paused / stopped）**已删除**
                 * （2026-12-11，u248「消除 room」）：全仓零调用。
                 *
                 * 它原本是「这一摊停没停」的对外出口（u239 / u57）；一房一 bot 之后：
                 *   · 工作流房的判据改成从 `flow_runs` 派生（`chatStatusOf(房)`，见 db.ts）；
                 *   · 其余房间没有「暂停一个 bot」这个动作了（bot 就是域实体本身）。
                 * 内部那套 `BotRuntime.pause()/halt()/resume()` 与 `store.chatStatusOf` 保留 ——
                 * `recover()` 仍按它甄别「重启后要不要续跑」。
                 */
                history: async ({ input }) => {
                    const actor = requireRoom(input.id);
                    // 分页（2026-11-26）：实测一次回包 **5.7 MB**（6000+ 条 items）——
                    // 前端 JSON.parse + 渲染就是那 2~5 秒的长任务（用户“切任务很慢”）。
                    // 默认只发**最近的 HISTORY_LIMIT 条**；`limit<=0` = 全量（用户点“加载更早”）。
                    // `total`/`hasMore` 让界面能说清“上面还有多少条没加载”。
                    const limit = input.limit ?? HISTORY_LIMIT;
                    const items = limit > 0 ? actor.lastItems(limit) : actor.items(0);
                    const total = limit > 0 ? actor.countItems() : items.length;
                    return {
                        items: trimToolResults(items),
                        total,
                        hasMore: items.length < total,
                        deliveries: actor.deliveries(),
                        asks: actor.pendingAskRequests(),
                        answered: actor.answeredAskRequests(),
                        // 服务端事实：谁还在跑。取房间自己的 `running` 集合（与广播同源），
                        // 客户端不再靠「有没有流式条目」倒推 —— 卡在等上游的那一轮没有流式条目。
                        speaking: actor.runningBots(),
                        // 在跑的那几轮从何时开始：刷新后消息头 / 「已用 Ns」靠它，
                        // 不能由客户端拿条目时刻去估（收轮时会跟 turn.end 给的 startedAt 跳一下）
                        runningTurns: actor.runningTurns(),
                        // 快照那一刻「在干什么」（2026-12-13）：progress 事件只在事实变化时才发，
                        // 新开的页面 / 重连拿不到当前值，首屏就会退化成「本轮跑了 ≥180s ⇒ 疑以卡住」。
                        progress: actor.progressFacts().map((row) => ({
                            botId: row.botId,
                            turnId: row.turnId,
                            awaiting: row.fact.awaiting,
                            step: row.fact.step,
                            ...(row.fact.toolStartedAt === undefined ? {} : { toolStartedAt: row.fact.toolStartedAt }),
                            idleMs: row.fact.idleMs,
                            alive: row.fact.alive,
                            stage: row.stage,
                        })),
                        // 跑过的每一轮的结算事实（落盘那份）：刷新后结算行靠它。
                        // 与上面那个分工：`runningTurns` 只含在跑的，这个是历史全量。
                        turnSettlements: actor.turnSettlements(),
                    };
                },
                wait: async ({ input }) => {
                    const actor = requireRoom(input.id);
                    const sinceSeq = input.sinceSeq ?? 0;
                    // 10s：要明显小于 run_code 的 30s 预算（见 protocol 里那条注释）
                    const deadline = Date.now() + (input.timeoutMs ?? 10_000);
                    // 轮询间隔：本地 sqlite 读一条 eq 读 200 次/秒不痛；再密就是给自己找 IO
                    const POLL_MS = 200;
                    for (;;) {
                        const fresh = actor.items(sinceSeq);
                        if (fresh.length > 0) {
                            // 只回最近 50 条：长轮询是「醒来看看」，不是拉全量（拉全量是 history 的事）
                            const tail = fresh.slice(-50);
                            return { timedOut: false, seq: tail[tail.length - 1]?.seq ?? sinceSeq, items: tail };
                        }
                        if (Date.now() >= deadline) return { timedOut: true, seq: sinceSeq, items: [] };
                        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
                    }
                },
                chat: async ({ input }) => {
                    let actor = requireRoom(input.id);
                    // `/skill:<名> …` 在这里就展开成技能块（见 expandSkillCommand 的注释）
                    const text = await expandSkillCommand(cwdOf(actor.spec) ?? config.workDir, input.text.trim());
                    // 附件在 zod 层已验过形状；这里再走一遍真源校验（防“zod 宽了、ref 却不对”）
                    // —— 网络边界上是最后一道，宁可炸在发消息时，也不要存进 db 后才发现。
                    const attachments =
                        input.attachments === undefined
                            ? []
                            : parseAttachmentRefs(input.attachments, 'chat.attachments');
                    if (text === '' && attachments.length === 0) throw new Error('text or attachments required');
                    /**
                     * 工作流房间：人的话投给**当前步的 bot**（2026-12-03 用户改口径）。
                     *
                     * 之前是「节点空闲 → quiet 只留痕」：用户实测发了话没人理、界面上也看不出
                     * 到底发生了什么（「无法对话发言吗？」）。现在一律投递：
                     *   · 节点在跑 → 并进当前轮（steer），不额外起一轮；
                     *   · 空闲 → 起一轮让它回应，人能拿到反馈；
                     *   · 文本里带 @ → 交给 `route()` 解析（点名优先于「当前步」）。
                     * 推进仍只认 `submit_step_result`：多一轮回答不会把步骤判成完成。
                     */
                    // 发言前先把成员同步一遍：老 run 的成员是启动那会儿的快照（见 syncMembers）。
                    // 同步会删掉内存里那份 actor 重建（refreshRoom），所以必须重新取一次 ——
                    // 拿着旧引用去 say，路由读的还是旧成员表（实测：成员补上了，回执仍「没有接收人」）。
                    /*
                     * 工作流房间的成员自愈（2026-12-05 用户：「@ 不出来，只看到工作流助手」）。
                     * 原来这里调旧引擎的 `syncMembers` —— 它按**已删的** workflow_runs 重算成员，
                     * 于是把阶段 bot 全删光、只剩任务 bot。新版按 flow_runs.bots 补齐（只补缺，不动已有）。
                     */
                    if (actor.spec.type === 'workflow') {
                        const run = flowRunOfRoom(store, actor.spec);
                        if (run !== undefined) {
                            /*
                             * `membersOf` 已经把「这个房的成员」算全了（workflow ⇒ owner，
                             * 拿不到 owner 才退回还活着的阶段 bot），所以不再「先写库再重建」：
                             * 名单变了就直接推给内存里的 actor（2026-12-10，`room_members` 已删）。
                             */
                            const members = membersOf(input.id, 'workflow');
                            if (!sameMembers(actor.spec.members, members)) {
                                actor.syncMember(members);
                            }
                        }
                    }
                    /*
                     * **默认对话对象 = 当前节点的 bot**（用户 2026-12-05：这不是工作流特性，是原来就有的）。
                     * 旧版从 room.data 的 cursor/stepBots 取，新版 flow 的状态在 flow_runs 里，
                     * 所以这段一直取到 undefined —— 人在工作流房间说话没人应答（2026-12-03 踩过）。
                     * 带「@」= 特指，交回正常路由。
                     */
                    const stepBot = ((): string | undefined => {
                        if (actor.spec.type !== 'workflow' || text.includes('@')) return undefined;
                        const run = flowRunOfRoom(store, actor.spec);
                        if (run === undefined || run.currentStage === null) return undefined;
                        // 一房一 bot：当前阶段的执行者就是 run 的唯一 bot
                        return run.botId === '' ? undefined : run.botId;
                    })();
                    void actor
                        .say({
                            text,
                            author: HUMAN,
                            attachments,
                            ...(stepBot === undefined ? {} : { recipients: [stepBot] }),
                        })
                        .catch((error: unknown) => {
                            broadcast(input.id, {
                                kind: 'error',
                                message: error instanceof Error ? error.message : String(error),
                            });
                        });
                    return { ok: true };
                },
                cancel: async ({ input }) => {
                    // `keepQueue` 已删（2026-11-28）：队列里没被处理的一律标 cancelled。
                    requireRoom(input.id).cancel({
                        ...(input.botId === undefined ? {} : { botId: input.botId }),
                    });
                    return { ok: true };
                },
                sessions: async ({ input }) => ({ sessions: requireRoom(input.id).sessionsInfo() }),
                /**
                 * **受理即返**：只发一条「要开始压缩了」的普通消息把 bot 叫醒，不跑压缩。
                 *
                 * 压缩本身是 bot 接下来那一轮里调 compress 工具完成的（摘要它自己写），
                 * 进展看会话里的消息与结论卡 —— 没有进度事件、没有取消（状态机已随
                 * 压缩 bot 化拆除，##58）。失败走 `error` 广播，跟发消息那条路一样。
                 */
                compact: async ({ input }) => {
                    const actor = requireRoom(input.id);
                    // 面板上的「保留最近几轮 / 是否摘要」是真参数，不传 = 房间缺省
                    const { requestId } = await actor
                        .compact(input.botId, {
                            ...(typeof input.keepTurns === 'number' ? { keepTurns: input.keepTurns } : {}),
                            ...(input.summarize === undefined ? {} : { summarize: input.summarize }),
                        })
                        .catch((error: unknown) => {
                            // bot 不在房间里：让用户看得见，不能静默
                            broadcast(input.id, {
                                kind: 'error',
                                message: error instanceof Error ? error.message : String(error),
                            });
                            return { requestId: '' };
                        });
                    return { requestId };
                },
                compactEstimate: async ({ input }) => {
                    // 只读：给面板画「这次大概花多少」，不产生任何状态
                    return requireRoom(input.id).compactEstimate(input.botId, {
                        ...(typeof input.keepTurns === 'number' ? { keepTurns: input.keepTurns } : {}),
                        ...(input.summarize === undefined ? {} : { summarize: input.summarize }),
                    });
                },
            },
            asks: {
                list: async ({ input }) => {
                    const actor = requireRoom(input.id);
                    return { asks: actor.pendingAskRequests(), answered: actor.answeredAskRequests() };
                },
                answer: async ({ input }) => {
                    const actor = requireRoom(input.id);
                    const outcome = actor.answerAsk(input.askId, input.answer as AskAnswer);
                    if (outcome.ok) return { ok: true };
                    throw new Error(outcome.code === 'bad-answer' ? outcome.reason : 'no such pending ask');
                },
                cancel: async ({ input }) => {
                    const actor = requireRoom(input.id);
                    if (!actor.cancelAsk(input.askId)) throw new Error('no such pending ask');
                    return { ok: true, pending: actor.pendingAsks() };
                },
            },
            drafts: {
                list: async ({ input }) => ({ drafts: store.listDrafts(input.owner) }),
                put: async ({ input }) => {
                    if (tooLargeDraft(input.value)) throw new Error('draft too large (max 256KB)');
                    return { updatedAt: store.putDraft(input.owner, input.field, input.value)?.updatedAt ?? 0 };
                },
                remove: async ({ input }) => {
                    store.deleteDraft(input.owner, input.field);
                    return { ok: true };
                },
            },
            journal: {
                list: async ({ input }) => ({ entries: store.journalOf(input.id, input.limit ?? 50) }),
            },
            /**
             * 模型目录（选模型器 / 新建房间的缺省值）。
             *
             * 真源是 `model.yaml`（`@diy-agent/model-catalog`），**不经过界面里的表**：界面原来自带
             * 一份 `PROVIDERS`（端点 / 价目 / 上下文窗口），与真配置各自演进 —— 「界面上能选、
             * 服务端发不出去」就是这么来的。回包永不含 key 值（账号只有名字与填没填）。
             */
            /**
             * 压缩策略的**运行配置**（2026-12-09 用户：自动压缩没法测）。
             *
             * 只暴露一个数：自动压缩的触发线（token）。默认是「窗口 − max(10%, 16k)」
             * （几十万），设成 2000 之类的值就能几轮内看见自动压缩真的跑起来。
             * 落到 `<home>/compact.json`：**重启仍生效**；`null` = 清掉（回到缺省口径）。
             */
            compact: {
                get: async () => ({ triggerTokens: config.compact.triggerTokens ?? null }),
                save: async ({ input }) => {
                    const value = input.triggerTokens;
                    const next = value === null || value === undefined ? undefined : Math.floor(value);
                    if (next !== undefined && !(Number.isFinite(next) && next > 0)) {
                        throw new Error('触发线要是正整数（或 null = 恢复缺省）');
                    }
                    const file = join(config.home, 'compact.json');
                    // 写盘 + 立刻改内存（thunk 读的是 config.compact，下一次压缩就用新值）
                    await writeFile(file, `${JSON.stringify(next === undefined ? {} : { triggerTokens: next }, null, 2)}\n`, 'utf8');
                    config.compact = { ...config.compact, ...(next === undefined ? { triggerTokens: undefined } : { triggerTokens: next }) };
                    return { triggerTokens: config.compact.triggerTokens ?? null };
                },
            },
            models: {
                // 配置页的「拉取最新目录」按钮：拉完回整页配置 + 这次的结果，界面一次刷新到位
                refreshSnapshot: async () => ({
                    ...modelConfigView(),
                    refresh: await pullModelsSnapshot(config.home),
                    snapshotAge: runtimeSnapshotAge(config.home),
                }),
                // `configured` / `snapshotMissing` 不是兼容字段，是**状态**：没有 model.yaml 的
                // 实例是一个明确形态（模型面不可用），界面顶部据此挂横幅 —— 不靠「目录恰好是空的」去猜。
                list: async () => {
                    const visionModelKey = readVisionModel(config.home) ?? undefined;
                    return {
                        providers: modelProviders(),
                        defaultModelKey: defaultModelKeyOf(),
                        ...(visionModelKey === undefined ? {} : { visionModelKey }),
                        configured: existsSync(config.modelConfigPath), // sync-io-ok: 模型配置状态自报，只判文件存在与否；与启动期 modelConfigHint 同源
                        modelConfigPath: config.modelConfigPath,
                        snapshotMissing: !snapshotAvailable(config.home), // sync-io-ok: 同上，用户文件或包内快照任一在
                    };
                },
                // ── 配置页（写侧）──────────────────────────────────────────
                //
                // 每个写方法都回一整页新快照：界面不必自己拼第二份状态，也就不会出现
                // 「服务端已经改了、界面上还是老的」这种最难解释的情形。
                config: async () => modelConfigView(),
                saveProvider: async ({ input }) => {
                    const args = argsOf(input);
                    const kind = args['kind'];
                    if (kind !== undefined && kind !== 'std' && kind !== 'custom') {
                        throw new Error('kind 只能是 std / custom');
                    }
                    writeProvider(config.home, {
                        providerId: textArg(args, 'providerId'),
                        ...(kind === undefined ? {} : { kind }),
                        ...(args['spec'] === undefined
                            ? {}
                            : { spec: args['spec'] as { id?: string; npm?: string; api?: string } }),
                        ...(args['models'] === undefined ? {} : { models: args['models'] as Record<string, never> }),
                        ...(args['filter'] === undefined
                            ? {}
                            : {
                                  filter: args['filter'] as {
                                      include?: readonly string[] | null;
                                      exclude?: readonly string[] | null;
                                  },
                              }),
                    });
                    return modelConfigView();
                },
                removeProvider: async ({ input }) => {
                    dropProvider(config.home, textArg(argsOf(input), 'providerId'));
                    return modelConfigView();
                },
                saveAccount: async ({ input }) => {
                    const args = argsOf(input);
                    const kind = args['kind'];
                    if (kind !== undefined && kind !== 'std' && kind !== 'custom') {
                        throw new Error('kind 只能是 std / custom');
                    }
                    const saved = writeAccount(config.home, {
                        providerId: textArg(args, 'providerId'),
                        name: textArg(args, 'name'),
                        value: textArg(args, 'value'),
                        ...(kind === undefined ? {} : { kind }),
                    });
                    // 只有长度：key 值到此为止（catalog 的硬边界，这里不越）
                    return {
                        config: modelConfigView(),
                        saved: { providerId: saved.providerId, name: saved.name, chars: saved.chars },
                    };
                },
                renameAccount: async ({ input }) => {
                    const args = argsOf(input);
                    relabelAccount(
                        config.home,
                        textArg(args, 'providerId'),
                        textArg(args, 'from'),
                        textArg(args, 'to'),
                    );
                    return modelConfigView();
                },
                removeAccount: async ({ input }) => {
                    const args = argsOf(input);
                    dropAccount(config.home, textArg(args, 'providerId'), textArg(args, 'name'));
                    return modelConfigView();
                },
                saveDefaultModel: async ({ input }) => {
                    const modelKey = argsOf(input)['modelKey'];
                    if (modelKey !== null && typeof modelKey !== 'string') {
                        throw new Error('modelKey 必须是字符串或 null');
                    }
                    writeDefaultModel(config.home, modelKey);
                    return modelConfigView();
                },
                saveVisionModel: async ({ input }) => {
                    const modelKey = argsOf(input)['modelKey'];
                    if (modelKey !== null && typeof modelKey !== 'string') {
                        throw new Error('modelKey 必须是字符串或 null');
                    }
                    if (modelKey !== null && !acceptsImagesOf(modelKey)) {
                        throw new Error(`视觉模型必须支持 image 输入：${modelKey}`);
                    }
                    writeVisionModel(config.home, modelKey);
                    return modelConfigView();
                },
            },
            /**
             * 任务的**需求账本树**（只读）。writer 只有 agent 的 `unit_*` 工具，
             * 界面是旁观者的窗口 —— 想改就在聊天里说。推导在 `unitBoard`（同一份纯函数）。
             */
            /**
             * 工作流（2026-12-01）：从目标启动一次运行 / 查实例 / 看当前位置。
             *
             * 只有启动是人点的；推进由 `turn.end` 自动触发（见 `botOf` 的 emit）。
             */
            // 新版工作流（单单元 + 阶段序列，2026-12-04）
            flow: {
                start: async ({ input }) =>
                    flowOf().start({
                        ownerId: input.ownerId,
                        ...(input.dir === undefined ? {} : { dir: input.dir }),
                        title: input.title,
                        ...(input.speech === undefined ? {} : { speech: input.speech }),
                        ...(input.specId === undefined ? {} : { specId: input.specId }),
                        ...(input.doc === undefined ? {} : { doc: input.doc }),
                        ...(input.acceptance === undefined ? {} : { acceptance: input.acceptance }),
                    }),
                list: async ({ input }) => ({ rows: flowOf().list(input.taskId) }),
                status: async ({ input }) => flowOf().status(input.runId),
                advance: async ({ input }) => {
                    await flowOf().advance(input.runId);
                    return { ok: true };
                },
                back: async ({ input }) => {
                    await flowOf().back(input.runId, input.stageId, input.reason);
                    return { ok: true };
                },
                cancel: async ({ input }) => {
                    await flowOf().cancel(input.runId);
                    return { ok: true };
                },
                pause: async ({ input }) => {
                    await flowOf().pause(input.runId);
                    return { ok: true };
                },
                retry: async ({ input }) => {
                    await flowOf().retry(input.runId);
                    return { ok: true };
                },
                setGear: async ({ input }) => {
                    await flowOf().setGear(input.runId, input.gear);
                    return { ok: true };
                },
                /*
                 * ── 可编辑的流程定义 spec（2026-12-06 u150/u151）──
                 *
                 * 这几个是**定义侧**：改它不影响任何已在跑的 run（run 用启动快照推进）。
                 * 让别的 run 用上新定义是另一个动作（u152 推送），不在这里。
                 */
                specList: () => {
                    /*
                     * 走 `flowOf().specOf` —— 与起 run **同一条路**（磁盘最新版 → 库 → 内置模版）。
                     *
                     * 原先这里只列库表 + 内置常量，于是磁盘上落了版本之后界面看不见
                     * （真机实测：手写 v2 后列表里还是 v0）。定义只有一个真源，
                     * 读的地方也只该有一处。
                     */
                    const specs = flowOf()
                        .listSpecIds()
                        .map((id) => {
                            try {
                                const spec = flowOf().specOf(id);
                                return {
                                    id,
                                    name: spec.name,
                                    version: spec.version,
                                    builtin: spec.builtin,
                                    stageCount: spec.stages.length,
                                };
                            } catch {
                                return undefined; // 目录坏了 / 解析失败：跳过，不让整个列表炸掉
                            }
                        })
                        .filter((row): row is NonNullable<typeof row> => row !== undefined);
                    return {
                        specs,
                        // 内置模版单列（界面用它做「出厂可选」那一组）
                        builtin: Object.entries(BUILTIN_SPEC_NAMES).map(([id, name]) => ({ id, name })),
                    };
                },
                specGet: ({ input }) => {
                    // 同样走 `specOf`：磁盘改了 yaml 要立刻读得到，不能只看库
                    const spec = flowOf().specOf(input.specId);
                    return {
                        id: input.specId,
                        name: spec.name,
                        stages: spec.stages,
                        version: spec.version,
                        builtin: spec.builtin,
                    };
                },
                specSave: ({ input }) => {
                    const stages = Array.isArray(input.stages) ? (input.stages as never[]) : [];
                    // 校验是唯一一道门：spec 可以经 RPC / 将来的导入进来，不能指望每个入口自己验
                    const errors = validateStages(stages);
                    if (errors.length > 0) return { ok: false, errors };

                    /*
                     * 发布 = 新增一个版本目录（2026-12-06 u166）。
                     *
                     * 用户：「每次编辑发布后形成新的版本，用以对比差异」—— 所以**不覆盖**旧版本。
                     * 版本号取目录里现有最大 + 1（不是 db 里那个计数器：目录可能被人删，
                     * 计数器不知道，用实际目录算才不会撞号）。
                     *
                     * 库表仍然写一份：运行的快照来源还是它，且别的地方（specList）按它列。
                     * 两份真源的过渡期到这里结束 —— 磁盘是**定义**的真源，库是**索引/缓存**。
                     */
                    let version: number;
                    try {
                        version = publishSpecVersion(config.home, input.specId, {
                            name: input.name,
                            stages: stages as never,
                        });
                    } catch (error) {
                        // 目录写不进去时**不假装成功**：库写成功而盘上没版本，用户以为发布了
                        return { ok: false, errors: [(error as Error).message] };
                    }
                    store.saveFlowSpec({ id: input.specId, name: input.name, stages });
                    return { ok: true, version };
                },
                specDrop: ({ input }) => {
                    const dropped = store.dropFlowSpec(input.specId);
                    return { ok: dropped, reason: dropped ? undefined : '内置 spec 能改不能删（或它不存在）' };
                },
                specPush: async ({ input }) => flowOf().pushSpec(input.runId, input.specId),
                setDoc: async ({ input }) => {
                    flowOf().setDoc(input.runId, input.doc);
                    return { ok: true };
                },
                rename: async ({ input }) => {
                    await flowOf().rename(input.runId, input.title);
                    return { ok: true };
                },
                toggleAcceptance: async ({ input }) => {
                    flowOf().toggleAcceptance(input.runId, input.itemId, input.field);
                    return { ok: true };
                },
                addAcceptance: async ({ input }) => {
                    flowOf().addAcceptance(input.runId, input.text);
                    return { ok: true };
                },
                removeAcceptance: async ({ input }) => {
                    flowOf().removeAcceptance(input.runId, input.itemId);
                    return { ok: true };
                },
                exportDoc: async ({ input }) => ({ markdown: flowOf().exportDoc(input.runId) }),
            },
            skills: {
                /**
                 * 技能清单（给 `+` 菜单与 `/skill:<名>` 补全）
                 *
                 * 按**房间的 cwd** 取，不是进程目录：三源里的项目那层跟任务目录走。
                 */
                list: async ({ input }) => {
                    // 查库而不是查内存里的 actor 表：房间可能是懒建的（没被激活就没有 actor），
                    // 与 `cwdOf` 的 roomData 同一判据
                    const spec =
                        input.roomId === undefined
                            ? undefined
                            : store.listChats().find((room) => room.id === input.roomId);
                    const cwd = spec === undefined ? config.workDir : (cwdOf(spec) ?? config.workDir);
                    return skillsOfCwd(cwd);
                },
            },
            workflow: {
                // 旧入口（`/workflow/<spec> 一句话`）保留可用，但落到**新版 flow**：
                // 旧引擎与旧表已删（迁移 051），再走旧路径只会报 no such table。
                start: async ({ input }) => {
                    const speech = typeof input.speech === 'string' ? input.speech.trim() : '';
                    const title =
                        typeof input.title === 'string' && input.title.trim() !== ''
                            ? input.title.trim()
                            : speech === ''
                              ? '新流程'
                              : speech.slice(0, 24);
                    const started = await flowOf().start({
                        // 旧协议仍叫 taskId（它的输入契约没改）；这里映射到新名字。
                        // 旧入口只留兼容，没人调 —— 前端只用 flow.start。
                        ownerId: input.taskId,
                        title,
                        // speech 必须透下去：flow.start 靠它「先落任务对话」（用户 2026-12-05），
                        // 只传 doc 的话任务对话里看不到「为什么起了这个工作流」。
                        ...(speech === '' ? {} : { speech }),
                        // 旧协议字段仍叫 templateId（输入契约不改），这里映射到 specId。
                        // u153：flow 这边的「可编辑定义」统一叫 spec —— 模版套出来就断开了，
                        // 而 spec 改了能推送回在跑的 run，两者语义不同。
                        specId:
                            typeof input.templateId === 'string' && input.templateId !== ''
                                ? input.templateId
                                : 'dev-review',
                        doc: speech,
                    });
                    return { runId: started.runId, roomId: started.roomId };
                },
                /*
                 * 这一组**全部走新版 flow**（2026-12-05）。
                 *
                 * 以前这里除了 `start` 之外全指旧引擎（`workflowOf()`），而旧表已被
                 * 迁移 051 删掉 —— 于是 `start` 建的是新 run、`list`/`status` 查的是
                 * 早已不存在的表。旧引擎的方法各自包了 try/catch 所以不报错，
                 * 表现为「工作流起来了，但列表里看不到、状态永远空」。
                 *
                 * 新旧模型字段不同（`status/cursor/round` vs `currentStage/gear`），
                 * 所以这里**不做字段搬运**：前端已经在读 flow.list/status 的快照。
                 */
                list: async ({ input }) => ({ runs: flowOf().list(input.taskId) }),
                status: async ({ input }) => flowOf().status(input.runId),
                pause: async ({ input }) => {
                    await flowOf().pause(input.runId);
                    return { ok: true };
                },
                // 旧「继续」= 新「重试」（人接管后要放行，靠它重新发指令）
                continue: async ({ input }) => {
                    await flowOf().retry(input.runId);
                    return { ok: true };
                },
                // 旧「停止」= 新「取消」
                stop: async ({ input }) => {
                    await flowOf().cancel(input.runId);
                    return { ok: true };
                },
                // 与 `start_workflow` 的 templates 同一份清单（u245）：磁盘上的自定义 spec 也算
                templates: async () => ({ rows: specChoices() }),
            },
            units: {
                /**
                 * 一条需求的**全貌**：需求本身 + 挂在它上面的决策/其它日志。
                 *
                 * 为什么按需取而不是 list 一次给全（2026-11-27）：目标页首屏只要需求层，
                 * 决策只在点开某条时才看 —— 一次全给等于每 5 秒轮询几百条详情。
                 */
                get: async ({ input }) => {
                    const board = boardOf(input.id);
                    const row = board.rows.find((item) => item.id === input.unit);
                    if (row === undefined) throw new Error(`没有这条需求：${input.unit}`);
                    const quotes = sourceQuotesOf(store.itemsByIds([row.source]));
                    const [withQuote] = withSourceQuotes({ ...board, rows: [row] }, quotes).rows;
                    // 决策 / 其它日志：journal 上是 append-only 的，按 unit 过滤就是这条需求的决策清单
                    const journal = store.journalOf(input.id, 400).filter((entry) => entry.unit === input.unit);
                    // 2026-12-09 一级账本：没有「子项」这回事了（子项文字已并进父条），
                    // 这一项留成空数组给老前端兜底 —— 界面早就不画它了（tests/unitBoardList 钉着）。
                    return {
                        need: withQuote ?? row,
                        children: [] as Array<{ id: string; title: string; status: string; accept: string }>,
                        decisions: journal.filter((entry) => entry.kind === 'decision'),
                        notes: journal.filter((entry) => entry.kind !== 'decision'),
                    };
                },
                /**
                 * 产物清单（2026-11-28）：lab 地址 / 阶段文档 / PR / 截图。
                 *
                 * 由宿主在落消息时**自动识别**（`recordArtifacts`，见 entity-runtime/artifacts.ts）：
                 * 人说到的地址、agent 跑完 lab 打印的端口、写到 `docs/plans/` 的文件路径都在里面。
                 * 界面只读 —— 产物归属靠 `unit_id`（当轮 doing 的那条需求），人不需要手动搬。
                 */
                artifacts: async ({ input }) => {
                    const rows = store.listArtifacts(input.id, input.unit);
                    return { rows };
                },
                /**
                 * 一条需求的**原始存储**：库里的那一行 + 挂它的 journal 事件。
                 * 详情页的「源码」就是它 —— 不是视图投影（投影会补缺省值，看着像原文）。
                 *
                 * 2026-11-27：`steps`（挂在需求下的步骤行）随 `kind = 'step'` 一起退役。
                 */
                list: async ({ input }) => {
                    const board = boardOf(input.id);
                    // 「来自哪句话」要能当场核对：光有 message id，人还得自己点进去看是谁说的。
                    // 所以这里把 source 解开成「发言人 + 原话」贴上（纯函数 `withSourceQuotes`），
                    // 解不开的（消息已剪 / 老数据 / 非人类触发）就**不贴** —— 不知道比编一个强。
                    const ids = board.rows.map((row) => row.source).filter((id) => id !== '');
                    // 账本一眼要看的是「现在做哪一批」（2026-12-12）：批级内容（怎么做 / 统一的勾 /
                    // 验收场景 / worktree）只在批上，`boardOf` 已经带回来了（不在这里再查一次）。
                    return withSourceQuotes(board, sourceQuotesOf(store.itemsByIds(ids)));
                },
                /**
                 * 模型读到的 `units` 节原文。
                 *
                 * 与上下文注入**同一份代码**（`unitsContextText()`）：界面若自己再拼一遍文本，
                 * 两边迟早在溢出退化 / 哪些条目点名上分叉，而人看这一页恰恰是在核对
                 * 「模型到底读到了什么」。
                 */
                text: async ({ input }) => unitsContextText(boardOf(input.id)),
                /**
                 * **库里那几行**（2026-12-13 用户要「真数据，不要为 UI 拼的」）：
                 * `task_units` 与 `task_batches` 的原始行，不补缺省、不做视图投影。
                 *
                 * 为什么和 `text` 分成两个方法：`text` 是**装配产物**（同一份事实算成
                 * 模型读的 YAML），人核对时既想知道「库里到底存了什么」，也想看「模型读到什么」——
                 * 两者混成一个面板，就会把投影当成原文。
                 */
                storage: async ({ input }) => ({
                    units: store.listUnits(input.id),
                    batches: store.listBatches(input.id),
                }),
                /**
                 * 人改需求正文（2026-12-10 用户裁：「需求变为可以人工修改」）。
                 *
                 * 为什么这条要开在人手上：需求是**人的原话**，bot 只是执行者；人想改口径不该
                 * 绕过去让 bot 代写（那样上下文里看到的是 bot 的翻译）。只动 `requirement` 一格，
                 * todo 勾 / 状态 / 聚焦一概不碰。
                 */
                setRequirement: async ({ input }) => {
                    const unit = store.unitOf(input.id, input.unit);
                    if (unit === undefined) throw new Error(`没有这条需求：${input.unit}`);
                    const requirement = input.requirement.trim();
                    if (requirement === '') throw new Error('需求正文不能为空（要删就取消这条）');
                    // 只动 requirement 一格（plan / todos / 意见都不在 unit 上了，2026-12-13 清了这些列）
                    store.saveUnit({ taskId: input.id, id: unit.id, requirement, status: unit.status });
                    return { ok: true, requirement };
                },
                /**
                 * **完成**（2026-12-10 用户裁：把「等你验收 / 关闭」合并成「完成 / 取消」两颗按钮）。
                 *
                 * 人的两个动作，二选一：
                 * - `accept` = 完成：我验收了，收口；
                 * - `close`  = 取消：不要了（关掉未完成的条目本来就是这个语义）。
                 *
                 * 逐条勾已经没了（todo 只有一个 bot 的勾），所以「完成」不再需要先勾什么 ——
                 * 人看一眼觉得行就点。事件照发，模型下一轮看得见。
                 */
                accept: async ({ input }) => {
                    const unit = store.unitOf(input.id, input.unit);
                    if (unit === undefined) throw new Error(`没有这条需求：${input.unit}`);
                    // 批注归批次（2026-12-13）：单条「完成」不再收批注 —— 批注只在批次卡上收
                    store.saveUnit({
                        taskId: input.id,
                        id: unit.id,
                        requirement: unit.requirement,
                        status: 'closed',
                    });
                    return { ok: true, status: 'closed' };
                },
                /**
                 * **整批收**（2026-12-12 用户裁）：同一批里 bot 全勾完、人还没验的，一次收掉。
                 *
                 * 判据复用 `unitBoard().waiting`（与人点单条时看到的那一档完全一致），不另写一套 ——
                 * 两套判据迟早会分叉，而这一页恰恰是人在核对「我说的一批到底指哪几条」。
                 * 没做完 / 已关的原样留着，返回里点名 `skipped`：不静默只收一半。
                 * 不接空串：未分批的条目彼此不相干，一起收等于把一堆活按「没分组」关掉。
                 */
                acceptBatch: async ({ input }) => {
                    // 收批走仓储层那一条（2026-12-12 批次成实体后它按**批号**收）：
                    // todo 没勾完直接报错、requirements 里还 open 的一次关掉、批次变 closed。
                    // 逐条验收仍走 `units.accept`，这里只是把「点 N 次」变成「点 1 次」。
                    const result = store.acceptBatch(input.id, input.batch);
                    return { ok: true, batch: result.batch, closed: result.closed };
                },
                /**
                 * 批次的读写口（2026-12-12）：一个任务同时只有一批，所以只需要
                 * 「看 / 开（改）/ 踢出 / 放弃」四个动作 —— 不造排队、优先级、多批并行。
                 */
                batch: {
                    list: async ({ input }) => ({
                        batches: store.listBatches(input.id),
                        active: store.activeBatchOf(input.id) ?? null,
                    }),
                    save: async ({ input }) => {
                        const batch = store.saveBatch({
                            taskId: input.id,
                            ...(input.batchId === undefined ? {} : { id: input.batchId }),
                            ...(input.title === undefined ? {} : { title: input.title }),
                            ...(input.requirements === undefined ? {} : { requirements: input.requirements }),
                            ...(input.plan === undefined ? {} : { plan: input.plan }),
                            ...(input.accept === undefined ? {} : { accept: input.accept }),
                            ...(input.invariant === undefined ? {} : { invariant: input.invariant }),
                            ...(input.git === undefined ? {} : { git: input.git }),
                            ...(input.todos === undefined
                                ? {}
                                : {
                                      todos: input.todos.map((todo, index) => ({
                                          id: todo.id ?? `c${String(index + 1)}`,
                                          text: todo.text,
                                          done: todo.done === true,
                                          note: todo.note ?? '',
                                      })),
                                  }),
                        });
                        return { ok: true, batch };
                    },
                    remove: async ({ input }) => ({
                        ok: true,
                        batch: store.dropBatchRequirement(input.id, input.unit, input.batchId),
                    }),
                    close: async ({ input }) => {
                        const id = input.batchId ?? store.activeBatchOf(input.id)?.id;
                        if (id === undefined) throw new Error('这个任务没有当前批次');
                        // 只关批、不动条目：条目回待选池（是「不做了」而不是「都做完了」）
                        return { ok: true, batch: store.saveBatch({ taskId: input.id, id, status: 'closed' }) };
                    },
                    /**
                     * 人写一条批注（2026-12-13 用户裁：**只在批次卡上写，永远对整批**）。
                     *
                     * 为什么不在条目上写：bot 一轮干的是一整批，两份记录它要读两处；
                     * 而且「这几条都不行 / 这批方向错了」这类话没有单条可以挂。
                     */
                    annotate: async ({ input }) => ({
                        ok: true,
                        batch: store.annotateBatchNote(input.id, input.text, input.batchId),
                    }),
                    /** 人收掉一条批注：`check → done`（bot 只能盖章，收掉必须是人） */
                    resolveNote: async ({ input }) => ({
                        ok: true,
                        batch: store.resolveBatchNote(input.id, input.noteId, input.batchId),
                    }),
                },
                /**
                 * 人自己关闭 / 重开一条（2026-12-09 用户裁「关闭权在人」）。
                 *
                 * 与 agent 的 `unit_update` 分工：那边有「验收没全过不许关」的闸，这边**没有** ——
                 * 人关掉一条没完成的条目，语义就是取消（用户原话：「关闭没有完成的任务本质应该
                 * 就是取消了」），所以不另设 cancelled 状态。
                 */
                close: async ({ input }) => {
                    const unit = store.unitOf(input.id, input.unit);
                    if (unit === undefined) throw new Error(`没有这条需求：${input.unit}`);
                    const closed = input.closed !== false;
                    store.saveUnit({
                        taskId: input.id,
                        id: unit.id,
                        requirement: unit.requirement,
                        status: closed ? 'closed' : 'open',
                    });
                    return { ok: true, status: closed ? 'closed' : 'open' };
                },
            },
            links: {
                list: async ({ input }) => {
                    const links = store.linksOf(input.id);
                    return {
                        out: links.out.map((link) => ({ id: link.to, kind: link.kind, ...labelOf(link.to) })),
                        in: links.in.map((link) => ({ id: link.from, kind: link.kind, ...labelOf(link.from) })),
                    };
                },
                add: async ({ input }) => {
                    store.link(input.id, input.to, input.kind ?? 'related');
                    return { ok: true };
                },
                remove: async ({ input }) => ({ removed: store.unlink(input.id, input.to, input.kind) }),
            },
            /**
             * run 表的**只读投影** + 停一个。
             *
             * 与 agent 的 `job list` / `job kill` 同一份账本、同一套语义（`visible` 在这里是
             * 全部：一个实例一张表，界面看的就是这张表）。时长按**现在**算 —— 界面上那个
             * 秒表要跳，不能等下一次 `job status` 回来才知道过去了多久。
             */
            /**
             * 附件：字节进（粘贴 / 拖拽 → blobs）/ 字节出（界面显示缩略图）。
             *
             * blobs 根与 room 的附件读法**同一个约定**（`<home>/blobs`，见 entity-runtime 的
             * `defaultAttachmentReader`）—— 上传落一份、模型侧读同一份，不复制真相。
             */
            attachment: {
                put: async ({ input }) => {
                    const bytes = Buffer.from(input.base64, 'base64');
                    if (bytes.byteLength === 0) throw new Error('附件内容为空');
                    return blobs().putBytes({
                        bytes,
                        source: input.source ?? 'paste',
                        ...(input.name === undefined ? {} : { name: input.name }),
                        ...(input.mime === undefined ? {} : { mime: input.mime }),
                    });
                },
                get: async ({ input }) => {
                    const ref = parseAttachmentRef(input.ref, 'attachment.get');
                    const bytes = ref.type === 'stored' ? await blobs().read(ref) : await readFile(ref.path);
                    return { base64: Buffer.from(bytes).toString('base64'), mime: ref.mime };
                },
            },
            /**
             * dev 专用（生产实例上 `devChaos` 是 undefined ⇒ 这几个 handler 直接报错，
             * 等于没绑）。界面只在 `import.meta.env.DEV` 下渲染那块面板，CLI 也只在 dev 用。
             */
            dev: {
                state: async () => devChaosOrThrow().state(),
                apply: async ({ input }) => devChaosOrThrow().apply(input.faults),
                off: async () => devChaosOrThrow().off(),
                presets: async () => ({ presets: CHAOS_PRESETS }),
            },
            /*
             * 受管外部服务（##63/#65）：判据全在 ./services（CLI 与界面共用一份）。
             * `list` 每次现算（探端口 / pid / 健康），所以界面刷新就是真相，不需要推送。
             */
            services: {
                list: async () => ({ services: await listServices(config.deviceHome) }),
                start: async ({ input }) => ({ service: await startService(config.deviceHome, input.name) }),
                stop: async ({ input }) => ({
                    service: await stopService(config.deviceHome, input.name, { force: input.force === true }),
                }),
                /** 重起：判据在 `restartService`（碰见「别人的进程」默认报错；`force` 才强杀） */
                restart: async ({ input }) => ({
                    service: await restartService(config.deviceHome, input.name, {
                        ...(input.force === undefined ? {} : { force: input.force }),
                    }),
                }),
                logs: async ({ input }) => ({
                    name: input.name,
                    logFile: logPath(config.deviceHome, input.name),
                    text: await serviceLog(config.deviceHome, input.name, input.lines ?? 40),
                }),
                config: async ({ input }) => ({
                    service: await updateServiceConfig(config.deviceHome, input.name, {
                        ...(input.autoStart === undefined ? {} : { autoStart: input.autoStart }),
                        ...(input.stopWithApp === undefined ? {} : { stopWithApp: input.stopWithApp }),
                    }),
                }),
            },
            jobs: {
                list: async () => ({ rows: jobs.list().map(jobRowOf) }),
                kill: async ({ input }) => ({ ok: jobs.kill(input.id) }),
                /** 输出尾巴：与 agent 的 `job output` 同一个 `registry.tail`（同一套截断 / 去色） */
                tail: async ({ input }) => {
                    const tail = await jobs.tail(input.id, input.lines ?? 40);
                    return tail === undefined ? { found: false } : { found: true, tail };
                },
            },
            /*
             * 启动恢复清单（2026-12-08）：把「上次还挂在半路的东西」列给人看，由人决定恢复哪些。
             *
             * 用户原话：「更好的方案是显示一个清单，让用户判断是否恢复启动前的运行中的对话」。
             * 两条来源（都是只读，不构造 actor、不发指令）：
             *   · 房间 —— `deliveries` 里还没投出去的（`pending` / `working`）；
             *   · 工作流 —— `flow_runs` 里还是 `running` 的（进程死了没人推它）。
             */
            recovery: {
                list: async () => {
                    // 本实例已经给过一次了（刷新 / 换窗口 / 重挂载一律给空，见文件里的 `recoveryServed`）
                    if (recoveryServed) return { rooms: [], runs: [] };
                    /*
                     * 房间侧：**一条 SQL 问完全部**（`store.interruptedByRoom`），判据是
                     * 「上一进程留下的账」—— 不是「现在还有多少未完结」，更不是「多久没产出」
                     * 的猜测（2026-12-13 用户：「我只需要重启后列出上次打断的」）。
                     *
                     * 为什么换掉 `pendingByRoom` + `lastItemAt` 那套：它会把**历史脏行**一起数进来 ——
                     * `turns` 是 2026-12-11 才建的，那之前的轮没有行，于是那批 `working` 永远
                     * 被判成「孤儿」（生产库 9 条、lab 库 1 条，全是早就死掉的会话）。
                     * 新判据在 SQL 里一次排除：`pending` 看「本进程没动过」，`working` 看
                     * 「那一轮真的没收尾且开始于本进程之前」（见 `interruptedByRoom`）。
                     */
                    const interrupted = store.interruptedByRoom(appBootAt);
                    const roomTitles = new Map(store.listChats().map((room) => [room.id, roomTitleOf(room)] as const));
                    const lastItemAt = store.lastItemAtByRoom(Object.keys(interrupted));
                    const now = Date.now();
                    const rooms = Object.entries(interrupted)
                        .map(([id, messages]) => {
                            const at = lastItemAt[id];
                            return {
                                id,
                                title: roomTitles.get(id) ?? id,
                                messages,
                                // 「多久没动静」只是给人判断的补充，已经**不是**判据
                                ...(at === undefined ? {} : { idleMs: now - at }),
                            };
                        })
                        // 消息多的排前面：人最先想恢复的通常是「积压最多」的那个
                        .sort((left, right) => right.messages - left.messages);
                    /*
                     * 工作流侧：`listActiveFlowRuns` 就是「还 running 的那批」，
                     * 与 `recoverActive` 读的是同一个查询 —— 清单与实际恢复不会对不上。
                     */
                    /*
                     * 工作流侧同理：`running` 只是「没人把它收口」，**不等于僵死**。
                     * 房间还在产出 ⇒ 那条 run 正在被推进（工作流的 tick 由房间事件驱动），
                     * 拿它去问人「要不要恢复」等于每次开页面都问一遍「要继续跑吗」。
                     *
                     * 不能改用「`updated_at` 早于 `bootAt`」：run 没有心跳，长阶段执行中它
                     * 不更新 —— 会把**正在跑**的那条当成上次遗留。所以单独查一次房间产出。
                     */
                    const activeRuns = store.listActiveFlowRuns();
                    const runLastItemAt = store.lastItemAtByRoom(
                        activeRuns.map((run) => run.roomId).filter((id): id is string => id !== null),
                    );
                    const runs = activeRuns
                        .filter((run) => {
                            if (run.roomId === null) return true;
                            const at = runLastItemAt[run.roomId];
                            if (at === undefined) return true;
                            return now - at > RECOVERY_STALE_MS;
                        })
                        .map((run) => ({
                            id: run.id,
                            title: run.title,
                            roomId: run.roomId,
                            currentStage: run.currentStage,
                            updatedAt: run.updatedAt,
                        }));
                    // 交出去这一刻就算给过了：之后同实例内不再重复提示（用户 2026-12-09）
                    recoveryServed = true;
                    return { rooms, runs };
                },
                run: async ({ input }) => {
                    /*
                     * 房间：`recover()` 重投未投递消息（与自动续跑同一个入口，不存在第二份实现）。
                     * 只激活**被选中**的那几个 —— 没选中的房间继续懒着，一个会话文件都不读。
                     */
                    const resumedRooms: string[] = [];
                    for (const roomId of input.rooms ?? []) {
                        const actor = chatOf(roomId);
                        if (actor === undefined) continue;
                        resumedRooms.push(roomId);
                        void actor.recover().catch((error: unknown) => {
                            log.warn('恢复房间失败', { roomId, error: (error as Error).message });
                        });
                    }
                    /*
                     * 工作流：`recoverActive` 只认「running 且房间不忙」，所以**不能只恢复一条** ——
                     * 它是全量入口。选中的那几条先挑出来，把它标成 running 再走同一条路？
                     *
                     * 不：那等于自己再造一个「按 id 推进」的实现，与看门狗 / turn.end 的判据分叉。
                     * 现在的做法是**照常调全量入口**，但只在人明确点了「恢复工作流」时才调 ——
                     * 清单的价值在于「要不要让它跑」，而不是「精确到某一条」。
                     */
                    const resumedRuns: string[] = [];
                    if ((input.runs ?? []).length > 0) {
                        const wanted = new Set(input.runs ?? []);
                        for (const run of store.listActiveFlowRuns()) {
                            if (wanted.has(run.id)) resumedRuns.push(run.id);
                        }
                        flowOf().recoverActive();
                    }
                    return { rooms: resumedRooms, runs: resumedRuns };
                },
            },
        };
        // 包一层耗时记录（RPC 方法 p99）；方法名来自路径，不含 roomId / botId（无高基数）
        server.use({
            prefix: 'diy2',
            api: diy2Api,
            handlers: wrapHandlers(handlers, '', {
                /**
                 * RPC 失败**必须留一行日志**（2026-12-10 用户报「输入框上弹 database is locked，
                 * 但没有系统错误日志」）。原来只记耗时与 span，盘上一行都没有 —— 事后无从查起。
                 *
                 * SQLite 的 `database is locked` 额外说明怎么处置：它几乎总是「另一个写者」，
                 * 光这四个字既不说谁、也不说等多久。
                 */
                onError: (method, error) => {
                    const hint = dbLockHintOf(error);
                    log.error(
                        `[rpc] ${method} 失败${hint === undefined ? '' : ` —— ${hint}`}`,
                        { rpc: method, ...(hint === undefined ? {} : { hint }) },
                        error,
                    );
                },
            }),
        });
    };

    // ── 进程内的第二份命令面：给 `run_code` 用 ──
    // 为什么再绑一份而不是让模型自己拼 `createMemTransportPair`：
    //   · 调用方（模型代码）只该看到 `api.bots.update({…})` 这种强类型调用；
    //   · 换引擎（进程内 vm → worker / 子进程）时改的是这里传什么 client，模型代码不动。
    // 为什么走 mem 而不是裸调 handler：零序列化的好处拿到了，zod 校验与契约仍然生效。
    {
        const mem = createMemTransportPair();
        bindDiy2Api(new ChannelServerBinding(mem.serverTx));
        codeHost = {
            runtime: defaultCodeRuntime,
            api: createTypedClient(new ChannelClientBinding(mem.clientTx), diy2Api, { prefix: 'diy2' }),
            // 前缀 `diy2` 会从 path 里剥掉：模型看到的是 `api.bots.list`，照抄才对得上
            // descOf：每个方法的用途在 protocol 包那张表里（38 条并排才看得出撞车/可合并），
            // 不写在各处 `RpcSchema.unary({desc})` —— 模型读 apiHelp 是为了判断该不该用
            apiHelp: apiHelpOf(diy2Api, { prefix: 'diy2', descOf: (path) => METHOD_DESC[path] }),
        };
    }

    // RPC 面：事件流（WS）+ 命令面。与 SSE 并存一段时间 —— 客户端切过去、验证稳定后再删 SSE。
    const rpc = createRpcSocket({
        attach,
        attachActivity,
        /*
         * 存在性检查**不激活房间**（2026-12-08 懒建）。
         *
         * `hasRoom` 只是「订这个房间之前先确认它还在」—— 拿它去 `chatOf()` 会在**订阅那一刻**
         * 就把 actor 建出来，等于「打开侧栏里每个房间的流」= 全量构造，懒建白做。
         * 判据查库就行（一次主键点查）。
         */
        hasRoom: (roomId) => store.listChats().some((room) => room.id === roomId),
        bind: bindDiy2Api,
    });

    info = (): Diy2AppInfo => ({
        app: APP_ID,
        pid: process.pid,
        port: opts.port?.() ?? (config.port === 0 ? null : config.port),
        home: config.home,
        env: config.env,
        // `variant` 是老字段（读者还在用它）：现在 = 入口名（launch），两者不再各算一遍
        variant: config.launch,
        launch: config.launch,
        name: config.name,
        tools: config.tools,
        monitor: monitorOf(),
    });

    const close = (): void => {
        stopSnapshotRefresh?.();
        stopSnapshotRefresh = undefined;
        lagMonitor?.stop();
        lagMonitor = undefined;
        void cpuProfileWatch?.stop();
        cpuProfileWatch = undefined;
        rpc.close();
        subscribers.clear();
        activitySinks.clear();
    };

    // 装配汇总：一行说清各段耗时（以及总计）。卡顿排查第一眼就看这行。
    const totalMs = bootTimings.reduce((sum, item) => sum + item.ms, 0);
    const detail = bootTimings.map((item) => `${item.stage}=${Math.round(item.ms)}ms`).join(' ');
    log.warn(`[diy2:boot] 装配完成 total=${Math.round(totalMs)}ms | ${detail}`);
    const slowest = bootTimings.reduce((a, b) => (a.ms >= b.ms ? a : b), { stage: 'none', ms: 0 });
    if (slowest.ms >= 500) {
        log.warn(`[diy2:boot] 启动卡顿主因：${slowest.stage}（${Math.round(slowest.ms)}ms）`);
    }

    return {
        handle,
        resume,
        /** 起看门狗（入口无条件调，不随 `--resume` 关） */
        startWatchdog: startFlowWatchdog,
        /** 停看门狗（close 时顺手调；测试里也用它收尾） */
        stopWatchdog: () => {
            stopWatchdog?.();
            stopWatchdog = undefined;
        },
        handleUpgrade: rpc.handleUpgrade,
        rpcStreams: rpc.streams,
        info,
        close,
    };
}
