// flow.ts —— 新版工作流宿主（2026-12-04 第三轮简化）。
//
// 模型：**一个 run = 一个任务单元 + spec 定义的阶段序列**。
// 与旧 `workflow.ts` 并存：旧的（工作项 × 节点矩阵）只读留档；新的写 `flow_runs`。
//
// 一次运行的完整寿命：
//   start（建 room + 阶段 bot）→ tick（启动当前 bot 阶段）→ report（bot 交结构化结论）
//   → 按阶段的 executor 决定自动推进还是停下等人 → 人 advance / back / cancel → completed
//
// 几个刻意的取舍：
//   · **没有拆合**：一个 run 一个单元，阶段之间不并行（2026-12-04 用户定）。
//   · **阶段来自 spec**：六段只是范例，spec 写几段就跑几段（每段的 `executor.type` = bot / human / end）。
//   · **spec ≠ 模版**（2026-12-06 u153）：「模版」套出来就与模版无关了，而 spec 改了
//     可以**推送**回在跑的 run。名字必须区分，否则人会以为「改了就影响老 run」。
//   · **PR / merge 是动作阶段**：spec 里放了才走；本版先做成「人点确认即完成」，
//     真去开 PR / 合并留给后续接 gh（避免把网络与仓库状态塞进这一版）。

import type { Room, RoomActor, Store } from '@diy-agent/entity-runtime';
import {
    ACTIVITY_SOURCE_TEXT,
    activityOf,
    judgeStall,
    latestVersion,
    listSpecDirs,
    readSpecVersion,
    waitedText,
    type BotActivity,
    type StallVerdict,
} from '@diy-agent/entity-runtime';
import {
    backTargetsOf,
    flowRoomData,
    isBotStage,
    isEndStage,
    stageBotUse,
    stageIndex,
    stageInstruction,
    validateStages,
    type FlowAcceptanceItem,
    type FlowGear,
    type FlowRun,
    type FlowStage,
    type FlowStepRun,
} from '@diy-agent/entity-runtime';

export interface FlowHostDeps {
    readonly store: Store;
    /**
     * 数据根（`~/.diy2` 或 lab 的实例根）—— spec 定义的真源在它下面的 `flow/specs/`。
     *
     * 为 undefined 时退回「只用库 + 内置模版」：这保住测试与旧调用点不用改，
     * 代价是读不到用户改过的 yaml（真机上永远给，`app.ts` 的 `config.home`）。
     */
    readonly home?: string;
    readonly actorOf: (spec: Room) => RoomActor;
    readonly newEntityId: () => string;
    readonly sayAsBot: (
        roomId: string,
        botId: string,
        text: string,
        meta?: { runId: string; nodeId?: string; stepRunId?: string },
    ) => Promise<void>;
    readonly saySystem: (roomId: string, text: string) => Promise<void>;
    /**
     * 发一条**事件**消息（进上下文但不叫醒任何人）—— 与账本/journal 事件同一条通道。
     *
     * 与 `saySystem` 的区别：那个是「给人在界面看的通知」，这个是「环境变了」，
     * 要能被模型在下一轮读到。用户在 2026-12-06 为 spec 推送选了这条路
     * （「room 系统消息，和账本事件一致」）。
     *
     * 可选：没接时退回 `saySystem`（保住可见性，丢掉「进上下文」这一半）。
     */
    readonly saySystemEvent?: (roomId: string, text: string) => Promise<void>;
    readonly sayHuman: (roomId: string, text: string) => Promise<void>;
    readonly updateRoomData: (roomId: string, data: Record<string, unknown>) => void;
    readonly refreshRoom: (roomId: string) => void;
    /**
     * 房间现在有没有人在干活（任一 session 的 `busy()`）。
     *
     * 判死的第一道关（2026-12-05）：只要还有人忙，就**绝不**判失败。
     * 不靠「房间最后一条消息的时刻」—— 模型在思考时不出条，同样不发文消息（如实测那 34 分钟）。
     */
    readonly isRoomBusy: (roomId: string) => boolean;
    /**
     * 房间最后一次「出条目」的时刻（落库那一层）。
     *
     * **只是心跳的第三档**（进程重启后内存活动轨是空的，靠它兜底）。
     * 单靠它判死是错的 —— 只跑工具的 bot 中途不出条目（工具条目在 `trace` 作用域、
     * 完成才落库），于是「在干活」和「没动静」在磁盘上长得一模一样。
     * 完整判据见 `activity.ts` 的 `judgeStall`（三档：忙 / 内存轨 / 条目时刻）。
     */
    readonly lastActivityOf: (roomId: string) => number | undefined;
    /** 停掉房间里正在跑的那一轮（暂停 / 取消 / 打回都要真停，不能只改状态） */
    readonly cancelTurn: (roomId: string) => void;
    /**
     * 把房间成员整体设成这一批（新增的加、不在里面的退掉）。
     *
     * 为什么推送 spec 必须有它（2026-12-06 用户：「如果删了 node，但 bot 还留在 room，也不对。
     * bot 应该被软删除，即不再 room 里出现」）：
     *
     * 之前 workflow 层**根本改不了房间成员** —— 它只有发消息 / 改 room.data / 停轮次三件事。
     * 于是 pushSpec 只换阶段表、不碰成员，删掉的阶段 bot 仍然 @ 得到、仍会被叫醒作答。
     *
     * 用「整体设成」而不是 add / remove 两个动作：推送时新旧两套成员列表都要看，
     * 拆成两个动作就要调用方自己算差集，而算差集正是容易算错的地方。
     */
    readonly setRoomMembers: (roomId: string, botIds: readonly string[]) => void;
}

/**
 * 「多久没动静算卡住」的窗口。
 *
 * 只在**房间已经不忙**之后才用得上（有人还在干就永不判死）：它兜的是
 * 「launch 之后到 bot 真正开跑」那段缝，以及「这一轮结束了但没交结论」。
 * 5 分钟太短 —— 实测 bot 在 34 分钟里每分钟都在调工具，照样被 5 分钟判死。
 */
const STALL_MS = 10 * 60 * 1000;
/**
 * 同一步最多追问几次（u217）。
 *
 * 背景（`fl-01a25142` 真现场）：dev 阶段跑了 3 个 turn、183 次模型请求，**一次
 * `submit_step_result` 都没调**，然后 turn.end 之后没人再问它 —— 一直等到 `STALL_MS`
 * 判死（10 分钟）。这条补的就是那个空档：轮结束了却没交结论，就再去问一次。
 *
 * 为什么有上限：模型可能反复「跑一轮、不交结论」，无限追问就是无限烧钱；
 * 问过 `NUDGE_LIMIT` 次还不行，就交回看门狗按 `STALL_MS` 收口。
 */
const NUDGE_LIMIT = 2;
/**
 * 「这一轮真的结束了」到「该问它」之间的等待（u217）。
 *
 * 为什么不立刻问：`onTurnEnd` 与「给下一阶段发指令」是两条相邻的路径 —— 刚交完结论、
 * 下一阶段的指令刚发出去时房间可能还没置成 busy，立刻追问就是**对着一条刚起跑的步骤**
 * 问「你怎么不交结论」。用「这条 running 的 step 已经 90 秒没动过」当判据，
 * 既避开那个缝，又比 STALL_MS（10 分钟）早得多 —— 正好补上「没人问它」的空档。
 */
const NUDGE_AFTER_MS = 90 * 1000;

/** 内置 spec（库里改过的优先；查不到才回落到这里） */
export const BUILTIN_FLOWS: Record<string, { name: string; stages: FlowStage[] }> = {
    'dev-review': {
        name: '开发评审',
        stages: [
            {
                id: 'dev',
                name: '实现',
                executor: { type: 'bot', data: { instruction: '按需求文档与验收项实现；跑测试验证。' } },
            },
            {
                id: 'review',
                name: '评审',
                executor: {
                    type: 'bot',
                    data: { instruction: '对照验收项审这次改动（看 diff、跑测试）；不通过就 reject 并写清哪条没满足。' },
                },
            },
            { id: 'verify', name: '验证', executor: { type: 'human' } },
            { id: 'end', name: '结束', executor: { type: 'end' } },
        ],
    },
    'dev-review-pr': {
        name: '开发评审 + PR',
        stages: [
            {
                id: 'dev',
                name: '实现',
                executor: { type: 'bot', data: { instruction: '按需求文档与验收项实现；跑测试验证。' } },
            },
            {
                id: 'review',
                name: '评审',
                executor: { type: 'bot', data: { instruction: '对照验收项审这次改动；不通过就 reject。' } },
            },
            { id: 'verify', name: '验证', executor: { type: 'human' } },
            /*
             * 2026-12-06 用户：把 pr / merge 合成一段。
             *   「说明一次性用 gh pr 和 merge，省一步」
             * `gh pr merge <n> --merge` 本身就是一步（建 PR 用 `gh pr create`，合并用 merge），
             * 拆成两个「人阶段」的意义只是让人点两次确认 —— 而人点第二次时该看的
             * 早就在 review/verify 看过了。
             */
            /*
             * 旧写法是 `actor: action` —— 已并入 `human`（u211）：代码里两者走完全同一个分支，
             * 只差一句提示文案，而库里唯一那条 action 阶段（`pr-merge`）的执行记录是 failed
             * （「没有对应的 bot」），既没被执行过、也没带来任何额外能力。
             */
            { id: 'pr-merge', name: 'PR & merge', executor: { type: 'human' } },
            { id: 'end', name: '结束', executor: { type: 'end' } },
        ],
    },
};

/** spec id → 显示名（界面选择器用；阶段定义在内置表或 flow_specs 里） */
export const BUILTIN_SPEC_NAMES: Record<string, string> = {
    'dev-review': '开发评审',
    'dev-review-pr': '开发评审 + PR',
};

/** 界面快照（status RPC 的返回形状） */
/** 一个阶段在界面上的状态（由 core 算好，UI 只渲染） */
export interface FlowStageView extends FlowStage {
    readonly state: 'done' | 'current' | 'pending' | 'rejected';
    /** 这一阶段的最新执行（没有 = 还没跑过） */
    readonly latestStatus?: FlowStepRun['status'];
}

export interface FlowSnapshot {
    readonly runId: string;
    readonly title: string;
    /** 这条 run 用的 spec id（可编辑的定义；改了不影响它，靠推送生效） */
    readonly specId: string;
    /** 快照来自第几版；0 = 不知道（存量 run / 内置模版未落盘）。界面显示成 `—` */
    readonly specVersion: number;
    /**
     * 这份 spec 的**最新**版本（与 `pushSpec` 读书的那一条路一致：磁盘 → 库 → 内置）；
     * 0 = 读不到 / 没有版本概念。
     *
     * 给界面判「有没有新版可同步」用（u167 的同步按钮）。服务端算而不是界面算：
     * 界面拿不到磁盘，也不想让它为了一个数字再发一次请求。
     *
     * 为什么不直接 `latestVersion(home, specId)` 只读磁盘：那与 `pushSpec` 的读书路径
     * 不一致 —— 只在库里、还没落盘的 spec（如测试期手存的）磁盘版是 0，于是界面永远
     * 不提示「有新版」，而这个 spec 其实是可以推的。两处对「最新版」必须是同一个定义。
     */
    readonly latestSpecVersion: number;
    readonly stages: readonly FlowStageView[];
    readonly currentStage: string | null;
    readonly current: FlowStage | null;
    readonly status: FlowRun['status'];
    readonly reason: FlowRun['reason'];
    readonly gear: FlowRun['gear'];
    readonly doc: string;
    readonly acceptance: readonly FlowAcceptanceItem[];
    readonly history: FlowRun['history'];
    readonly roomId: string | null;
    readonly bots: Record<string, string>;
    readonly round: number;
    readonly stepRuns: readonly FlowStepRun[];
    /** 能回退到的阶段（之前的所有阶段） */
    readonly backTargets: readonly FlowStage[];
    /** 当前阶段还能做什么：advance / back / cancel */
    readonly actions: readonly ('advance' | 'back' | 'cancel' | 'cancel-step' | 'pause' | 'retry')[];
    /** 当前阶段最新一条执行（界面用它显示「为什么停 / 为什么失败」） */
    readonly latestStep: {
        readonly id: string;
        readonly stage: string;
        readonly status: string;
        readonly createdAt: number;
        readonly updatedAt: number;
        readonly finishedAt: number | null;
        /** bot 交的结论或判死原因（`{ value: { verdict, reason } }`） */
        readonly output?: unknown;
    } | null;
    /** 正在跑的阶段（bot 在干活） */
    readonly running: boolean;
    /** 当前阶段为什么停着（给人看的；没停 = undefined） */
    readonly stuck?: { kind: 'running' | 'no-report' | 'failed' | 'waiting-human'; since: number; text: string };
    /**
     * 当前这一步的**心跳**：最后一次活动是什么时候、来自什么（##46 a3）。
     *
     * 为什么单开一个字段而不把时间塞进 `stuck.since`：`stuck.since` 是「这一步开跑 / 停下的
     * 时刻」，而这里要回答的是「它在动吗」。两者在有活动时**不相等**（开跑 40 分钟、
     * 最后一次工具调用 20 秒前）—— 挤进一个字段，界面上就只能二选一地说。
     *
     * 不在跑 / 没任何活动 = undefined（界面就不说「上次活动」）。
     */
    readonly activity?: {
        /** 最后一次活动的时刻（毫秒） */
        readonly at: number;
        /** 人话来源：模型请求 / 工具调用 / 条目 / 轮次 */
        readonly sourceText: string;
        /** 补充（工具名 / 条目类型）；没有就不带 */
        readonly detail?: string;
        /** 离现在多久（毫秒）—— 服务端算，免得前后端两个时钟 */
        readonly idleMs: number;
        /** 有没有超过卡住窗口（界面据这个把词变成橙色） */
        readonly stale: boolean;
    };
    readonly updatedAt: number;
}

export interface FlowHost {
    start(input: {
        /**
         * 归属容器的 id（任务或项目）。
         *
         * 2026-12-06 改名（u149）：原来叫 `taskId`，但它实际装的是「归属容器」，
         * 项目发起的 run 也塞在这里 —— `.data.taskId` 这个名字一直在骗人。
         * 现在归属只有一个说法：`owner`（或由本字段推导出类型）。
         */
        ownerId: string;
        /**
         * 工作目录（可选）。给了就直接落到 `room.data.dir`，`cwdOf` 第一优先级读它。
         *
         * 为什么要有它：`task_id` 删除后，工作流房间定目录不能再依赖「归属容器 id」
         * 去反查任务 workspace（项目发起的 run 没有任务可查）。显式传入最干净。
         * 不给时 `cwdOf` 仍按原顺序兜底（config.workDir → 项目 dir → 任务 workspace）。
         */
        dir?: string;
        /** 归属（不给 = 按 `ownerId` 对应的实体类型推导） */
        owner?: { type: 'task' | 'project'; id: string };
        title: string;
        /** 用户发出去的原始文本：先落任务对话，再处理 */
        speech?: string;
        /** 用哪份 spec 起步（缺省 dev-review）；未知 id 会抛，不静默回落 */
        specId?: string;
        doc?: string;
        acceptance?: string[];
        /** 直接给阶段序列（跳过 spec；调试 / 一次性自定义流程用） */
        stages?: FlowStage[];
    }): Promise<{ runId: string; roomId: string }>;
    /**
     * 某个容器的 run 列表。参数传容器 id（task 或 project 都行，按归属查）。
     *
     * 为什么按**归属**而不只按 `task_id`：项目页也要能看到自己发起的 run，
     * 而 `task_id` 那个字段是历史遗留（2026-12-05 前项目 run 把它填成了项目 id）。
     */
    list(ownerId: string): FlowSnapshot[];

    /**
     * 收口卡住的执行（见实现里的判据）。**由 actor 调，不由读接口调。**
     *
     * 为什么不放在 `status()` 里：那等于把状态机的推进挂在「有人来看一眼」上 ——
     * 实测三条 run 因为没人打开页面，停在 running 十小时没人管。
     */
    reapStalled(runId: string): FlowSnapshot | null;

    /**
     * 一轮结束了（bot 的 turn.end 事实广播）。
     *
     * 这是「bot 干完了 → 工作流往前走」那条链的**唯一接入口**。
     * 它不猜「下一步该谁」：只把这一轮的事实交给引擎，由引擎按 run 的状态决定。
     */
    onTurnEnd(input: { roomId: string; botId: string; reason: string }): Promise<void>;

    /** 重启后把活跃的 run 重新挂上（常驻 actor 的加载入口） */
    recoverActive(): void;
    /**
     * 起一条**独立定时回路**收口卡住的执行，返回停止函数。
     *
     * 为什么必须有它（2026-12-06 实测）：`reapStalled` 原先只在两处被调 ——
     * `recoverActive`（启动时一次，那时 step 还没到窗口）与 `onTurnEnd`（要等 turn.end）。
     * 而真正卡死的形态恰恰是「轮开出来了、却没跑起来」：投递停在 `working`，
     * 永远等不到 turn.end。于是 run fl-01a246dc 的 review step 从 07:57:47 卡到 09:50，
     * 两小时没有任何人收口它。
     *
     * 判据不变（房间忙就绝不判死），只是把「谁来触发」从事件改成时钟。
     */
    startWatchdog(options?: { tickMs?: number }): () => void;
    status(runId: string): FlowSnapshot | null;
    /** 自动挡 / 手动挡：不是状态，是「bot 干完能不能把工作推向下一节点」 */
    setGear(runId: string, gear: FlowGear): Promise<void>;
    /** bot 交结构化结论（submit_step_result 的接线点） */
    report(input: {
        roomId: string;
        botId: string;
        verdict: 'pass' | 'reject';
        reason: string;
        acceptance?: readonly { id: string; done: boolean; note?: string }[];
    }): Promise<void>;
    advance(runId: string): Promise<void>;
    /** 暂停：不再自动推进；已在跑的那一轮让它跑完（不硬打断） */
    pause(runId: string): Promise<void>;
    /** 继续：从暂停恢复，按当前阶段重新 tick */

    /** 重试当前阶段：把失败的执行记录标掉，重新启动一次 */
    retry(runId: string): Promise<void>;
    back(runId: string, stageId: string, reason?: string): Promise<void>;
    cancel(runId: string): Promise<void>;
    /**
     * 改这次运行的短标题（带路那一行显示的就是它）。
     *
     * 为什么要有（2026-12-06 用户：「应该有剪短标题显示内容，且可以像任务标题一样双击修改」）：
     * run 的标题一直是起跑时那句需求原话的前缀，人改不了。而导航上区分两条 run 只能靠标题，
     * 改不了就只能认 id。真源是 `flow_runs.title`（room.data 只是投影）。
     */
    rename(runId: string, title: string): Promise<void>;
    setDoc(runId: string, doc: string): void;
    toggleAcceptance(runId: string, itemId: string, field: 'botDone' | 'humanDone'): void;
    addAcceptance(runId: string, text: string): void;
    removeAcceptance(runId: string, itemId: string): void;
    /** 导出 markdown（需求文档 + 验收清单） */
    exportDoc(runId: string): string;
    /**
     * 把一份 spec 推给仍在跑的 run：替换它的 `stages` 快照，并按新定义重新定位当前阶段。
     *
     * 为什么是显式动作而不是自动跟随（用户 2026-12-06）：
     *   「快照的目的是给调测 flow 留出空间，不要改一下、改错了，影响现有流程。」
     * 所以改 spec 只改库；**推**才影到这条 run。
     *
     * 定位规则（用户 2026-12-06 裁「无条件重跑上一个」）：
     *   · 当前阶段在新 spec 里还在 → 只换快照，阶段不动；
     *   · 当前阶段被删 → 退到新 spec 里**它原来位置的前一个阶段**，并把它标成未通过
     *     （= 重跑）。无条件重跑，不看它之前是否 passed —— 理由是改了定义就说明
     *     那一步的产出要按新规则重做；
     *   · 前面没有阶段 → 进新序列的第一个；空 spec 不可能（validateStages 拦了）。
     *
     * 只在阶段边界生效：正在跑的那一轮**不打断**（`launch` 会在轮末照常收尾），
     * 推送本身只改快照 + 定位，重跑由随后的 `tick` 发起。
     */
    pushSpec(runId: string, specId: string): Promise<{ ok: boolean; reason?: string; movedTo?: string }>;
    /**
     * 读一份定义（磁盘最新版 → 库 → 内置模版），**与起 run 用的是同一条路**。
     *
     * 为什么必须共用：`app.ts` 的 `specGet` / `specList` 原先各写了一份「先查库、
     * 查不到回落内置」，于是磁盘落了版本之后，界面看到的仍是库里那份旧定义
     * （真机实测：手写 v2 后 `specGet` 照样返回 v0 的 4 段）。三处各写一遍 =
     * 迟早有一处忘记跟着改 —— 这次就是。
     */
    specOf(specId: string): { name: string; stages: FlowStage[]; version: number; builtin: boolean };
    /** 所有可用 spec 的 id（磁盘目录 + 库 + 内置模版），已排序 */
    listSpecIds(): string[];
}

export function createFlowHost(deps: FlowHostDeps): FlowHost {
    const { store } = deps;

    const now = (): number => Date.now();

    /**
     * 一个容器 id 到底是 task 还是 project（`flow.start` 不传 owner 时靠它推导）。
     *
     * 为什么不能默认成 `'task'`（2026-12-05 实测）：项目页发起工作流时，调用方只把
     * 项目 id 塞进 `taskId`、没传 `owner`，于是存成「owner_type='task' +
     * owner_id=项目 id」——task 表里没这个 id、项目页又只按 owner_type='project' 查，
     * 两边都不认，这条 run 从此在界面上没有任何入口（用户原话：「没有落点」）。
     *
     * 顺序：先问 tasks、再问 projects，都不是就维持旧行为（当作 task）：`ensureBot` /
     * `cwdOf` 那几处对未知 id 本来就是「退化成默认」，不要在这里改成抛错。
     */
    function ownerTypeOf(id: string): 'task' | 'project' {
        if (store.taskOf(id) !== undefined) return 'task';
        if (store.projectOf(id) !== undefined) return 'project';
        return 'task';
    }

    /**
     * 取一份 spec 的阶段序列：**先查库、查不到回落内置常量**（2026-12-06 u151）。
     *
     * 为什么是这个顺序：出厂要能直接用（dev-review / dev-review-pr 来自代码常量），
     * 但一旦有人在库里改过，就得以库里的为准 —— 否则「改 spec」这件事永远不生效。
     *
     * 查不到时**不再静默回落成 dev-review**：早先 `app.ts` 的做法是
     * `input.templateId in FLOW_TEMPLATE_NAMES ? input.templateId : 'dev-review'`，
     * 未知 id 会悄悄跑成 dev-review、不报错 —— 有了可编辑 spec 之后这就是灾难
     * （用户改了自己的 spec，起跑时用的是别人的）。未知 id 直接抛。
     */
    /**
     * 这份 spec 的**最新版号**，走 `specOf` 那同一条读书路（磁盘 → 库 → 内置）。
     *
     * 为什么不用 `latestVersion(home, specId)` 只读磁盘（补完时的说明，2026-12-06）：
     * 只在库里、还没落盘的 spec（测试期手存的、或从旧版本升上来的）磁盘版是 0 ——
     * 界面就永远不提示「有新版」，而这个 spec 其实推得动。两处对「最新版」必须同一个定义，
     * 否则会出现「按钮不出、但推送能成」这种自相矛盾。
     */
    function latestSpecVersionOf(specId: string): number {
        try {
            return specOf(specId).version;
        } catch {
            // spec 已不存在（目录被删、库里也没了）：没有「最新版」可言，给 0
            return 0;
        }
    }

    function specOf(specId: string): { name: string; stages: FlowStage[]; version: number; builtin: boolean } {
        /*
         * 查找顺序（2026-12-06 u166 起）：
         *   ① **磁盘最新版** —— 真源。用户 / bot 改了 yaml 就该生效，不用重构建、不用重启。
         *   ② 库表 —— 过渡期兜底（磁盘还没种过、或只经 RPC 存过库的旧数据）。
         *   ③ 内置模版 —— 出厂可用。
         *
         * 为什么磁盘排第一：用户定的模型里目录是**定义的真源**（「导入后就可以编辑了」），
         * 库只是索引/缓存。顺序反过来的话，改了 yaml 不生效 —— 那正是用户要避免的
         * 「改了还要重构建」。
         */
        if (deps.home !== undefined) {
            const latest = latestVersion(deps.home, specId);
            if (latest > 0) {
                const fromDisk = readSpecVersion(deps.home, specId, latest);
                if (fromDisk !== undefined && fromDisk.stages.length > 0) {
                    // builtin 看目录：种子版本（1）来自模版，但用户改过就不是「原样内置」了
                    return { name: fromDisk.name, stages: [...fromDisk.stages], version: latest, builtin: false };
                }
            }
        }
        const stored = store.flowSpecOf(specId);
        if (stored !== undefined) {
            return { name: stored.name, stages: [...stored.stages], version: stored.version, builtin: stored.builtin };
        }
        const builtin = BUILTIN_FLOWS[specId];
        if (builtin === undefined) {
            throw new Error(`没有这个 spec：${specId}（可选：${listSpecIds().join(' / ')}）`);
        }
        return { name: builtin.name, stages: builtin.stages.map((stage) => ({ ...stage })), version: 0, builtin: true };
    }

    /** 所有可用 spec 的 id（内置 + 库里） */
    function listSpecIds(): string[] {
        const ids = new Set(Object.keys(BUILTIN_FLOWS));
        for (const spec of store.listFlowSpecs()) ids.add(spec.id);
        // 磁盘上的目录也算（用户可能直接建了一个，还没经 RPC 落库）
        if (deps.home !== undefined) {
            for (const specId of listSpecDirs(deps.home)) ids.add(specId);
        }
        return [...ids].sort();
    }

    /**
     * 阶段 bot：一个**专建**的阶段 bot（`flow-stage` 领域，名字取阶段名）。
     *
     * 只给 `executor: { type: bot, data: { use: new } }` 的阶段调 —— `use: owner` 的阶段
     * 直接用 room 的 owner bot（工作流助手），不建 profile 也不建实例。
     *
     * `ensureBot` 要求该领域有一个 profile 当出生模板 —— 第一次用时从任务 bot 的 profile 复制一份，
     * 这样模型 / 颜色跟着任务助手走，又不会每次启动都建新 profile。
     */
    function ensureStageBot(runId: string, stage: FlowStage): string {
        /*
         * 2026-12-09：出生模板没了，阶段 bot 就是一个普通 bot 行。
         *
         * 名字不用在这里定 —— 用户 2026-12-09 裁：「名字在本 room 统一为 bot，相对其他 room
         * 就是实体名」；阶段职责本来就已经由 `本阶段职责：…` 那行进 prompt（见 `promptOf`），
         * 不再靠 profile.instructions 带一份。
         */
        return store.ensureBot('flow-stage', `${runId}:${stage.id}`);
    }

    /**
     * 按新的阶段序列把 bot 与房间成员对齐（2026-12-06，u184）。
     *
     * ## 为什么需要这个函数
     *
     * 用户报的故障（`fl-01a24a6c`）：spec 把 `pr` + `merge` 合成 `pr-merge` 并推送后，
     * `run.stages` 换了、`run.bots` 没换 —— 当前阶段在 bots 里找不到，`launch()` 静默返回，
     * run 永远 `running` 而没人干活。用户的原话：「spec 的更新，确实应该是各方面都更新掉，
     * 比如加了 node，那就要加 bot」「如果删了 node，但 bot 还留在 room，也不对」。
     *
     * ## 为什么不能用「名字对」
     *
     * bot 的 `domain_id` 是 `${runId}:${stage.id}` —— 身份**是从阶段 id 拼出来的**。
     * 推新 spec 后阶段 id 变了（`pr` → `pr-merge`），拼出来的 domain 也就变了，
     * 于是必须真的建一个新的 bot，而不是「找一个名字像的」。
     *
     * ## 三个动作
     *
     * · 新阶段 → `ensureStageBot` 建 bot（顺便建 / 更新它的 profile，名字 = 阶段名）；
     * · 老阶段不在了 → **软删** bot（用户明确要求：「bot 应该被软删除，即不再 room 里出现，
     *   也许恢复的时候还能用得上」）；
     * · 阶段还在但改了名 / 改了 instruction → 同步 profile（**不用重建 bot**，它的 session 接着用）。
     *
     * 最后把房间成员**整体设成**「任务 bot + 当前存活阶段 bot」，一次到位 —— 分成 add / remove
     * 两个动作就要调用方自己算差集，而算差集正是容易算错的地方。
     *
     * ## 幂等
     *
     * 反复调同一份 stages 不产生任何副作用（`ensureBot` 有就返回、`softDeleteBot` 幂等、
     * `setRoomMembers` 是整体设）。所以 start 与 pushSpec 都可以无脑调它。
     *
     * ## `syncMembers` 为什么可关
     *
     * `start()` 里房间还没存进库（要先有 bots 才能拼出 members 一起 saveRoom），
     * 那时调 `setRoomMembers` 是往一个不存在的房间写 —— 所以起跑路径传 `false`（成员由它自己算完保存），
     * 推送路径传 `true`（房间已经在，必须把成员改掉）。
     */
    function reconcileStageBots(
        run: FlowRun,
        stages: readonly FlowStage[],
        ownerId: string,
        opts?: { syncMembers?: boolean },
    ): Record<string, string> {
        const ownerBot = store.ensureBot(run.ownerType, ownerId);
        const bots: Record<string, string> = {};
        const alive = new Set<string>();
        for (const stage of stages) {
            /*
             * **只有「会执行」的阶段才有 bot**（2026-12-08，u211/u212）：
             *   · `type: human` —— 人审批，没有可指令的东西，@ 列表里也不需要多一个人；
             *   · `type: end`   —— 终态是**虚拟节点**：没有 bot，不执行，只是「走完了」的落点。
             * 旧口径是「有几个节点就有几个 bot」，那让 end 也占一个席位、还让 `pr-merge`
             * 这种动作阶段留下一条 failed 记录（「没有对应的 bot」）。
             */
            if (!isBotStage(stage)) continue;
            /*
             * `use: owner` —— 复用 room 的 owner bot（工作流助手），它记得整个 run。
             * 这一段不建 profile、不建实例，`run.bots` 里只是**指过去**。
             */
            if (stageBotUse(stage) === 'owner') {
                if (ownerBot === undefined) continue;
                bots[stage.id] = ownerBot;
                alive.add(ownerBot);
                continue;
            }
            const existing = run.bots[stage.id];
            /*
             * 阶段还在且已经有 bot → 复用，**不再拼 domain 去建新的**。
             * 为什么这一步不能省：`ensureStageBot` 按 `${runId}:${stage.id}` 算 domain，
             * 对同一份 stages 会返回同一个 bot，但推送时 `run.stages` 换的是「新序列」，
             * 而 `run.bots` 里存的是「启动时那批」—— 直接全部重建会让所有阶段 bot 都变成新的，
             * 正在跑的那一轮持有的 session 就整个丢了。
             */
            if (existing !== undefined && !alive.has(existing)) {
                /*
                 * 可能是一条**被软删过的**记录（阶段删了又加回来，`run.bots` 还存着旧 id）。
                 * 不复活就会得到一个 deleted_at 非空的 bot —— 它在 listBots 里看不见，
                 * 发起任务也找不到它，等于静默失败（正是本次要修的那类 bug）。
                 *
                 * 复活后还要确认行真的在：老库 / 手工清理可能把 bot 行硬删了，
                 * 只恢复一个 id 会得到「run.bots 有、bots 表没有」的幽灵。
                 */
                store.restoreBot(existing);
                if (store.listBots().some((row) => row.id === existing)) {
                    bots[stage.id] = existing;
                    alive.add(existing);
                    continue;
                }
            }
            const botId = ensureStageBot(run.id, stage);
            bots[stage.id] = botId;
            alive.add(botId);
        }
        /*
         * 退掉「已经不属于任何阶段」的 bot。
         *
         * 判断依据是「被重建后的 bots 用过没有」而不是「在不在新 stages 里」：
         * 后者会误删「两个阶段指向同一个 bot」这种（虽然现在不会发生，
         * 但判据写在「用没用过」上更稳）。
         */
        // 用 Set 去重：两个阶段理论上可能指向同一个 bot，重复 softDelete 虽幂等但没必要
        for (const botId of new Set(Object.values(run.bots))) {
            if (alive.has(botId)) continue;
            /*
             * **owner bot 不在阶段建的**：它是 `store.ensureBot(ownerType, ownerId)` 给任务 / 项目建的那个
             * （工作流助手）。旧快照里某个阶段用过 owner、新定义里不用了，这里就会把它列进「没人用了」
             * —— 软删它等于把任务助手删掉。
             */
            if (botId === ownerBot) continue;
            store.softDeleteBot(botId);
        }
        /*
         * 房间成员 = **单 bot**（2026-12-08 用户裁：「保持默认为单一 bot 形式」）。
         *
         * 旧口径是「任务 bot + 每个存活阶段 bot」，来自「一个节点一个 bot」。u198 之后阶段
         * 默认 `use: owner`，本质上就是同一个 bot，摊开只会把同一个 id 写多行；而默认
         * `use: new` 的旧 spec 推送一次就会把一堆阶段 bot 又塞回成员表 —— 那正好是用户
         * 这次要求改掉的行为。所以这里只写 owner 那一个。
         *
         * 旧 spec（`use: new`）仍会建专建 bot、仍会记在 `run.bots` 里 —— 只是**不给席位**；
         * 执行时直接用它，不需要它是房间成员（成员表决定的是「@ 列表与投递对象」）。
         */
        if (opts?.syncMembers === true && run.roomId !== null && ownerBot !== undefined) {
            deps.setRoomMembers(run.roomId, [ownerBot]);
        }
        return bots;
    }


    function save(run: FlowRun, patch: Partial<FlowRun> & Pick<FlowRun, 'updatedAt'>): FlowRun {
        const next: FlowRun = { ...run, ...patch };
        store.saveFlowRun(next);
        return next;
    }

    function pushHistory(run: FlowRun, entry: Omit<FlowRun['history'][number], 'at'>): FlowRun['history'] {
        return [...run.history, { ...entry, at: now() }];
    }

    /**
     * 把 run 的最新状态推到它那间房的 `data`（侧栏 / 面包屑 / 房间列表读的就是这份）。
     *
     * 写的是**完整投影** `flowRoomData(run)`，不是零星几个字段 —— 原先这里只写
     * `flowRunId / title`，于是侧栏上那条工作流行永远是个没有状态、也挂不回父任务的灰条：
     *   · 归属（`ownerType/ownerId`）没推过 → 侧栏找子行落空；
     *   · 状态 / 阶段 / 进度没推过 → 那一行说不清「跑到哪了」。
     *
     * 真源仍是 `flow_runs`（`room.data` 只是淡投影），所以这里不写 `doc / acceptance` 正文。
     */
    function syncRoom(run: FlowRun): void {
        if (run.roomId === null) return;
        deps.updateRoomData(run.roomId, flowRoomData(run));
    }

    /**
     * 当前阶段这一步的「还活着吗」——**判据只此一份**（`activity.ts` 的 `judgeStall`）。
     *
     * 三档输入全交给它算，这里只负责把快照里那几样东西拼好：
     *   · 房间忙不忙（`isRoomBusy`）；
     *   · bot 的真实活动（`activityOf`，内存轨：轮次 / 模型请求 / 工具调用 / 条目）；
     *   · 房间最后一条落库条目的时刻（重启后内存轨为空，靠它兜底）。
     *
     * 为什么不再直接看「房间最后一条消息」：**只跑工具的 bot 不出条目** ——
     * 工具条目落在 `trace` 作用域、完成才落库，于是「在调工具」和「死掉了」在磁盘上
     * 长得一模一样。实测 fl-01a25142 就是这么被判死的（那一步跑了 1.4 小时、调了
     * 几十次工具，窗口一过就被标成「没有执行主体」）。
     */
    function stallOfStep(run: FlowRun, step: FlowStepRun): StallVerdict {
        const roomId = run.roomId;
        const botId = run.bots[step.stage];
        const activity: BotActivity | undefined =
            roomId === null || botId === undefined ? undefined : activityOf(roomId, botId);
        return judgeStall({
            now: now(),
            busy: roomId !== null && deps.isRoomBusy(roomId),
            startedAt: step.updatedAt,
            ...(activity === undefined ? {} : { activity }),
            ...(roomId === null ? {} : { lastItemAt: deps.lastActivityOf(roomId) }),
            stallMs: STALL_MS,
        });
    }

    /**
     * 收口「卡住的执行」：**只在不该再有人干活时**才判失败。
     *
     * 判据全在 `judgeStall`（依一一份，看门狗 / 快照 / 单测共用）：
     *   · 房间还在忙（有 session 在跑）→ 它在干活，**绝不判死**；
     *   · 不忙 → 计时起点 = max(开跑时刻, bot 真实活动, 房间最后一条条目)，
     *     超过 `STALL_MS` 才收口成 failed。
     *
     * 两个历史坑（改之前先看）：
     *   · `step.updated_at` 只在 `launch()` 写一次，bot 干多久都不动 —— 单看它等于
     *     「开跑 10 分钟就判死」（实测 fl-01a2457a：干了 5 小时，第 6 分钟就被杀）；
     *   · 只看「房间最后一条消息」会错杀**只跑工具的 bot**（工具中途不出条目）。
     *
     * 为什么还要看时长：房间不忙 ≠ 刚开跑。`launch()` 之后到 bot 真正开跑有个缝，
     * 没有时长兜底会在那个缝里误判。
     */
    /**
     * 这一轮结束了却没交结论？去问它一次（u217）。
     *
     * 判据（只在**这一个空档**里动手）：
     *   · 当前阶段还有一条 `running` 的 step（交了结论的话它早就 passed / rejected 了）；
     *   · 房间**不忙** —— 忙说明还有一轮在跑，那不是「没人管」，别去插话；
     *   · 这一步还没被问够 `NUDGE_LIMIT` 次。
     *
     * 为什么必需（`fl-01a25142` 真现场）：dev 阶段 3 个 turn、183 次模型请求，
     * 一次 `submit_step_result` 都没调，`onTurnEnd` 里只有 `reapStalled` —— 而刚 turn.end
     * 时 `waitedMs ≈ 0` 必然不 stale，于是**没有任何人去问它**，run 停在 running 直到
     * 10 分钟后被看门狗判死。用户看到的就是「它明明还在，就是不往下走」。
     *
     * 为什么带计数：`history` 里记 `action: 'nudge'`，事后能回答「这一步被追问过几次」；
     * 到上限就停手，把收口交回看门狗（无限追问 = 无限烧钱）。
     */
    async function nudgeIfSilent(runId: string): Promise<void> {
        const run = store.flowRunOf(runId);
        if (run === undefined || run.status !== 'running' || run.roomId === null) return;
        const stageId = run.currentStage;
        if (stageId === null) return;
        const stage = run.stages.find((item) => item.id === stageId);
        if (stage === undefined) return;
        const step = store
            .listFlowStepRuns(run.id)
            .filter((item) => item.stage === stageId)
            .at(-1);
        if (step === undefined || step.status !== 'running') return;
        // 刚起跑的步骤不追问（见 `NUDGE_AFTER_MS`：避开「下一阶段指令刚发出」那个缝）
        if (now() - step.updatedAt < NUDGE_AFTER_MS) return;
        // 房间忙 = 还有一轮在跑，这不是「没人管」
        if (deps.isRoomBusy(run.roomId)) return;
        const botId = run.bots[stageId];
        if (botId === undefined) return;
        /*
         * 「这一步被问过几次」的窗口 = 进入当前阶段的时刻之后。
         * 用 step.createdAt 当起点：retry 会复用那条记录（updatedAt 变、createdAt 不变），
         * 但打回 / 重跑会新建一条 —— 换了一条新记录就该重新给满追问额度。
         */
        const asked = run.history.filter(
            (entry) => entry.action === 'nudge' && entry.from === stageId && entry.at >= step.createdAt,
        ).length;
        if (asked >= NUDGE_LIMIT) return;
        const next = save(run, {
            history: pushHistory(run, {
                action: 'nudge',
                from: stageId,
                to: stageId,
                by: 'bot',
                reason: `第 ${String(asked + 1)} 次追问：这一轮结束了但没交结论`,
            }),
            updatedAt: now(),
        });
        syncRoom(next);
        await deps.saySystem(
            run.roomId,
            `「${stage.name}」这一轮结束了，但没交结论 —— 追问第 ${String(asked + 1)} 次（上限 ${String(NUDGE_LIMIT)}）。`,
        );
        await deps.sayAsBot(
            run.roomId,
            botId,
            [
                '上一轮结束了，但你没有调用 submit_step_result —— 引擎不知道这一步算不算做完。',
                '如果做完了：调用 submit_step_result（verdict=pass，并把已满足的验收项按 id 标上）。',
                '如果做不完：交 verdict=reject，reason 写清卡在哪 / 哪条验收项没满足。',
            ].join('\n'),
            { runId: run.id, nodeId: stageId, stepRunId: step.id },
        );
    }

    function reapStalled(runId: string): FlowSnapshot | null {
        const found = store.flowRunOf(runId);
        if (found === undefined) return null;
        if (found.status !== 'running') return snapshotOf(found);
        const running = store.listFlowStepRuns(found.id).filter((step) => step.status === 'running');
        if (running.length === 0) return snapshotOf(found);
        const stale = running
            .map((step) => ({ step, verdict: stallOfStep(found, step) }))
            .find((item) => item.verdict.stale);
        if (stale === undefined) return snapshotOf(found);
        store.saveFlowStepRun({
            ...stale.step,
            status: 'failed',
            // 原因写清楚「最后一次活动是什么 / 多久前」（`stallReasonText`）—— 只写「没人了」
            // 等于让人回去猜是“没开始”还是“跑着跑着没了”（2026-12-07 用户报的原话）。
            output: { value: { verdict: 'fail', reason: stale.verdict.reason ?? '没有执行主体了' } },
            updatedAt: now(),
            finishedAt: now(),
        });
        // u34（2026-12-06）：失败是**独立状态**，不再是 pending 的一个原因。
        // 原先调用方得写 `status === 'pending' && reason === 'failed'` 才判得出失败，
        // 库里 4 处读取点各写一遍；业界（Actions / Argo / Temporal）都是独立一档。
        const run = save(found, { status: 'failed', reason: 'failed', updatedAt: now() });
        syncRoom(run);
        return snapshotOf(run);
    }

    /**
     * 心跳投影给界面用的那一份（a3）。与判死**同源**（都走 `stallOfStep`）——
     * 界面说「上次活动 12 分钟前」而看门狗说「没事」，那一定是两边各算了一份。
     */
    function activityOfStep(run: FlowRun, step: FlowStepRun): FlowSnapshot['activity'] {
        const verdict = stallOfStep(run, step);
        /*
         * 「上次活动」= **最新的那个活动证据**，三档里谁新用谁：
         *   · 内存轨（轮次 / 请求 / 工具 / 条目）—— 只跑工具的 bot 只有这个；
         *   · 落库条目时刻 —— 进程重启后内存轨是空的，靠它兜底。
         *
         * 两个时刻不同源，**不能共用同一个数**：
         *   · `at`     = **那个证据自己**的时刻（界面说「上次活动 4 分钟前」）；
         *   · `idleMs` = `now - at`，也就是“多久没进展”。
         *
         * 为什么不用判死用的 `verdict.waitedMs`（它取的是三者 max）：刚 launch 时
         * `step.updatedAt` 是“现在”，于是 waitedMs = 0 —— 界面会说「上次活动 0 秒前」，
         * 而最后一次工具调用其实在 4 分钟前。那正是本需求要治的「看不出多久没动」。
         * 判死仍用 max（“开跑多久 + 之后有没有动静”），两件事各取所需。
         */
        const fromMemory = verdict.last;
        const fromItems = run.roomId === null ? undefined : deps.lastActivityOf(run.roomId);
        const memoryAt = fromMemory?.at ?? 0;
        const itemsAt = fromItems ?? 0;
        const idleSince = (at: number): number => Math.max(0, now() - at);
        if (memoryAt <= 0 && itemsAt <= step.updatedAt) {
            // 内存轨为空、条目也不新：只能退回「这一步开跑时刻」
            return {
                at: step.updatedAt,
                sourceText: '开始执行',
                idleMs: idleSince(step.updatedAt),
                stale: verdict.stale,
            };
        }
        /*
         * 条目比内存轨新时先报条目（典型：人刚在房里说了句话，而 bot 还没开始动 ——
         * 那是“等它接话”，不是“在干”）。两个时刻相等时优先报内存轨（更具体）。
         */
        if (fromMemory === undefined || itemsAt > memoryAt) {
            return { at: itemsAt, sourceText: ACTIVITY_SOURCE_TEXT.item, idleMs: idleSince(itemsAt), stale: verdict.stale };
        }
        return {
            at: memoryAt,
            sourceText: ACTIVITY_SOURCE_TEXT[fromMemory.source],
            ...(fromMemory.detail === undefined ? {} : { detail: fromMemory.detail }),
            idleMs: idleSince(memoryAt),
            stale: verdict.stale,
        };
    }

    function snapshotOf(run: FlowRun): FlowSnapshot {
        const steps = store.listFlowStepRuns(run.id);
        const rawStages = run.stages;
        const currentIndex = stageIndex(rawStages, run.currentStage);
        // 阶段状态只在这里算一次：走过的 = 下标在 current 之前，或被标过 passed
        const passedStages = new Set(steps.filter((step) => step.status === 'passed').map((step) => step.stage));
        const stages: FlowStageView[] = rawStages.map((stage, index) => {
            const latest = [...steps].reverse().find((step) => step.stage === stage.id);
            const done = run.status === 'completed' || index < currentIndex || (passedStages.has(stage.id) && stage.id !== run.currentStage);
            const rejected = latest?.status === 'rejected';
            const state: FlowStageView['state'] =
                stage.id === run.currentStage ? (rejected ? 'rejected' : 'current') : done ? 'done' : 'pending';
            return { ...stage, state, ...(latest === undefined ? {} : { latestStatus: latest.status }) };
        });
        const current = stages.find((stage) => stage.id === run.currentStage) ?? null;
        const running = steps.some((step) => step.status === 'running');
        // 当前阶段的那条执行（最新一条）：界面靠它说「在跑多久 / 为什么停了」
        const stageSteps = current === null ? [] : steps.filter((step) => step.stage === current.id);
        const latest = stageSteps[stageSteps.length - 1];
        let stuck: FlowSnapshot['stuck'];
        if (current !== null && run.status !== 'completed' && run.status !== 'cancelled') {
            if (!isBotStage(current)) {
                stuck = {
                    kind: 'waiting-human',
                    since: latest?.createdAt ?? run.updatedAt,
                    text: isEndStage(current) ? '终态（等这条序列收尾）' : '等你确认',
                };
            } else if (latest !== undefined && latest.status === 'running') {
                stuck = {
                    kind: 'running',
                    since: latest.createdAt,
                    text: 'bot 在跑这一步',
                };
            } else if (latest !== undefined && (latest.status === 'failed' || latest.status === 'rejected')) {
                stuck = {
                    kind: 'failed',
                    since: latest.updatedAt,
                    text: latest.status === 'failed' ? '这一步失败了（超时 / 中断）' : '这一步被打回',
                };
            } else if (latest !== undefined && latest.status === 'passed') {
                stuck = { kind: 'waiting-human', since: latest.updatedAt, text: '这一步已通过，等你点下一步' };
            } else if (latest === undefined) {
                stuck = { kind: 'no-report', since: run.updatedAt, text: '这一步还没启动' };
            } else {
                /*
                 * 剩下两种：`cancelled`（被作废、等人重试）与 `queued`（建了记录还没发指令）。
                 *
                 * 2026-12-07 补：以前这两种没有任何分支 —— `stuck` 就停在 `undefined`，
                 * 界面上「卡在哪、为什么」整块是空的，而这恰好是 u186 要治的「说不清状态」。
                 * 它们的语义也不一样：cancelled 是「被人/推送作废了，要人决定重不重跑」，
                 * queued 是「已排队、马上就会发指令」，不该混成一句话。
                 */
                stuck =
                    latest.status === 'queued'
                        ? { kind: 'no-report', since: latest.updatedAt, text: '这一步已排队，马上会启动' }
                        : { kind: 'no-report', since: latest.updatedAt, text: '这一步还没跑（记录已作废，等重试）' };
            }
        }
        /*
         * 心跳投影（a3）：「最后一次活动是什么、多久前」。
         *
         * 只在这一步真的在跑时给 —— 已通过 / 失败 / 人阶段都没在动，
         * 给一个「上次活动 3 小时前」只会让人以为它还活着。
         */
        const activityView =
            latest === undefined || latest.status !== 'running' ? undefined : activityOfStep(run, latest);
        const actions: ('advance' | 'back' | 'cancel' | 'cancel-step' | 'pause' | 'retry')[] = [];
        /*
         * **终态没有任何动作**（2026-12-05 用户实测：已取消的 run 上还挂着「重试 / 取消」）。
         * completed / cancelled 之后，人能做的是「看历史」或「新起一次」——不是继续操作这个 run。
         */
        const terminal = run.status === 'completed' || run.status === 'cancelled';
        if (current !== null && !terminal) {
            /*
             * 「下一步」按钮 = **只有人 / 终态阶段才给**。
             *
             * 旧条件还带 `|| current.advance === 'human'`（bot 阶段也能配成等人点）。`advance`
             * 删掉后这条由 `executor.type` 推导（定稿 §3.2）：bot 干完自动推、人等人点 ——
             * 库里零反例（23 条 bot+auto / 16 条 human+human / 2 条 action+human）。
             */
            if (!isBotStage(current)) actions.push('advance');
            /*
             * **打回不是常驻按钮**（2026-12-05 用户：「为啥一运行就有打回按钮」）。
             * 它属于「这一步已经有结论、等人处置」的场景 —— 判据是当前阶段最新执行
             * 已 passed / rejected，或 run 停在 pending(human_stage)。
             * 没有结论（bot 还在跑 / 还没开始）时给打回，等于让人替 bot 做决定。
             */
            const hasVerdict =
                (latest !== undefined && (latest.status === 'passed' || latest.status === 'rejected')) ||
                (run.status === 'pending' && run.reason === 'human_stage');
            if (hasVerdict && backTargetsOf(stages, run.currentStage).length > 0) actions.push('back');
            actions.push('cancel');
            if (running) actions.push('cancel-step');
            if (run.status === 'running') actions.push('pause');
            /*
             * **只有一个恢复动作：激活**（2026-12-05 用户定）。
             * 出错、人停下、手动挡停住 —— 最后都是「让这一步重新跑」，不需要区分。
             * 前提：当前阶段是 bot 在管，且不是「等人处理」的人阶段。
             */
            // 干预 / 等人 都不需要「激活」：直接和当前节点的 bot 对话就是让它继续（用户 2026-12-05）。
            // 只有真失败（failed）才给「重试」—— 那时对话也未必救得回来。
            if (run.status === 'failed') actions.push('retry');
        }
        return {
            runId: run.id,
            title: run.title,
            specId: run.specId,
            // run 自己记的版本（0 = 不知道）；界面显示 + 判断有无新版都用它
            specVersion: run.specVersion,
            // 这份 spec 的最新版（与 pushSpec 同一条读书路）；spec 已不存在 / 读不到时给 0
            latestSpecVersion: latestSpecVersionOf(run.specId),
            stages,
            currentStage: run.currentStage,
            current,
            status: run.status,
            reason: run.reason,
            gear: run.gear,
            doc: run.doc,
            acceptance: run.acceptance,
            history: run.history,
            roomId: run.roomId,
            bots: run.bots,
            round: run.round,
            stepRuns: steps,
            backTargets: backTargetsOf(stages, run.currentStage),
            actions,
            running,
            ...(stuck === undefined ? {} : { stuck }),
            ...(activityView === undefined ? {} : { activity: activityView }),
            latestStep:
                latest === undefined
                    ? null
                    : {
                          id: latest.id,
                          stage: latest.stage,
                          status: latest.status,
                          createdAt: latest.createdAt,
                          updatedAt: latest.updatedAt,
                          finishedAt: latest.finishedAt,
                          ...(latest.output === null || latest.output === undefined
                              ? {}
                              : { output: latest.output }),
                      },
            updatedAt: run.updatedAt,
        };
    }

    /** 拼这一阶段的提示词：位置 + 需求文档 + 验收项 + 阶段指令 + 结论要求 */
    function promptOf(run: FlowRun, stage: FlowStage): string {
        /*
         * **位置要写进提示词**（u222）：模型只知道自己叫「评审」，不知道这是第几个阶段、
         * 后面还有没有、这一轮是被打回后重做的 —— 于是它会把「后面的活」也顺手干了，
         * 或者被问「怎么又是我」时一头雾水。三样都给它：第几段 / 共几段 / 被打回几次。
         */
        const index = stageIndex(run.stages, stage.id);
        const position =
            index < 0
                ? ''
                : `你在第 ${String(index + 1)} 段（共 ${String(run.stages.length)} 段）；` +
                  (index === 0 ? '这是第一段。' : '前面几段已经通过。');
        const redo =
            run.round > 0 ? `这条工作流被打回重做过 ${String(run.round)} 次，这一轮是第 ${String(run.round + 1)} 遍。` : '';
        const lines: string[] = [
            `你是工作流「${run.title}」的「${stage.name}」阶段。`,
            ...(position === '' ? [] : [position]),
            ...(redo === '' ? [] : [redo]),
            '',
        ];
        if (run.doc.trim() !== '') {
            lines.push('需求文档：', run.doc.trim(), '');
        }
        if (run.acceptance.length > 0) {
            lines.push('验收项：');
            for (const item of run.acceptance) {
                const bot = item.botDone ? 'x' : ' ';
                const human = item.humanDone ? 'x' : ' ';
                lines.push(
                    `- id=${item.id} [bot ${bot}][人 ${human}] ${item.text}${item.note === '' ? '' : `（备注：${item.note}）`}`,
                );
            }
            lines.push('');
        }
        const instruction = stageInstruction(stage);
        if (instruction !== '') lines.push(`本阶段职责：${instruction}`, '');
        lines.push(
            '结束时**必须**调用 submit_step_result：',
            '- acceptance：把你这一轮已经满足的验收项按 id 标上（done: true + 一句 note 怎么验的）；',
            '- verdict=pass：这一步做完了；',
            '- verdict=reject：没通过，打回上一步（reason 写清哪里不对、哪条验收项没满足）。',
        );
        return lines.join('\n');
    }

    /** 启动某个 bot 阶段的一次执行 */
    async function launch(run: FlowRun, stage: FlowStage): Promise<void> {
        if (run.roomId === null) return;
        const botId = run.bots[stage.id];
        if (botId === undefined) {
            /*
             * 不能静默 return（2026-12-06，u185）。
             *
             * 用户报的「非常隐晦，无法知道准确状态」就是这一行造成的：这里原本只有
             * `if (botId === undefined) return;` —— 无记录、无日志、无消息，而 `tick` 因为找不到
             * 执行记录会反复调 `launch`，每次都静默返回。于是 run 永远是 `running`，
             * 而没有任何人开始干活，界面上一行痕迹都没有。
             *
             * 现在写一条**失败记录**：它是可见的（界面步骤详情里看得到）、可查的（库里一行）、
             * 也能让后续判据知道「这一步真的没跑起来」，而不是停在「正在跑」。
             */
            const stepRunId = `fs-${run.id}-${stage.id}-${String(now())}`;
            store.saveFlowStepRun({
                id: stepRunId,
                runId: run.id,
                stage: stage.id,
                status: 'failed',
                output: { error: `阶段「${stage.name}」没有对应的 bot（run.bots 里没有 key「${stage.id}」）` },
                input: promptOf(run, stage),
                createdAt: now(),
                updatedAt: now(),
                finishedAt: now(),
            });
            /*
             * **run 状态也不能停在 running 假装在跑**（u185 的验收）：
             * 只写一条失败记录而状态仍是 running，界面会显示「在跑 / 在等」，
             * 而那一步其实没人启动 —— 正是用户说的「非常隐晦，无法知道准确状态」。
             */
            const failedRun = save(run, { status: 'failed', reason: 'failed', updatedAt: now() });
            syncRoom(failedRun);
            await deps.saySystem(
                run.roomId,
                `起不了「${stage.name}」：这个阶段没有对应 bot（定义里叫 ${stage.id}，但这条 run 的 bot 表里没有它）。` +
                    '工作流定义改过之后出现这种情况，通常要重推一次定义，或者重启这条工作流。',
            );
            return;
        }
        // 复用已有的 queued 记录（retry 会把失败那条标成 queued）—— 否则一次重试留两条记录
        const queued = store
            .listFlowStepRuns(run.id)
            .find((step) => step.stage === stage.id && step.status === 'queued');
        const stepRunId = queued?.id ?? `fs-${run.id}-${stage.id}-${String(now())}`;
        store.saveFlowStepRun({
            id: stepRunId,
            runId: run.id,
            stage: stage.id,
            status: 'running',
            output: null,
            input: promptOf(run, stage),
            createdAt: now(),
            updatedAt: now(),
            finishedAt: null,
        });
        await deps.sayAsBot(run.roomId, botId, promptOf(run, stage), {
            runId: run.id,
            nodeId: stage.id,
            stepRunId,
        });
    }

    /** 推进到下一阶段（内部用；不校验人是否有权） */
    /**
     * 作废「某阶段及之后」的执行记录（标 cancelled，历史保留）。
     *
     * 打回（人 back / bot reject）都必须调它：只改 currentStage 的话，目标阶段的旧 passed
     * 记录会让 tick 立刻 afterPass 又推回去（2026-12-05 实测两次踩到）。
     *
     * 推送 spec 退回重跑也调它（2026-12-06 实测踩到：不作废的话推送完直接跳到完成）。
     */
    function invalidateFrom(run: FlowRun, stageId: string): void {
        const targetIndex = stageIndex(run.stages, stageId);
        for (const step of store.listFlowStepRuns(run.id)) {
            const index = stageIndex(run.stages, step.stage);
            if (index < targetIndex) continue;
            if (step.status === 'passed' || step.status === 'running' || step.status === 'queued') {
                store.saveFlowStepRun({ ...step, status: 'cancelled', updatedAt: now(), finishedAt: now() });
            }
        }
    }

    /**
     * 推进到 `stageId`；`null` = 这条序列走完。
     *
     * **落点是终态（`executor.type: end`）时直接完成**（2026-12-08 u212）：终态是**虚拟节点** ——
     * 不建 bot、不执行、也不该让人再点一次「下一步」。旧实现在 `advance()` 里靠
     * `isLast` 特判最后一段，而「最后一段是什么 type」两处各算一遍；现在只认 type。
     */
    async function moveTo(
        run: FlowRun,
        stageId: string | null,
        action: 'advance' | 'complete',
        by: 'human' | 'bot' = 'bot',
    ): Promise<void> {
        const target = stageId === null ? null : (run.stages.find((item) => item.id === stageId) ?? null);
        if (stageId === null || (target !== null && isEndStage(target))) {
            const done = save(run, {
                status: 'completed',
                // 落到终态时保留它当「走到哪」：阶段条要能标出终点，而不是整条序列消失
                currentStage: stageId,
                history: pushHistory(run, {
                    action: 'complete',
                    from: run.currentStage ?? undefined,
                    ...(stageId === null ? {} : { to: stageId }),
                    by,
                }),
                updatedAt: now(),
            });
            syncRoom(done);
            if (done.roomId !== null) await deps.saySystem(done.roomId, '工作流已完成。');
            return;
        }
        const moved = save(run, {
            currentStage: stageId,
            status: 'running',
            history: pushHistory(run, {
                action: action === 'complete' ? 'complete' : 'advance',
                from: run.currentStage ?? undefined,
                to: stageId,
                by,
            }),
            updatedAt: now(),
        });
        syncRoom(moved);
        await tick(moved.id);
    }

    /** 当前阶段的下一步：bot 阶段启动执行、人阶段停下等 */
    async function tick(runId: string): Promise<void> {
        let run = store.flowRunOf(runId);
        if (run === undefined) return;
        /*
         * `failed` 也是「人按下的刹车」（u186）：推送 spec 的 `tick` 会走到这里，
         * 若不拦住，失败等人决定的 run 会因为一次推送自己重新开跑。
         * 失败后要重新开跑只有一个入口：`retry()`（它先把状态改回 running）。
         */
        if (run.status === 'failed' || run.status === 'completed' || run.status === 'cancelled') return;
        if (run.status === 'pending' && run.reason !== 'human_stage') return;
        // 先取成常量：`run` 是 let（下面会把矛盾状态归一），闭包里读 let 不会被 TS 窄化
        const currentStageId = run.currentStage;
        const stage = run.stages.find((item) => item.id === currentStageId);
        if (stage === undefined) return;
        if (isEndStage(stage)) {
            /*
             * 兜底：终态上没有执行者，走到它就只能算走完。正常路径由 `moveTo` 直接完成，
             * 但存量快照（或推送后当前阶段改成 end）会带着 `currentStage: 'end'` 进这里 ——
             * 不给这条分支的话它会停在 pending(human_stage)，而「已经到最后一段却等人点否认」说不通。
             */
            await moveTo(run, stage.id, 'complete', 'human');
            return;
        }
        if (!isBotStage(stage)) {
            if (run.status !== 'pending' || run.reason !== 'human_stage') {
                save(run, { status: 'pending', reason: 'human_stage', updatedAt: now() });
                syncRoom(run);
                if (run.roomId !== null) {
                    await deps.saySystem(
                        run.roomId,
                        isEndStage(stage) ? `走到「${stage.name}」—— 这条序列走完了。` : `进入「${stage.name}」阶段 —— 等人确认。`,
                    );
                }
            }
            return;
        }
        /*
         * **bot 阶段必须处于 running / reason=null**（u186）。
         *
         * 实测坏状态：status=running + reason=human_stage，而 current 是 bot 阶段 ——
         * 三个字段互相矛盾（人看不出在等谁；「下一步」还会跳过这个 bot 阶段）。
         * 归一放在真正启动之前：读到这里说明当前就是一个该跑的 bot 阶段。
         */
        if (run.status !== 'running' || run.reason !== null) {
            run = save(run, { status: 'running', reason: null, updatedAt: now() });
            syncRoom(run);
        }
        const steps = store.listFlowStepRuns(run.id).filter((step) => step.stage === stage.id);
        const running = steps.some((step) => step.status === 'running');
        if (running) return;
        const passed = steps.some((step) => step.status === 'passed');
        if (passed) {
            // 这一步已经做过并通过：按规则推进（auto → 下一段；否则等人）
            await afterPass(run, stage);
            return;
        }
        // queued = 已建记录但还没发指令：**直接启动它**（原来这里 return，retry 永远不发指令）
        await launch(run, stage);
    }

    async function afterPass(run: FlowRun, stage: FlowStage): Promise<void> {
        /*
         * **bot 干完自动推进；人阶段等人点**（`advance` 删掉，由 `executor.type` 推导）。
         * 两种 type 走完之后是同一条落点：走到最后一段就是完成（`end` 只是个展示位）。
         */
        if (isBotStage(stage)) {
            const index = stageIndex(run.stages, stage.id);
            const next = run.stages[index + 1] ?? null;
            await moveTo(run, next?.id ?? null, 'advance');
            return;
        }
        save(run, { status: 'pending', reason: 'human_stage', updatedAt: now() });
        syncRoom(run);
        if (run.roomId !== null) {
            await deps.saySystem(run.roomId, `「${stage.name}」已通过，等你点下一步。`);
        }
    }

    return {
        async start(input) {
            // **先落任务对话再处理**（用户 2026-12-05）：人说的话先进任务 room，
            // 工作流只是它派生出来的东西 —— 这样任务对话里永远能看到「为什么起了这个工作流」。
            /*
             * **归属抽象**（2026-12-05）：房间 cwd、基线 bot、对话留痕、列表全按 owner 解析。
             * 现在只有 task 入口，project 入口加上来时不用再改这些地方。
             */
            const ownerType = input.owner?.type ?? ownerTypeOf(input.ownerId);
            const ownerId = input.owner?.id ?? input.ownerId;
            const ownerRoom = ownerId;
            if (input.speech !== undefined && input.speech !== '') {
                await deps.sayHuman(ownerRoom, input.speech);
            }
            const template = input.stages === undefined ? specOf(input.specId ?? 'dev-review') : null;
            const stages = input.stages ?? template?.stages ?? [];
            // 显式给的 stages 也要过校验：它是「一次性 spec」，同样不能有重复 id / 空 instruction
            const stageErrors = validateStages(stages);
            if (stageErrors.length > 0) throw new Error(`阶段序列不合法：${stageErrors.join('；')}`);
            if (stages.length === 0) throw new Error('spec 没有阶段');
            const runId = `fl-${deps.newEntityId().slice(0, 8)}`;
            const roomId = `${runId}-room`;
            const acceptance: FlowAcceptanceItem[] = (input.acceptance ?? []).map((text, index) => ({
                id: `a${String(index + 1)}`,
                text,
                botDone: false,
                humanDone: false,
                note: '',
            }));
            /*
             * 走**与推送同一份** reconcile（2026-12-06）：之前这里自己写了一遍
             * 「逐阶段 ensureStageBot」，而 pushSpec 一遍 bot 都不建 —— 两套装法就是
             * 这次故障（fl-01a24a6c）的根源。现在只留一份，谁改都不会再两边不一致。
             *
             * 传 `syncMembers: false`：房间还没 saveRoom，成员由下面那段自己拼。
             */
            const draftRun: FlowRun = {
                id: runId,
                ownerType,
                ownerId,
                title: input.title,
                specId: input.specId ?? 'dev-review',
                specVersion: template === null ? 0 : template.version,
                stages,
                currentStage: stages[0]!.id,
                status: 'running',
                reason: null,
                gear: 'auto',
                doc: input.doc ?? '',
                acceptance,
                history: [],
                roomId: null,
                bots: {},
                round: 0,
                createdAt: now(),
                updatedAt: now(),
            };
            const bots = reconcileStageBots(draftRun, stages, ownerId, { syncMembers: false });
            /*
             * 成员只写 botId（2026-12-09）：身份表直接从 `bots` 行现算名字 / 颜色，
             * 不再需要 `profileId` 这个反查键。
             */
            const memberOf = (botId: string): { botId: string } => ({ botId });
            /*
             * **房间只有一个 bot**（2026-12-08 用户裁：「保持默认为单一 bot 形式」）。
             *
             * 旧代码这里是「owner bot + 每个阶段 bot」，且注释还写着「任务 bot 排第一 = owner」
             * —— 那来自「一个节点一个 bot」（u198 已废除）。现在阶段默认 `use: owner`，
             * 阶段之间就是同一个 bot，摊开只会写出重复行；而**旧口径下真建出来的阶段 bot
             * 也不该再占席位**（用户明确要求：不要再把别的 bot 自动加进 flow room）。
             *
             * `use: new` 的专建 bot 仍会建、仍记在 `run.bots`，但不给席位。
             */
            const ownerBot = store.ensureBot(ownerType, ownerId);
            const members = (ownerBot === undefined ? [] : [ownerBot]).map((botId) => memberOf(botId));
            const run: FlowRun = {
                id: runId,
                ownerType,
                ownerId,
                title: input.title,
                specId: input.specId ?? 'dev-review',
                // 快照来源的那一版（u168）：`template` 是刚 specOf 出来的，版本号就在它身上
                specVersion: template === null ? 0 : template.version,
                stages,
                currentStage: stages[0]!.id,
                status: 'running',
                reason: null,
                gear: 'auto',
                doc: input.doc ?? '',
                acceptance,
                history: [{ at: now(), action: 'start', to: stages[0]!.id, by: 'human' }],
                roomId,
                bots,
                round: 0,
                createdAt: now(),
                updatedAt: now(),
            };
            const room: Room = {
                id: roomId,
                type: 'workflow',
                /*
                 * 目录与归属分开（2026-12-06，u149）：
                 *   · `dir` —— 这次干活在哪个目录（`cwdOf` 第一优先级读它）；
                 *   · `ownerType/ownerId` —— run 属于哪个容器。
                 *
                 * 原先靠 `data.taskId` 让 `cwdOf` 反查任务 workspace，那是 `task_id` 存在
                 * 的唯一理由。现在显式给 dir —— 没有 cwd 就没有 bash / read / edit，
                 * 阶段 bot 一步都干不了（2026-12-01 在旧工作流上踩过这个坑）。
                 * 不给 dir 时 `cwdOf` 仍会按 config.workDir → 项目 dir → 任务 workspace 兜底。
                 *
                 * 投影走 `flowRoomData(run)`（与 `listRooms` / `syncRoom` 同一份）——
                 * 手写一份的下场就是 `taskId` 恒为字符串 "undefined"、状态字段一个都没有。
                 */
                data: {
                    ...flowRoomData(run),
                    ...(input.dir === undefined ? {} : { dir: input.dir }),
                },
                members,
            };
            store.saveRoom(room);
            // 成员不再落库（2026-12-10，u235 步 D）：`room_members` 已退役，成员由宿主现拼。
            deps.actorOf(room);
            store.saveFlowRun(run);
            await deps.saySystem(roomId, `工作流「${input.title}」已启动，共 ${String(stages.length)} 个阶段。`);
            /*
             * 验收项为空时往房间里明说（2026-12-05）。
             *
             * 为什要在房间说而不是只靠界面：事后查「这个 run 为什么跑了 34 分钟不交结论」时，
             * 人看的是房间记录。而空 acceptance 的含义很具体：`promptOf` 里那段「验收项」
             * 整个不出现（它把 `run.acceptance.length > 0` 当前提），bot 只被告知「必须调
             * submit_step_result」，却不知道什么算做完 —— 这是「一直在做、永远交不出结论」
             * 的直接原因，值得在事发当时就留下痕迹，而不是等事后猜。
             */
            if (acceptance.length === 0) {
                await deps.saySystem(
                    roomId,
                    '这个 run **没有验收项**：bot 只知道「要交结论」，不知道「什么算做完」。' +
                        '要补的话在工作流页的验收清单里加，它会进下一轮提示词。',
                );
            }
            // 任务对话留一张卡（带 run 短名，点得进工作流页）
            await deps.saySystem(
                ownerRoom,
                `已启动工作流「${input.title}」· ${runId} · 当前：${stages[0]!.name}`,
            );
            await tick(runId);
            return { runId, roomId };
        },

        list(ownerId) {
            // 归属类型按实体实际类型推导：任务页传 task id、项目页传 project id，同一个入口
            return store.listFlowRunsOfOwner(ownerTypeOf(ownerId), ownerId).map(snapshotOf);
        },

        async setGear(runId, gear) {
            const run = store.flowRunOf(runId);
            if (run === undefined) return;
            if (run.status === 'completed' || run.status === 'cancelled') return;
            const next = save(run, { gear, updatedAt: now() });
            syncRoom(next);
            /*
             * 继续 = 这一摊又活了（u57）：暂停/停止都会把 `bots.state` 记成 paused/stopped，
             * 而重启续跑就靠它甄别 —— 不在这里拉回 active 的话，人点了「继续」、
             * 机器一重启又被打回「不续跑」。切回手动挡不算继续，保持原状态。
             */
            if (gear === 'auto') {
                for (const botId of new Set(Object.values(next.bots))) store.setRoomStatus(botId, 'active');
            }
            /*
             * **不阻塞**（2026-12-05 用户实测「按下去等半天」）：
             * 切挡只是改一个开关，返回后再做副作用。之前 await saySystem + await tick，
             * 而 tick 会 await launch → sayAsBot（要建 actor / 装配工具），于是按钮一直转。
             */
            if (next.roomId !== null) {
                void deps.saySystem(
                    next.roomId,
                    gear === 'manual'
                        ? '已进入干预：bot 干完不会自己推进，你可以先看、先改、先讨论。'
                        : '已恢复自动：bot 自己推进；人阶段视为你确认过。',
                );
            }
            /*
             * 切回自动挡 = 激活（用户 2026-12-05：手动挡不能手工提交，只能切回自动挡让它跑起来）。
             * pending(manual) 要先转回 running，否则 tick 的守卫会直接 return。
             */
            if (gear === 'auto') {
                const from = store.flowRunOf(runId);
                if (from === undefined) return;
                if (from.status === 'pending' && from.reason === 'manual') {
                    // 干预中 → 放手：让 bot 继续（若它没在跑，tick 会重新发指令）
                    const resumed = save(from, { status: 'running', reason: null, updatedAt: now() });
                    void tick(resumed.id);
                } else if (from.status === 'pending' && from.reason === 'human_stage') {
                    // 人阶段：切回自动 = 人确认过了 → 推进（不再需要单独的「通过」按钮）
                    void this.advance(runId);
                } else {
                    void tick(runId);
                }
            }
        },

        status(runId) {
            /*
             * `status()` **只读**，不再顺手判死（2026-12-05 修）。
             *
             * 以前这里有一段「5 分钟没动静就判 failed」，读的是 `flow_step_runs.updated_at`
             * —— 那个字段只在 `launch()` 写一次、之后永不刷新。于是：
             *   · fl-01a2457a 的 bot 从 17:13 干到 17:47（107 次工具调用，每分钟都有），
             *     却在 17:19:09 被判「5 分钟没动静」，判死之后还白跑 28 分钟；
             *   · 判死挂在 `status()` 上 = **由界面轮询触发** —— 另外三条 run 因为没人
             *     打开过页面，停在 running 十小时也没人管。
             *
             * 现在两条都改了：判据读 bot 的真实活动（`reapStalled`），触发改成 actor 自己跑
             * （`recoverActive` / `onTurnEnd`）。读接口只读 —— 否则「看一眼」会改数据。
             */
            const run = store.flowRunOf(runId);
            return run === undefined ? null : snapshotOf(run);
        },

        reapStalled(runId) {
            return reapStalled(runId);
        },

        /**
         * 一轮结束（`turn.end` 事实广播）→ 让引擎看一眼该不该推进。
         *
         * 这里**只处理「没人接住」的情况**，不重复推进：
         *   · bot 交了结论（`submit_step_result`）→ `report()` 已经收尾，这里找不到
         *     running 的 step，自然什么都不做；
         *   · bot 没交结论但这一轮正常结束 → 交给 `reapStalled`，它看房间忙不忙
         *     （刚结束马上要开下一轮的不算卡住）。
         *
         * 为什么以前这里是空的：迁移 051 删掉旧工作流的表时，旧的 turn.end 接力钩子
         * 跟着下线了，注释写着「新版由 submit_step_result 驱动」。但那只覆盖「交过结论」
         * 那条路 —— bot 不交结论时整条链就断了，run 永远停在原地。
         */
        async onTurnEnd(input) {
            const run = store.flowRunByRoom(input.roomId);
            if (run === undefined) return;
            if (run.status === 'completed' || run.status === 'cancelled') return;
            // 只有**当前阶段那个 bot** 的轮次才和工作流有关（房间成员里还有别的 bot）
            const stageBot = run.currentStage === null ? undefined : run.bots[run.currentStage];
            if (stageBot === undefined || stageBot !== input.botId) return;
            reapStalled(run.id);
            await nudgeIfSilent(run.id);
        },

        /**
         * 重启后把活跃的 run 挂回来（常驻 actor 的「加载」）。
         *
         * 用户 2026-12-05 定的形态：活跃的工作流应当像 room 一样有个常驻态 ——
         * 加载出来就是唯一态，自己更新自己，再把状态写回库。所以启动时要做的是
         * 「把库里 running 的 run 重新接上」，而不是等界面轮询来驱动。
         *
         * 顺序有意义：先收口「真的没人管」的，再把还活着的 run 推一把
         * （`tick` 会重新发指令给当前阶段的 bot）。已经在忙的跳过 —— 它自己会走到头。
         */
        recoverActive() {
            for (const run of store.listActiveFlowRuns()) {
                try {
                    reapStalled(run.id);
                    const after = store.flowRunOf(run.id);
                    if (after === undefined || after.status !== 'running') continue;
                    if (after.roomId !== null && deps.isRoomBusy(after.roomId)) continue;
                    void tick(after.id).catch((error: unknown) => {
                        console.warn(
                            `[flow] 恢复 ${after.id} 失败：${error instanceof Error ? error.message : String(error)}`,
                        );
                    });
                } catch (error) {
                    console.warn(`[flow] 恢复 ${run.id} 失败：${error instanceof Error ? error.message : String(error)}`);
                }
            }
        },

        startWatchdog(options) {
            /*
             * 独立定时回路：只做「收口卡住的」，不推进任何东西。
             *
             * 为什么不顺手 tick：tick 会 `sayAsBot`（建 actor / 装配工具 / 发指令），
             * 那是重活。混在一个每 60 秒的回路里，一旦某条 run 反复启动失败就会
             * 每分钟重试一次、把日志刷满。**收口是幂等的、推进不是** —— 这里只做前者；
             * 收口之后 status 变成 pending，人点「激活」或下一轮 turn.end 才推进。
             *
             * 间隔取 60 秒：STALL_MS 是 10 分钟，秒级精度没有意义，密了只是白烧 CPU。
             */
            const tickMs = options?.tickMs ?? 60_000;
            let stopped = false;
            let timer: ReturnType<typeof setInterval> | undefined;

            const scan = (): void => {
                if (stopped) return;
                let runs: readonly { id: string }[];
                try {
                    runs = store.listActiveFlowRuns();
                } catch (error) {
                    console.warn(`[flow] 看门狗读活跃 run 失败：${error instanceof Error ? error.message : String(error)}`);
                    return;
                }
                for (const run of runs) {
                    if (stopped) return;
                    try {
                        const before = store.flowRunOf(run.id);
                        if (before === undefined || before.status !== 'running') continue;
                        const after = reapStalled(run.id);
                        // 没交结论但还在 running：问它一句（有上限，见 nudgeIfSilent）
                        if (after !== null && after.status === 'running') void nudgeIfSilent(run.id);
                        // 只在真的收口了才说话（平时一声不吭，免得日志被刷）
                        if (after !== null && before.status === 'running' && after.status !== 'running') {
                            console.warn(`[flow] 看门狗收口 ${run.id}：${String(after.reason ?? 'unknown')}`);
                        }
                    } catch (error) {
                        console.warn(
                            `[flow] 看门狗处理 ${run.id} 失败：${error instanceof Error ? error.message : String(error)}`,
                        );
                    }
                }
            };

            // 立刻扫一次：重启后残留的卡死不必等第一个间隔
            scan();
            timer = setInterval(scan, tickMs);
            // 别让这条定时器把进程钉住（node 里 unref 后不阻止退出）
            if (typeof timer === 'object' && timer !== null && 'unref' in timer) timer.unref();

            return () => {
                stopped = true;
                if (timer !== undefined) clearInterval(timer);
            };
        },

        async report(input) {
            const found = store.flowRunByRoom(input.roomId);
            if (found === undefined) return;
            if (found.status === 'completed' || found.status === 'cancelled') return;
            let run = found;
            const stageId = found.currentStage;
            const stage = found.stages.find((item) => item.id === stageId);
            if (stage === undefined) return;
            const steps = store.listFlowStepRuns(run.id).filter((step) => step.stage === stage.id);
            const current = [...steps].reverse().find((step) => step.status === 'running') ?? steps[steps.length - 1];
            if (current !== undefined) {
                store.saveFlowStepRun({
                    ...current,
                    status: input.verdict === 'pass' ? 'passed' : 'rejected',
                    output: { value: { verdict: input.verdict, reason: input.reason } },
                    updatedAt: now(),
                    finishedAt: now(),
                });
            }
            // bot 自己勾的验收项（不是「人验收」那一个勾）：只动 botDone 与备注
            if (input.acceptance !== undefined && input.acceptance.length > 0) {
                const marks = new Map(input.acceptance.map((mark) => [mark.id, mark] as const));
                const acceptance = run.acceptance.map((item) => {
                    const mark = marks.get(item.id);
                    if (mark === undefined) return item;
                    return {
                        ...item,
                        botDone: mark.done,
                        ...(mark.note === undefined || mark.note === '' ? {} : { note: mark.note }),
                    };
                });
                run = save(run, { acceptance, updatedAt: now() });
                syncRoom(run);
            }
            /*
             * **手动挡：bot 交了结论也不推进**（2026-12-05 用户实测「手动挡仍然被提交到下一阶段」）。
             * 之前 gear 只是存了个字段，没人读它 —— 所以手动挡形同虚设。
             * 现在：手动挡下结论照记（验收项照勾），但停在 pending(manual) 等人放行。
             */
            if (run.gear === 'manual') {
                const held = save(run, {
                    status: 'pending',
                    reason: 'manual',
                    updatedAt: now(),
                    history: pushHistory(run, {
                        action: 'advance',
                        from: stage.id,
                        to: stage.id,
                        by: input.botId,
                        reason: input.verdict === 'pass' ? '手动挡：交结论后等人放行' : '手动挡：打回待确认',
                    }),
                });
                syncRoom(held);
                if (held.roomId !== null) {
                    await deps.saySystem(
                        held.roomId,
                        input.verdict === 'pass'
                            ? '手动挡：这一步交结论了，等你放行（切自动挡或激活）。'
                            : '手动挡：这一步打回了，等你确认。',
                    );
                }
                return;
            }
            if (input.verdict === 'pass') {
                await afterPass(run, stage);
                return;
            }
            // 打回：回到上一个 bot 阶段（没有就留在原地重试）
            const index = stageIndex(run.stages, stage.id);
            const target = [...run.stages.slice(0, index)].reverse().find((item) => isBotStage(item));
            // 同人打回：目标及之后的旧 passed 记录必须作废，否则 tick 立刻推回来
            invalidateFrom(run, target?.id ?? stage.id);
            const next = save(run, {
                currentStage: target?.id ?? stage.id,
                status: 'running',
                reason: null,
                gear: 'auto',
                round: run.round + 1,
                history: pushHistory(run, {
                    action: 'back',
                    from: stage.id,
                    to: target?.id ?? stage.id,
                    by: input.botId,
                    reason: input.reason,
                }),
                updatedAt: now(),
            });
            syncRoom(next);
            if (next.roomId !== null) {
                await deps.saySystem(
                    next.roomId,
                    `「${stage.name}」打回${target === undefined ? '（原地重做）' : ` → 「${target.name}」`}：${input.reason}`,
                );
            }
            await tick(next.id);
        },

        async advance(runId) {
            const run = store.flowRunOf(runId);
            if (run === undefined) return;
            if (run.status === 'completed' || run.status === 'cancelled') return;
            const index = stageIndex(run.stages, run.currentStage);
            if (index < 0) return;
            const stage = run.stages[index]!;
            // 当前阶段还没「通过」：人点推进 = 宣布它通过
            const steps = store.listFlowStepRuns(run.id).filter((step) => step.stage === stage.id);
            const latest = steps[steps.length - 1];
            if (latest !== undefined && latest.status === 'running') return; // 在跑就别推
            /*
             * **谁确认了这一段，要留一条记录**（2026-12-07 修，真现场 `fl-01a25065`）。
             *
             * 原来这里直接 `moveTo(下一段)` —— 对 bot 阶段无所谓（它自己有 passed 记录），
             * 但**人阶段压根没有执行记录**（`latest` = undefined，拦不住），于是：
             *
             *   1796652618 advance dev→review  by bot     （进入 review，`actor: human`）
             *   1796654754 advance review→verify by human  （人点了一下）
             *   `flow_step_runs` 里 review **零条记录**
             *
             * 人看到的是「这一步还没启动」（`stuck: no-report`），点一下它就直接消失了，
             * 下一个 bot 阶段立刻被拉起 —— 用户报的「人工节点同意后也会被 bot 执行」，
             * 本质是**人的阶段被无声跳过**，不是 bot 抢活。
             *
             * 所以人点「下一步」= 人**宣布这一段通过**，得先写一条 `passed`（`by: human`），
             * 再按 `afterPass` 的规则继续。这与 bot 阶段「先有结论再推进」同一份语义。
             */
            const decided = latest !== undefined && (latest.status === 'passed' || latest.status === 'rejected');
            if (!decided) {
                store.saveFlowStepRun({
                    id: `fs-${run.id}-${stage.id}-${String(now())}`,
                    runId: run.id,
                    stage: stage.id,
                    status: 'passed',
                    // 人阶段没有「结论正文」，但要有“谁、何时、以什么方式通过”可查
                    output: { value: { verdict: 'pass', by: 'human', via: 'advance' } },
                    input: promptOf(run, stage),
                    createdAt: now(),
                    updatedAt: now(),
                    finishedAt: now(),
                });
            }
            const next = run.stages[index + 1] ?? null;
            /*
             * 「结束」不是要人再点一次的阶段，而是**终态**（2026-12-04 用户：「状态机不对」）。
             *
             * 判据不在这里：`moveTo` 看目标的 `executor.type` —— 是 `end` 就直接完成。
             * 原先这里写 `index + 1 === length - 1`，等于「最后一段 = 终点」，那是**第二份真源**，
             * 与 spec 里写不写 `type: end` 可以对不上（比如末尾留了一个 bot 阶段）。
             */
            await moveTo(run, next?.id ?? null, next === null ? 'complete' : 'advance', 'human');
        },

        async pause(runId) {
            const run = store.flowRunOf(runId);
            if (run === undefined) return;
            if (run.status === 'completed' || run.status === 'cancelled') return;
            if (run.status === 'pending' && run.reason === 'manual') return;
            const next = save(run, { status: 'pending', reason: 'manual', gear: 'manual', updatedAt: now() });
            syncRoom(next);
            // **真停**：只改状态的话 bot 还在跑（用户 2026-12-04 实测「暂停阻止不了它」）
            if (next.roomId !== null) {
                deps.cancelTurn(next.roomId);
                /*
                 * 同时把「这一摊停没停」记到 **bot 身上**（2026-12-10，u57 / u239）：
                 * 光 cancel 只打断当前这一轮，进程重启后 `recover()` 照样会把没投完的消息重投一遍 ——
                 * 用户按了暂停、机器一重启就自己跑起来（2026-12-03 报过的担忧）。
                 * 状态落在 `bots.state`（不再是 room_status）：「这一摊停没停」是这个 bot 的事。
                 */
                // 落在**这一步的 bot** 上（工作流房的 bot id 是 `<runId>:<stage>`，不是房间 id）
                for (const botId of new Set(Object.values(next.bots))) store.setRoomStatus(botId, 'paused');
                await deps.saySystem(next.roomId, '已暂停：正在跑的这一轮被打断，不再往下推进。');
            }
            /*
             * 被打断的记录标 **cancelled**（不是 failed）—— 2026-12-05 用户问「重试和继续什么区别」时
             * 暴露出来的：pause 标 failed 会让 pending(manual) 上同时出现「重试」和「继续」两个按钮。
             * 人是主动接管的，不是出错；failed 只留给真出错（工具挂 / 模型错 / 判死）。
             */
            const steps = store.listFlowStepRuns(next.id).filter((step) => step.status === 'running');
            for (const step of steps) {
                store.saveFlowStepRun({ ...step, status: 'cancelled', updatedAt: now(), finishedAt: now() });
            }
        },

        async retry(runId) {
            const run = store.flowRunOf(runId);
            if (run === undefined) return;
            if (run.status === 'completed' || run.status === 'cancelled') return;
            const stage = run.stages.find((item) => item.id === run.currentStage);
            if (stage === undefined || !isBotStage(stage)) return;
            const steps = store.listFlowStepRuns(run.id).filter((step) => step.stage === stage.id);
            const latest = steps[steps.length - 1];
            // 复用最新那条（failed / cancelled / 已通过但没推进），标 queued 让 tick 重新发指令
            if (latest !== undefined && latest.status !== 'running' && latest.status !== 'queued') {
                store.saveFlowStepRun({ ...latest, status: 'queued', updatedAt: now(), finishedAt: null });
            }
            const next = save(run, { status: 'running', reason: null, updatedAt: now() });
            syncRoom(next);
            await tick(next.id);
        },

        async back(runId, stageId, reason) {
            const run = store.flowRunOf(runId);
            if (run === undefined) return;
            if (run.status === 'completed' || run.status === 'cancelled') return;
            const targets = backTargetsOf(run.stages, run.currentStage);
            if (!targets.some((stage) => stage.id === stageId)) throw new Error('只能退回到当前阶段之前的阶段');
            // 打回也要真停：上一步的 bot 还在跑的话，它跑完会覆盖新阶段
            if (run.roomId !== null) deps.cancelTurn(run.roomId);
            /*
             * **作废目标阶段及其之后的执行记录**（2026-12-05 实测踩到）：
             * 只把 currentStage 改回目标是不够的 —— 那条 stage 早先有过 passed 记录，
             * tick 一看「已经过了」就 afterPass 自动推进回原处（68ms 内打回+推进来回跳）。
             * 标成 cancelled 而不是删：历史要留，但不再算「通过」。
             */
            invalidateFrom(run, stageId);
            const next = save(run, {
                currentStage: stageId,
                status: 'running',
                reason: null,
                gear: 'auto',
                round: run.round + 1,
                history: pushHistory(run, {
                    action: 'back',
                    from: run.currentStage ?? undefined,
                    to: stageId,
                    by: 'human',
                    ...(reason === undefined ? {} : { reason }),
                }),
                updatedAt: now(),
            });
            syncRoom(next);
            if (next.roomId !== null) {
                const stage = next.stages.find((item) => item.id === stageId);
                await deps.saySystem(next.roomId, `人打回：「${stage?.name ?? stageId}」${reason === undefined ? '' : `（${reason}）`}`);
            }
            await tick(next.id);
        },

        async cancel(runId) {
            const run = store.flowRunOf(runId);
            if (run === undefined) return;
            if (run.status === 'completed' || run.status === 'cancelled') return;
            if (run.roomId !== null) deps.cancelTurn(run.roomId);
            const steps = store.listFlowStepRuns(run.id).filter((step) => step.status === 'running');
            for (const step of steps) {
                store.saveFlowStepRun({ ...step, status: 'cancelled', updatedAt: now(), finishedAt: now() });
            }
            const next = save(run, {
                status: 'cancelled',
                history: pushHistory(run, { action: 'cancel', from: run.currentStage ?? undefined, by: 'human' }),
                updatedAt: now(),
            });
            syncRoom(next);
            // 取消 = 这一摊停了（u57）：落 `bots.state = stopped`，重启也不再自动续跑
            for (const botId of new Set(Object.values(next.bots))) store.setRoomStatus(botId, 'stopped');
            if (next.roomId !== null) await deps.saySystem(next.roomId, '工作流已取消。');
        },

        async rename(runId, title) {
            const run = store.flowRunOf(runId);
            if (run === undefined) return;
            const next = title.trim();
            // 空标题不写：侧栏那一行靠标题认人，空下去就变成一行 id（比不改更糟）
            if (next === '' || next === run.title) return;
            const saved = save(run, { title: next, updatedAt: now() });
            // 标题是 `flowRoomData` 的一部分 —— 不推的话侧栏那一行要等下一次 `status` 才变
            syncRoom(saved);
        },

        setDoc(runId, doc) {
            const run = store.flowRunOf(runId);
            if (run === undefined) return;
            save(run, { doc, updatedAt: now() });
        },

        toggleAcceptance(runId, itemId, field) {
            const run = store.flowRunOf(runId);
            if (run === undefined) return;
            const acceptance = run.acceptance.map((item) =>
                item.id === itemId ? { ...item, [field]: !item[field] } : item,
            );
            save(run, { acceptance, updatedAt: now() });
        },

        addAcceptance(runId, text) {
            const run = store.flowRunOf(runId);
            if (run === undefined) return;
            const id = `a${String(run.acceptance.length + 1)}-${String(now()).slice(-4)}`;
            const acceptance = [...run.acceptance, { id, text, botDone: false, humanDone: false, note: '' }];
            save(run, { acceptance, updatedAt: now() });
        },

        removeAcceptance(runId, itemId) {
            const run = store.flowRunOf(runId);
            if (run === undefined) return;
            save(run, { acceptance: run.acceptance.filter((item) => item.id !== itemId), updatedAt: now() });
        },

        specOf(specId) {
            return specOf(specId);
        },
        listSpecIds() {
            return listSpecIds();
        },

        exportDoc(runId) {
            const run = store.flowRunOf(runId);
            if (run === undefined) return '';
            const lines: string[] = [`# ${run.title}`, '', run.doc.trim(), '', '## 验收项', ''];
            for (const item of run.acceptance) {
                lines.push(`- [${item.botDone ? 'x' : ' '}] ${item.text}`);
                if (item.note !== '') lines.push(`  - 备注：${item.note}`);
            }
            return lines.join('\n');
        },

        async pushSpec(runId, specId) {
            const run = store.flowRunOf(runId);
            if (run === undefined) return { ok: false, reason: '没有这条 run' };
            if (run.status === 'completed' || run.status === 'cancelled') {
                return { ok: false, reason: `run 已 ${run.status}，推送没有意义` };
            }

            // 取新 spec（找不到会抛，信息里带可选列表）
            let next: { name: string; stages: FlowStage[]; version: number };
            try {
                next = specOf(specId);
            } catch (error) {
                return { ok: false, reason: (error as Error).message };
            }
            if (next.stages.length === 0) return { ok: false, reason: 'spec 没有阶段' };

            const oldIds = run.stages.map((stage) => stage.id);
            const newIds = next.stages.map((stage) => stage.id);
            const currentId = run.currentStage;

            /*
             * 定位当前阶段（用户 2026-12-06 裁「无条件重跑上一个」）：
             *   ① 还在新 spec 里 → 原地不动，只换快照；
             *   ② 被删了 → 退到新 spec 里「它原来位置的前一个」；无条件重跑，不看它是否 passed
             *      （改定义就说明那一步要按新规则重做）；
             *   ③ 前面没有 → 进新序列第一个。
             */
            let targetId: string | null = currentId;
            let moved = false;
            if (currentId !== null && !newIds.includes(currentId)) {
                const oldIndex = oldIds.indexOf(currentId);
                // 找「新 spec 里位于原位置之前的最后一个阶段」：把老序列前段投影到新序列上
                const before = oldIds.slice(0, oldIndex < 0 ? 0 : oldIndex).filter((id) => newIds.includes(id));
                targetId = before.length > 0 ? before[before.length - 1]! : (newIds[0] ?? null);
                moved = true;
            }

            // 换快照 + 记历史（历史里要能看出「这不是凭空退回去，是推了新定义」）
            let patched = save(run, {
                stages: next.stages,
                specId,
                // 换快照 = 换版本，一起记下来（u168：界面据此判断「有没有新版可同步」）
                specVersion: next.version,
                currentStage: targetId,
                /*
                 * 只有「本来就在等推进」的 run 才因为推送重新跑起来。
                 *
                 * ★ 实测踩到（2026-12-06 review）：原来这里无条件写 `status: 'running'`，
                 * 于是**人主动停下**（`pending / manual`）或**失败等人决定**（`failed`）的 run，
                 * 一点同步就自己跑起来了 —— 用户停下的东西被悄悄启动，是最坏的一类意外。
                 * （实测：pending/manual 的 run 推送后变成 running 并开始跑 dev 阶段。）
                 *
                 * 判据：`failed` 与 `pending + manual` 都是「人按下的刹车」，不许别人一脚油门盖掉；
                 * 其余（running / queued / pending 的其它原因）本来就在等继续，可以激活。
                 */
                ...(moved && canBeLaunchedByPush(run) ? { status: 'running' as const, reason: null } : {}),
                history: pushHistory(run, {
                    action: 'push-spec',
                    from: currentId ?? undefined,
                    ...(targetId === null ? {} : { to: targetId }),
                    by: 'human',
                    reason: moved
                        ? `推送 ${specId} v${String(next.version)}：原阶段「${currentId ?? '?'}」已从新定义移除，退回重跑「${targetId ?? '首段'}」`
                        : `推送 ${specId} v${String(next.version)}：阶段序列已更新，当前阶段保留`,
                }),
                updatedAt: now(),
            });
            syncRoom(patched);
            /*
             * 把 bot / 房间成员按新阶段序列对齐（2026-12-06，u184）。
             *
             * 这是本次修的真实位置：用户报的 `fl-01a24a6c` 里，旧 v1 的 `pr` + `merge` 被推成
             * `pr-merge` 之后，`run.bots` 里只有 `pr` 与 `merge`，当前阶段 `pr-merge` 找不到
             * bot → `launch()` 静默返回 → run 永远 `running` 但没人干活。
             *
             * 用户的原话是这个函数的规格：「spec 的更新，确实应该是各方面都更新掉，
             * 比如加了 node，那就要加 bot」「如果删了 node，但 bot 还留在 room，也不对。
             * bot 应该被软删除」—— 两条都在 `reconcileStageBots` 里。
             *
             * 在 `tick()` **之前**做：tick 要拿 `run.bots` 找当前阶段的执行者，
             * 顺序反了就是「用旧表找新阶段」，没找到又静默返回。
             */
            /*
             * 把结果接回 `patched`（用 let 重赋值，**不是**另起一个新变量）：
             * 下面 `saySystemEvent` / `invalidateFrom` / `tick` 都是拿 `patched` 当参数，
             * 另存一个 `rebotted` 而下游仍读 `patched`，就等于「新 bots 写了库、但没人用它」
             * —— 正是这个 bug 的同一个病（数据对了，用的时候还是旧的）。
             */
            patched = save(patched, {
                bots: reconcileStageBots(patched, next.stages, patched.ownerId, { syncMembers: true }),
                updatedAt: now(),
            });

            /*
             * 让 bot 知道「我的定义换了」（用户 2026-12-06 选 room-event）。
             *
             * 走 `sayEvent`（quiet）：进所有人上下文、轮末并入 transcript，但不叫醒任何人 ——
             * 重跑由下面那个 `tick` 按正常流程发起，不能让「通知」变成第二次唤醒。
             */
            if (patched.roomId !== null) {
                const diff = describeStageDiff(oldIds, newIds);
                await deps.saySystemEvent?.(
                    patched.roomId,
                    `流程定义已更新：${specId} v${String(next.version)}${diff === '' ? '' : `（${diff}）`}` +
                        (moved ? `·当前阶段「${currentId ?? '?'}」已移除，退回「${targetId ?? '首段'}」重跑` : ''),
                );
            }

            /*
             * 重跑前先把「目标阶段及其之后」的执行记录作废。
             *
             * 为什么必须做（测试抓到的真 bug）：退到 `dev` 后若不作废，`dev` 那条 `passed`
             * 还在库里 —— `tick` 一看「当前阶段已通过」，立刻按 afterPass 推到下一阶段，
             * 用户看到的就是「点推送 → 直接跳到 done」，根本不会重跑。
             *
             * 与打回（`back`）同一个动作、同一份判据：**重做 = 旧结论作废**。
             */
            if (moved && targetId !== null) invalidateFrom(patched, targetId);

            // 阶段边界才重跑：正在跑的那一轮不打断，`tick` 自己会等它收尾
            if (moved) await tick(patched.id);
            return { ok: true, ...(targetId === null ? {} : { movedTo: targetId }) };
        },
    };
}

/**
 * 推送引发「退回重跑」时，这条 run 该不该被激活。
 *
 * 不该的两种都是人按下去的刹车，不能被一次推送盖掉：
 *   · `failed`            —— 失败，等人决定重试还是放弃；
 *   · `pending + manual`  —— 手动挡，等着人放行。
 * 其余（running / queued / pending 的其它原因）本来就在等继续，可以激活。
 */
function canBeLaunchedByPush(run: FlowRun): boolean {
    if (run.status === 'failed') return false;
    if (run.status === 'pending' && run.reason === 'manual') return false;
    return true;
}

/** 新旧阶段序列的差异，一句话（给事件消息用） */
function describeStageDiff(oldIds: readonly string[], newIds: readonly string[]): string {
    const added = newIds.filter((id) => !oldIds.includes(id));
    const removed = oldIds.filter((id) => !newIds.includes(id));
    const parts: string[] = [];
    if (added.length > 0) parts.push(`新增 ${added.join(' / ')}`);
    if (removed.length > 0) parts.push(`移除 ${removed.join(' / ')}`);
    if (parts.length === 0) parts.push('阶段未变，仅指令或顺序调整');
    return parts.join('，');
}
