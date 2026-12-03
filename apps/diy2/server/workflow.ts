// workflow.ts —— 工作流在 server 侧的宿主：建 room、发第一句、turn 结束接着发下一句。
//
// 规则全在 `@diy-agent/entity-runtime` 的 `workflow-engine`（纯函数、有集成测试）；
// 这里只做 IO 三件事：
//   1. 起一次运行：建 room（成员 = 各步骤 bot）+ 建实例 + 把第一句发给第一步的 bot；
//   2. 收一轮：某步骤 bot 说完 → 交给引擎判结论 → 按返回值发下一句；
//   3. 结束/卡住：发一条系统消息说清楚（不静默）。
//
// 为什么 room 是「独立 workflow room」（用户 2026-12-01 定的）：
//   · 任务 room 只留一张卡，步骤 bot 的过程不刷主对话；
//   · 每个步骤 bot 一条自己的 session（`bots` 表 1:1 约束），上下文不串味。

import type { Room, RoomActor, RoomMember, Store } from '@diy-agent/entity-runtime';
import {
    buildStepPrompt,
    goalFactsOf,
    listStepRuns,
    runPosition,
    saveStepRun,
    startRun,
    submitStepResult,
    type StepAction,
    type StepRun,
    type WorkflowRun,
    type WorkflowStep,
    leavesOf,
    scopesOf,
    type WorkItem,
} from '@diy-agent/entity-runtime';
import { snapshotOf } from './workflow-state';

/** buildUnitPrompt 需要的最小 store 面（goalFactsOf 只读 task/units） */
type WorkflowDepsStore = Parameters<typeof goalFactsOf>[0];

/**
 * 单元级调度推导（2026-12-02）：下一个该执行的「(单元, 节点)」，或 done / 等。
 *
 * 顺序是**串行**的：unit1.dev → unit1.review → unit2.dev → …（用户：先不管并行）。
 * - 某单元某节点没有执行记录 → 如果前一个节点已通过，就轮到它；
 * - 有 running / queued → 等（null）；
 * - 有 failed → 卡住（null，人来看）；
 * - verdict=reject → 该单元回第一个 unit 级节点（控制流，不是失败）。
 */
function nextUnitAction(
    units: readonly WorkItem[],
    unitNodes: readonly WorkflowStep[],
    stepRuns: readonly StepRun[],
): { kind: 'run'; unitId: string; nodeId: string } | { kind: 'done' } | null {
    for (const unit of units) {
        let prevPassed = true;
        for (const node of unitNodes) {
            const latest = [...stepRuns]
                .filter((stepRun) => stepRun.unitId === unit.id && stepRun.nodeId === node.id)
                .at(-1);
            if (latest === undefined) {
                return prevPassed ? { kind: 'run', unitId: unit.id, nodeId: node.id } : null;
            }
            // running = 在跑，等它；waiting = 等人审批（approval 能力），也要等
            // queued 是「待启动」（连续例时 failed → queued），要拾起来跑
            if (latest.status === 'running' || latest.status === 'waiting') return null;
            if (latest.status === 'failed') return null;
            const verdict = (latest.output?.value as { verdict?: string } | undefined)?.verdict;
            if (verdict === 'reject') {
                const first = unitNodes[0];
                if (first === undefined) return null;
                return { kind: 'run', unitId: unit.id, nodeId: first.id };
            }
            prevPassed = true;
        }
    }
    return { kind: 'done' };
}

/** 单元级/汇总节点的提示词（带单元信息；run 级 tail 节点传 undefined） */
function buildUnitPrompt(
    store: WorkflowDepsStore,
    run: WorkflowRun,
    step: WorkflowStep,
    unit: WorkItem | undefined,
): string {
    const goal = goalFactsOf(store, run.taskId, run.goalId, run.speech);
    const lines: string[] = [`目标：${goal.title}`, `验收口径：${goal.accept.trim() === '' ? '（没写）' : goal.accept}`];
    if (goal.needs.length > 0) {
        lines.push('', '这个目标下的需求：');
        for (const need of goal.needs) lines.push(`- ${need.title}`);
    }
    if (unit !== undefined) {
        lines.push('', `你负责的单元：${unit.id} ${unit.title}`, `单元指令：${unit.instruction}`);
    }
    lines.push('', `本步指令：${step.instruction}`);
    lines.push('', '**完成后必须调用 submit_step_result 工具**（verdict=pass/reject + reason）；不调用 = 这一步不算完成。');
    return lines.join('\n');
}

/** 宿主给 workflow 的最小依赖（都来自 app.ts 的现成能力） */
export interface WorkflowHostDeps {
    readonly store: Store;
    /** 建/取房间 actor（app.ts 的 `actorOf`） */
    readonly actorOf: (spec: Room) => RoomActor;
    /** 新实体 id */
    readonly newEntityId: () => string;
    /**
     * 以某个 bot 的身份发一条消息（app.ts 里就是 `actor.say`）。
     *
     * `meta` 是工作流元数据（父字段）：哪个工件、哪一步、哪次运行 —— 消息落库时带上，
     * 界面的「按工件展开那一轮」和「按 (工件, 节点) 统计」都靠它（2026-12-03）。
     */
    readonly sayAsBot: (
        roomId: string,
        botId: string,
        text: string,
        meta?: { runId: string; unitId?: string | null; nodeId?: string; stepRunId?: string },
    ) => Promise<void>;
    /** 发一条系统提示（不带 bot 身份；卡住/完成用它） */
    readonly saySystem: (roomId: string, text: string) => Promise<void>;
    /**
     * 以**人的身份**在房间里留一条（不叫醒任何 bot）。
     *
     * 用在启动时：斜杠命令 `/workflow/x 需求…` 之前只落在工作流自己的 room 里，
     * 发起房间里看不到人说了什么（2026-12-03 用户报）。这里把「那句话」原样留下。
     */
    readonly sayHuman: (roomId: string, text: string) => Promise<void>;
    /** 把当前步/轮次写回 room 的 data（导航与顶部顺序条只读它，不再多一次 RPC） */
    readonly updateRoomData: (roomId: string, data: Record<string, unknown>) => void;
    /**
     * 重建某个房间的内存 actor（成员变了才需要）。
     *
     * 为什么需要：actor 构造时把 `spec.members` 拷了一份快照 —— 老 run 的房间成员是
     * profile id（或干脆不对），`sayAsBot` 拿 step bot id 去成员里找就找不到，消息发不出去，
     * 表现就是「点继续没反应」。改完 room_members 必须让 actor 重新读一次。
     */
    readonly refreshRoom: (roomId: string) => void;
    /**
     * 这个房间现在有没有 bot 在跑一轮（app.ts 里是 `actor.busy()`）。
     *
     * 只给一处用：`status()` 判「run 是不是真卡住了」—— 有 bot 在跑就说明它在动，
     * 哪怕 run.updatedAt 很久没变（一轮 agent 可以跑很久）。
     */
    readonly isRoomBusy: (roomId: string) => boolean;
}

export interface StartWorkflowInput {
    readonly taskId: string;
    /** 绑定的目标（可省：2026-12-02 起工作流与目标解耦，用 speech 起） */
    readonly goalId?: string;
    /** 启动输入：一段人话（`/workflow/<模板> 给这三个文档写摘要`） */
    readonly speech?: string;
    readonly templateId?: string;
    /**
     * 发起房间（任务的 room）：启动成功后往这里发一张系统卡（提示进入工作流 + 导航地址）。
     * 不传 = 不通知（比如从测试脚本 / 别的入口起）。
     */
    readonly originRoomId?: string;
}

export interface StartWorkflowResult {
    readonly roomId: string;
    readonly runId: string;
    readonly stepId: string;
    readonly botId: string;
}

/** 工作流 room 的 `data` 形状（导航与界面都读它） */
export interface WorkflowRoomData {
    readonly title: string;
    readonly taskId: string;
    readonly goalId: string;
    readonly runId: string;
    readonly templateId: string;
}

export function workflowHost(deps: WorkflowHostDeps) {
    const { store } = deps;

    /**
     * 工作流 room 的成员：各步骤 bot + **任务自己的 bot（默认 owner）**。
     *
     * 任务 bot 从 2026-12-03 起也进这个房间（用户定）—— 它是这次运行所属任务的助手，
     * 在房间里就能读到全过程，人在任务房问「你那个工作流跑到哪了」它答得上来，
     * 也是「一个 bot 跨多个 room」的第一个真实用例。
     *
     * 它**不参与步骤推进**：推进只认 `stepBots` 里那几位（tick / submit_step_result 都按
     * stepBots 找 bot），它的消息只进 `ingest`（读得到、不叫醒别人），被 @ 时才应答。
     */
    function membersOfRun(taskId: string, stepBots: Record<string, string>): RoomMember[] {
        const bots = store.listBots();
        const rows: RoomMember[] = [];
        for (const botId of Object.values(stepBots)) {
            const bot = bots.find((item) => item.id === botId);
            if (bot === undefined) continue;
            rows.push({ botId: bot.id, profileId: bot.profileId });
        }
        const owner = bots.find((bot) => bot.domainType === 'task' && bot.domainId === taskId);
        if (owner !== undefined && !rows.some((row) => row.botId === owner.id)) {
            rows.push({ botId: owner.id, profileId: owner.profileId });
        }
        return rows;
    }

    /** 哪个房间的当前步 bot 已经用工具交了结局（turn 收尾时清） */
    const reported = new Map<string, string>();

    /** 逐项段的节点（split 之后、join 之前，join 自身除外） */
    function unitNodesOf(steps: readonly WorkflowStep[]): WorkflowStep[] {
        const scopes = scopesOf(steps);
        return steps.filter((_, index) => scopes[index] === 'item');
    }

    /** 在工件树里把某一项标成 dropped（人裁决「这个分支不要了」） */
    function markDropped(items: readonly WorkItem[], unitId: string): WorkItem[] {
        return items.map((item) => {
            if (item.id === unitId) return { ...item, dropped: true };
            if (item.children === undefined) return item;
            return { ...item, children: markDropped(item.children, unitId) };
        });
    }

    /** 收尾节点：整批段的节点（排除会拆的那个，它已经跑过） */
    function tailNodesOf(steps: readonly WorkflowStep[]): WorkflowStep[] {
        const scopes = scopesOf(steps);
        return steps.filter((step, index) => scopes[index] === 'batch' && step.abilities?.split !== true);
    }

    /**
     * 房间成员自愈（2026-12-02）：run 的 `stepBots` 才是真相，room_members 对不上就重写。
     *
     * 触发场景：实验期数据迁移 / 老 run 用的是 profile 当成员 —— 那时 `sayAsBot` 找不到
     * 步骤 bot（日志：`发不出去：bot-xxx-dev 不在房间`），工作流就永远卡在第一步。
     */
    function ensureMembers(run: WorkflowRun): void {
        if (run.roomId === null) return;
        const want = membersOfRun(run.taskId, run.stepBots);
        if (want.length === 0) return;
        const have = store.members()[run.roomId] ?? [];
        const same =
            have.length === want.length && want.every((member, index) => member.botId === have[index]?.botId);
        if (same) return;
        store.setMembers(run.roomId, want);
        deps.refreshRoom(run.roomId);
    }

    return {
        /**
         * 起一次运行。输入是**一段话语**（speech）或一个目标（goalId），两者至少给一个。
         *
         * 顺序有讲究：**先建实例（生 step bots）→ 再建 room（成员要用 step bots）→ 最后发第一句**。
         * 反过来会拿到空成员（`membersOfRun` 找不到 bot），room 一建就是没人应答的房间。
         */
        async start(input: StartWorkflowInput): Promise<StartWorkflowResult> {
            const task = store.taskOf(input.taskId);
            if (task === undefined) throw new Error(`任务不存在：${input.taskId}`);
            const goalId = input.goalId === undefined || input.goalId === '' ? null : input.goalId;
            const goal = goalId === null ? undefined : store.unitOf(input.taskId, goalId);
            if (goalId !== null && goal === undefined) throw new Error(`目标不存在：${goalId}`);
            const speech = (input.speech ?? '').trim();
            if (goalId === null && speech === '') throw new Error('工作流需要一个输入：goalId，或者一段描述（speech）');
            const templateId = input.templateId ?? 'dev-review';
            const template = store.workflowTemplateOf(templateId);
            if (template === undefined) throw new Error(`工作流模板不存在：${templateId}`);
            // 步骤 bot 的出生模板取任务自己的 bot：老任务 / 手工建的任务可能还没建，先幂等兑一个。
            // 不兑的话启动直接报「任务还没有自己的 bot」—— 这个错应该由宿主消化，不该推给人。
            store.ensureBot('task', input.taskId);

            // 复用判据 = **同一模板 + 同一段输入**（2026-12-03 修）。
            //
            // 之前只比 templateId：第二个不同的 input 会被静默丢进第一个 run（用户实测
            // 「两个命令只看到启动了一个」）。按「input 即工作项」的口径，不同 input 必须是
            // 不同的一次运行 —— 同 input 重复点（刷新 / 手抖）才复用。
            const running = store
                .listWorkflowRuns(input.taskId)
                .find(
                    (run) =>
                        run.templateId === templateId &&
                        (run.status === 'running' || run.status === 'paused') &&
                        (run.speech ?? '').trim() === speech,
                );
            if (running !== undefined && running.roomId !== null) {
                const position = runPosition(store, running.id);
                const stepId = running.cursor ?? '';
                const botId = running.stepBots[stepId] ?? '';
                return { roomId: running.roomId, runId: running.id, stepId, botId };
            }

            const roomId = deps.newEntityId();
            const action = startRun(store, {
                taskId: input.taskId,
                goalId,
                speech,
                templateId,
                roomId,
            });
            if (action.kind !== 'send') {
                throw new Error(
                    action.kind === 'stuck' ? `工作流起不来：${action.reason}` : '工作流起不来：没有第一步',
                );
            }
            const run = store.workflowRunOf(action.runId);
            if (run === undefined) throw new Error('实例刚建就找不到了（不该发生）');

            const spec: Room = {
                id: roomId,
                type: 'workflow',
                data: {
                    title: `${goal?.title ?? (speech.length > 40 ? `${speech.slice(0, 40)}…` : speech)} · ${template.name}`,
                    // 工作目录跟着任务走（`tasks.workspace`）：不传的话 room 的 cwd 是 undefined，
                    // 步骤 bot 手里只有 get_time —— 实测「dev 一次都没能动手，只能打回」(2026-12-01)。
                    ...(task.workspace === null || task.workspace === ''
                        ? {}
                        : { dir: task.workspace }),
                    taskId: input.taskId,
                    goalId,
                    speech,
                    runId: run.id,
                    templateId,
                    // 界面直接读这四个：步骤顺序、当前步、轮次、状态
                    steps: run.steps.map((step) => step.id),
                    stepBots: run.stepBots,
                    cursor: run.cursor,
                    round: run.round,
                    status: run.status,
                },
                members: membersOfRun(run.taskId, run.stepBots),
            };
            store.setMembers(roomId, spec.members);
            // 新房间是 active（复用旧 id 理论上不会发生，但脏数据里可能残留 paused / stopped 行）
            store.setRoomStatus(roomId, 'active');
            deps.actorOf(spec);
            // 在**发起房间**留两句：人说的那句话（原样）+ 一张能点进去的卡。
            // 只发卡不发话，聊天记录里就看不到「我让它干了什么」（2026-12-03 用户报）。
            if (input.originRoomId !== undefined && input.originRoomId !== '') {
                if (speech !== '') await deps.sayHuman(input.originRoomId, speech);
                await deps.saySystem(
                    input.originRoomId,
                    `已启动工作流「${String(spec.data['title'] ?? run.id)}」\n\n[打开工作流](/workflow/${run.id})`,
                );
            }
            /*
             * 第一步先落一条 running 的 StepRun —— **所有模板都落**（2026-12-03 起）。
             *
             * 原来只给「首节点是逐项节点」的模板落：单线模板（dev-review）一条记录都没有，
             * 于是工件卡片上的「详情」永远查不到东西（用户报「点详情也不弹出详情」），
             * 界面也没有「这一步给了什么、答了什么」的出处。
             * 写记录与发消息必须成对，中间不能有"正在跑但没记录"的窗口。
             */
            const rootUnit = leavesOf(run.items)[0];
            if (rootUnit !== undefined) {
                saveStepRun(store.db, {
                    id: `sr-${run.id}-${action.stepId}-${rootUnit.id}-${String(Date.now())}`,
                    runId: run.id,
                    nodeId: action.stepId,
                    unitId: rootUnit.id,
                    status: 'running',
                    input: action.prompt,
                });
            }
            await deps.sayAsBot(roomId, action.botId, action.prompt, {
                runId: run.id,
                nodeId: action.stepId,
                unitId: leavesOf(run.items)[0]?.id ?? null,
            });
            return { roomId, runId: run.id, stepId: action.stepId, botId: action.botId };
        },

        /**
         * 某一轮结束了：是当前步骤的 bot 说的，就判结论、发下一句。
         *
         * `turn.end` 只带 botId，正文自己从库里取（该 bot 在这个房间的最后一条 chat）——
         * 不依赖调用方传正文，避免「事件和正文对不上」这种时序坑。
         */
        /**
         * plan 节点的结局：拆分出的工作单元列表（`submit_units` 工具）。
         *
         * 写完 work_set（sealed）后立刻开始逐单元执行：第一个 unit 的第一个 unit 级节点。
         */
        async onUnitsReport(input: {
            roomId: string;
            units: { id: string; title: string; instruction: string }[];
        }): Promise<void> {
            const run = store.workflowRunByRoom(input.roomId);
            if (run === undefined || run.status !== 'running') return;
            const stepId = run.cursor;
            const step = stepId === null ? undefined : run.steps.find((item) => item.id === stepId);
            if (step === undefined || step.abilities?.split !== true) return;

            const saved = store.saveWorkflowRun({
                id: run.id,
                taskId: run.taskId,
                goalId: run.goalId,
                templateId: run.templateId,
                steps: run.steps,
                stepBots: run.stepBots,
                cursor: run.cursor,
                round: run.round,
                status: run.status,
                roomId: run.roomId,
                // 拆根项：根 w1 保留（变成父），plan 拆出来的挂成它的 children。
                // **子项 id 加根前缀**（w1 → w1.1/w1.2…）：plan 常常也把子项起名 w1/w2，
                // 与根同名时执行记录的 unitId 分不清是谁的（2026-12-03 实测）。
                items: (() => {
                    const root = run.items[0];
                    if (root === undefined) return input.units;
                    return [
                        {
                            ...root,
                            children: input.units.map((unit, index) => ({
                                ...unit,
                                id: `${root.id}.${String(index + 1)}`,
                            })),
                        },
                    ];
                })(),
                startedAt: run.startedAt,
                updatedAt: Date.now(),
            });
            await deps.saySystem(
                input.roomId,
                `已拆分出 ${String(input.units.length)} 个工作单元：${input.units.map((unit) => unit.title).join(' / ')}`,
            );
            await this.tick(saved.id);
        },

        /**
         * 单元级调度（2026-12-02）：一次只推进一步（串行队列，库里用「running」判据拦重复）。
         *
         * 顺序：unit1.dev → unit1.review → unit2.dev → … → 全部通过 → run 级 tail 节点。
         * 打回：该单元回到第一个 unit 级节点（reject 是控制流，不是失败）。
         */
        async tick(runId: string): Promise<void> {
            const run = store.workflowRunOf(runId);
            if (run === undefined || run.status !== 'running' || run.items.length === 0) return;
            if (run.roomId === null) return;
            ensureMembers(run);
            // 逐项段的节点由拆合推导（scopesOf）：split 之后、join 之前的节点每工件各跑一次。
            // 没有 split 的模板（dev-review）触发那句话本身就是唯一工件，所有节点都对它执行。
            const unitNodes = unitNodesOf(run.steps);
            if (unitNodes.length === 0) return;

            // 卡死的 running（进程重启 / turn 被打断后没人收尾）：超时判 failed，别让 tick 永远等它。
            // 5 分钟：一次 agent 调用（含工具循环）正常不超过这个量级，超了就是死了。
            const STALE_MS = 5 * 60 * 1000;
            const now = Date.now();
            for (const stepRun of listStepRuns(store.db, run.id)) {
                if (stepRun.status === 'running' && now - stepRun.updatedAt > STALE_MS) {
                    saveStepRun(store.db, {
                        id: stepRun.id,
                        runId: stepRun.runId,
                        nodeId: stepRun.nodeId,
                        unitId: stepRun.unitId,
                        status: 'failed',
                        attempts: [...stepRun.attempts, { at: now, reason: '超时（进程重启 / turn 中断）' }],
                        output: stepRun.output,
                    });
                }
            }

            // 同一 (单元, 节点) 只允许一条 running：continue / 重启 / 重复 tick 会留下多条，
            // 它们同时被 onStepReport 收尾就会互相覆盖（实测 00:03 同时 dev 和 review running）
            const stepRuns = (() => {
                const all = listStepRuns(store.db, run.id);
                const seen = new Set<string>();
                for (const stepRun of [...all].reverse()) {
                    if (stepRun.status !== 'running') continue;
                    const key = `${stepRun.unitId ?? ''}:${stepRun.nodeId}`;
                    if (!seen.has(key)) {
                        seen.add(key);
                        continue;
                    }
                    saveStepRun(store.db, {
                        id: stepRun.id,
                        runId: stepRun.runId,
                        nodeId: stepRun.nodeId,
                        unitId: stepRun.unitId,
                        status: 'failed',
                        attempts: [...stepRun.attempts, { at: now, reason: '重复的 running（已有一条在跑）' }],
                        output: stepRun.output,
                    });
                }
                return listStepRuns(store.db, run.id);
            })();
            const next = nextUnitAction(leavesOf(run.items), unitNodes, stepRuns);
            if (next === null) {
                // 有 failed 的执行没人处理 → 整次运行进 blocked（2026-12-03：卡住不是终态，
                // 等人裁决：重试 / 丢弃该项 / 取消）。没有 failed 就是「有东西在跑/在等审批」，不动。
                const failed = stepRuns.filter((stepRun) => stepRun.status === 'failed');
                if (failed.length > 0 && run.status === 'running') {
                    store.saveWorkflowRun({
                        id: run.id,
                        taskId: run.taskId,
                        goalId: run.goalId,
                        templateId: run.templateId,
                        steps: run.steps,
                        stepBots: run.stepBots,
                        cursor: run.cursor,
                        round: run.round,
                        status: 'blocked',
                        roomId: run.roomId,
                        startedAt: run.startedAt,
                        updatedAt: Date.now(),
                    });
                    if (run.roomId !== null) {
                        deps.updateRoomData(run.roomId, { status: 'blocked' });
                        await deps.saySystem(
                            run.roomId,
                            `工作流卡住：${failed
                                .map((stepRun) => `${stepRun.unitId ?? '—'} 的 ${stepRun.nodeId}`)
                                .join('、')} 执行失败。请在工作流页裁决（重试 / 丢弃该项 / 取消）。`,
                        );
                    }
                }
                return;
            }

            if (next.kind === 'done') {
                // 单元全部完成 → 按顺序跑 tail 节点（汇总等）；每个节点用它自己的 StepRun 防重。
                const tail = tailNodesOf(run.steps);
                for (const node of tail) {
                    const latest = [...stepRuns]
                        .filter((stepRun) => stepRun.nodeId === node.id && stepRun.unitId === null)
                        .at(-1);
                    if (latest === undefined) {
                        const botId = run.stepBots[node.id];
                        if (botId === undefined) return;
                        saveStepRun(store.db, {
                            id: `sr-${run.id}-${node.id}-${String(Date.now())}`,
                            runId: run.id,
                            nodeId: node.id,
                            unitId: null,
                            status: 'running',
                        });
                        await deps.sayAsBot(run.roomId, botId, buildUnitPrompt(store, run, node, undefined));
                        return;
                    }
                    if (latest.status === 'running' || latest.status === 'queued') return;
                    if (latest.status === 'failed') return;
                }
                // tail 全跑完 → 按用户口径「自动汇总再人审」停在人审，而不是直接 done
                const paused = store.saveWorkflowRun({
                    id: run.id,
                    taskId: run.taskId,
                    goalId: run.goalId,
                    templateId: run.templateId,
                    steps: run.steps,
                    stepBots: run.stepBots,
                    cursor: run.cursor,
                    round: run.round,
                    status: 'paused',
                    roomId: run.roomId,
                    startedAt: run.startedAt,
                    updatedAt: Date.now(),
                });
                deps.updateRoomData(run.roomId, {
                    status: paused.status,
                    cursor: paused.cursor,
                    round: paused.round,
                });
                await deps.saySystem(run.roomId, '汇总完成：等待人审（看完可继续 / 停止）。');
                return;
            }

            const unit = leavesOf(run.items).find((item) => item.id === next.unitId);
            const node = unitNodes.find((item) => item.id === next.nodeId);
            const botId = node === undefined ? undefined : run.stepBots[node.id];
            if (unit === undefined || node === undefined || botId === undefined) return;

            // 已有一条 queued（continue 把 failed 标记成待启动）就复用它，否则新建 ——
            // 不新建的理由：同一 (单元, 节点) 出现两条记录会让出口校验分不清该收尾哪条
            const existing = [...stepRuns]
                .reverse()
                .find((stepRun) => stepRun.unitId === unit.id && stepRun.nodeId === node.id);
            const stepRunId =
                existing?.status === 'queued' ? existing.id : `sr-${run.id}-${node.id}-${unit.id}-${String(Date.now())}`;
            const prompt = buildUnitPrompt(store, run, node, unit);
            saveStepRun(store.db, {
                id: stepRunId,
                runId: run.id,
                nodeId: node.id,
                unitId: unit.id,
                status: 'running',
                // prompt 快照：卡片的「这一轮给 bot 看了什么」直接读它，不用翻 room 消息
                input: prompt,
                ...(existing?.status === 'queued' ? { attempts: existing.attempts } : {}),
            });
            // cursor 跟上当前节点：界面的「当前步」与 room.data 都读它（unit 级下不动会一直停在 plan）
            if (run.cursor !== node.id) {
                const moved = store.saveWorkflowRun({
                    id: run.id,
                    taskId: run.taskId,
                    goalId: run.goalId,
                    templateId: run.templateId,
                    steps: run.steps,
                    stepBots: run.stepBots,
                    cursor: node.id,
                    round: run.round,
                    status: run.status,
                    roomId: run.roomId,
                    startedAt: run.startedAt,
                    updatedAt: Date.now(),
                });
                if (run.roomId !== null) deps.updateRoomData(run.roomId, { cursor: moved.cursor });
            }
            await deps.sayAsBot(run.roomId, botId, prompt, {
                runId: run.id,
                nodeId: node.id,
                unitId: unit.id,
                stepRunId,
            });
        },

        /**
         * 一步的结构化结局（`submit_step_result` 工具的调用）—— 引擎的唯一推进入口。
         *
         * 2026-12-01 用户裁决：一步的结局是**工具参数**，不是正文里的一句话。
         * 宿主不再解析文本、也不再替步骤 bot "@ 下一位"：工具一到，这里直接推进。
         */
        async onStepReport(input: {
            roomId: string;
            botId: string;
            verdict: 'pass' | 'reject';
            reason: string;
        }): Promise<void> {
            const run = store.workflowRunByRoom(input.roomId);
            if (run === undefined) return;
            // 暂停中仍然允许收尾当前这一步（2026-12-03 用户：「暂停应该是执行完当前步骤」）——
            // 否则那条执行记录永远挂在 running，界面上看着「还在跑」，重启后还会被判 failed。
            if (run.status !== 'running' && run.status !== 'paused') return;

            /*
             * 选路判据必须是「有没有**逐项节点**」，不是「有没有工作项」（2026-12-03 修）。
             *
             * 启动即建根项之后 `run.items.length > 0` 恒成立，于是单线模板（dev-review，
             * 没有 split）也被送到 unit 分支，在那里找不到 running stepRun → 静默 return。
             * 结果：run 永远 running、step_runs 为空、updated_at 停在启动那一刻
             * （用户实测 wf-mx7hq0e1kpmm 卡了 1.5 小时）。tick 一直用的是 unitNodesOf，
             * 两条路径的判据从这里开始对齐。
             */
            if (unitNodesOf(run.steps).length > 0) {
                const running = [...listStepRuns(store.db, run.id)]
                    .reverse()
                    .find((stepRun) => stepRun.status === 'running' && run.stepBots[stepRun.nodeId] === input.botId);
                if (running === undefined) return;
                // approval 能力：执行完了不直接推进，标 waiting 等人批（2026-12-03）
                const node = run.steps.find((step) => step.id === running.nodeId);
                const needsApproval = node?.abilities?.approval === true;
                saveStepRun(store.db, {
                    id: running.id,
                    runId: running.runId,
                    nodeId: running.nodeId,
                    unitId: running.unitId,
                    status: needsApproval ? 'waiting' : 'completed',
                    attempts: running.attempts,
                    output: { value: { verdict: input.verdict, reason: input.reason } },
                    finishedAt: needsApproval ? null : Date.now(),
                });
                if (needsApproval) {
                    await deps.saySystem(
                        input.roomId,
                        `等待审批：${running.unitId ?? ''} 的 ${running.nodeId} 已交付，请在工作流页批（通过 / 打回）。`,
                    );
                    return;
                }
                // 人点过暂停：这一步已经安全收尾，但不再派下一步 —— 这才是「暂停」该有的样子
                if (run.status !== 'running') {
                    await deps.saySystem(input.roomId, '已暂停：当前步骤已收尾，等你继续。');
                    return;
                }
                await this.tick(run.id);
                return;
            }

            const stepId = run.cursor;
            if (stepId === null) return;
            if (run.stepBots[stepId] !== input.botId) return; // 不是当前步的 bot：不算数
            reported.set(input.roomId, input.botId);
            // 收尾这一步的执行记录（2026-12-03：单线模板也有记录了，详情靠它出结论）
            const runningStep = [...listStepRuns(store.db, run.id)]
                .reverse()
                .find((stepRun) => stepRun.status === 'running' && run.stepBots[stepRun.nodeId] === input.botId);
            if (runningStep !== undefined) {
                saveStepRun(store.db, {
                    id: runningStep.id,
                    runId: runningStep.runId,
                    nodeId: runningStep.nodeId,
                    unitId: runningStep.unitId,
                    status: 'completed',
                    attempts: runningStep.attempts,
                    output: { value: { verdict: input.verdict, reason: input.reason } },
                    finishedAt: Date.now(),
                });
            }
            const action = submitStepResult(store, {
                runId: run.id,
                verdict: input.verdict,
                reason: input.reason,
            });
            await this.applyAction(input.roomId, action);
        },

        /**
         * 成员同步（对外的一扇小门，2026-12-03）：人在工作流 room 发言前先调它。
         *
         * 老 run 的成员是启动那会儿的快照（review 的 bot 可能还没建），
         * 而 `ensureMembers` 只在 tick 里跑 —— 旧路径的 run 一直不 tick，成员就永远缺人。
         * 发言是最可靠的同步点：人要看回执，名单必须是对的。
         */
        syncMembers(roomId: string): void {
            const run = store.workflowRunByRoom(roomId);
            if (run !== undefined) ensureMembers(run);
        },

        /** 推进后的统一收尾：写回 room.data + 按动作发下一句 / 收工 / 卡住 */
        async applyAction(roomId: string, action: StepAction): Promise<void> {
            const after = store.workflowRunByRoom(roomId);
            if (after !== undefined) {
                /*
                 * 每次推进都写一次 run（`updatedAt` 缺省 = 现在）。
                 *
                 * 不写的话 run.updated_at 永远停在启动那一刻 —— 界面「运行中」的胶囊与
                 * 「多久没动」的判断都失去依据（2026-12-03 用户报「未知状态」）。
                 */
                store.saveWorkflowRun({
                    id: after.id,
                    taskId: after.taskId,
                    goalId: after.goalId,
                    speech: after.speech,
                    templateId: after.templateId,
                    steps: after.steps,
                    stepBots: after.stepBots,
                    cursor: after.cursor,
                    round: after.round,
                    status: after.status,
                    roomId: after.roomId,
                    items: after.items,
                    startedAt: after.startedAt,
                });
                deps.updateRoomData(roomId, {
                    steps: after.steps.map((step) => step.id),
                    cursor: after.cursor,
                    round: after.round,
                    status: after.status,
                });
            }
            if (action.kind === 'send') {
                // 与 start 成对：派下一句就落一条 running 的执行记录（单线模板靠它出「详情」）
                const rootUnit = after === undefined ? undefined : leavesOf(after.items)[0];
                if (after !== undefined && rootUnit !== undefined) {
                    saveStepRun(store.db, {
                        id: `sr-${after.id}-${action.stepId}-${rootUnit.id}-${String(Date.now())}`,
                        runId: after.id,
                        nodeId: action.stepId,
                        unitId: rootUnit.id,
                        status: 'running',
                        input: action.prompt,
                    });
                }
                await deps.sayAsBot(roomId, action.botId, action.prompt, {
                    runId: action.runId,
                    nodeId: action.stepId,
                });
                return;
            }
            if (action.kind === 'done') {
                await deps.saySystem(roomId, '工作流完成：所有步骤都过了。');
                return;
            }
            await deps.saySystem(roomId, `工作流停住了：${action.reason}`);
        },

        async onTurnEnd(input: { roomId: string; botId: string; turnId: string; reasonType: string }): Promise<void> {
            const run = store.workflowRunByRoom(input.roomId);
            if (run === undefined) return;
            if (run.status !== 'running') return;

            /**
             * 单元级：这一轮属于哪个执行？**按「这个 bot 有没有 running 的执行记录」判断**，
             * 不看 cursor —— unit 级调度下 cursor 不跟着走，用 cursor 会把 dev 的 turn.end
             * 当成「不是当前步」直接忽略，那条执行记录就永远挂在 running（2026-12-03 实测卡死）。
             */
            if (unitNodesOf(run.steps).length > 0) {
                const running = [...listStepRuns(store.db, run.id)]
                    .reverse()
                    .find((stepRun) => stepRun.status === 'running' && run.stepBots[stepRun.nodeId] === input.botId);
                if (running === undefined) return; // 不是执行者（例如人插话触发的轮）
                // 已经用 submit_step_result 交过 → onStepReport 收尾过了
                if (reported.get(input.roomId) === input.botId) {
                    reported.delete(input.roomId);
                    return;
                }
                // 没交结论：这一轮白跑 —— 判 failed，整次运行进 blocked（等人：重试还是丢弃）
                saveStepRun(store.db, {
                    id: running.id,
                    runId: running.runId,
                    nodeId: running.nodeId,
                    unitId: running.unitId,
                    status: 'failed',
                    finishedAt: Date.now(),
                    attempts: [
                        ...running.attempts,
                        {
                            at: Date.now(),
                            reason:
                                input.reasonType === 'completed'
                                    ? '这一轮结束了，但没有调用 submit_step_result 交结论'
                                    : `这一轮没有正常结束（${input.reasonType}）`,
                        },
                    ],
                    output: running.output,
                });
                await deps.saySystem(
                    input.roomId,
                    `这一轮没有交结论（${input.reasonType === 'completed' ? '没调用 submit_step_result' : input.reasonType}）——` +
                        `${running.unitId ?? ''} 的 ${running.nodeId} 判失败，请在工作流页裁决（重试 / 丢弃）。`,
                );
                await this.tick(run.id);
                return;
            }

            const stepId = run.cursor;
            if (stepId === null) return;
            if (run.stepBots[stepId] !== input.botId) return; // 不是当前步的 bot（例如人插话触发的轮）

            // 这一轮已经用 `submit_step_result` 交了结局 → 引擎已推进，这里不再看正文
            if (reported.get(input.roomId) === input.botId) {
                reported.delete(input.roomId);
                return;
            }

            /** 停在原地等人：写回状态 + 在 room 里说清原因（不静默） */
            const pause = async (reason: string): Promise<void> => {
                // 这一轮没交结论：先把它那条执行记录判失败，别让它永远挂在 running
                const stale = [...listStepRuns(store.db, run.id)]
                    .reverse()
                    .find((stepRun) => stepRun.status === 'running' && run.stepBots[stepRun.nodeId] === input.botId);
                if (stale !== undefined) {
                    saveStepRun(store.db, {
                        id: stale.id,
                        runId: stale.runId,
                        nodeId: stale.nodeId,
                        unitId: stale.unitId,
                        status: 'failed',
                        attempts: [...stale.attempts, { at: Date.now(), reason }],
                        output: stale.output,
                        finishedAt: Date.now(),
                    });
                }
                const paused = store.saveWorkflowRun({
                    id: run.id,
                    taskId: run.taskId,
                    goalId: run.goalId,
                    templateId: run.templateId,
                    steps: run.steps,
                    stepBots: run.stepBots,
                    cursor: run.cursor,
                    round: run.round,
                    status: 'paused',
                    roomId: run.roomId,
                    startedAt: run.startedAt,
                    updatedAt: Date.now(),
                });
                deps.updateRoomData(input.roomId, {
                    steps: paused.steps.map((step) => step.id),
                    cursor: paused.cursor,
                    round: paused.round,
                    status: paused.status,
                });
                await deps.saySystem(input.roomId, `工作流暂停：${reason}`);
            };

            // 这一轮没正常收尾（模型没配 / 报错 / 卡死）：**不能把「没产出」当成结论**。
            if (input.reasonType !== 'completed') {
                await pause(`这一轮没有正常结束（${input.reasonType}）—— 检查模型配置或看看这轮报了什么`);
                return;
            }

            // 正常收尾但没调用 submit_step_result：这一步不算完成（2026-12-01 起唯一出口是工具）
            await pause(`这一轮没有调用 submit_step_result（没有结构化结论）—— 停下等人看一眼`);
        },

        /**
         * 继续一个暂停的实例：把当前步重新交给它的 bot。
         *
         * 不重跑已完成的步，也不新建实例 —— 就是把「停住的那一步」再发一遍。
         */
        async continueRun(runId: string): Promise<void> {
            const run = store.workflowRunOf(runId);
            if (run === undefined) throw new Error(`实例不存在：${runId}`);
            if (run.status !== 'paused') throw new Error(`实例当前是 ${run.status}，只有 paused 能继续`);
            if (run.roomId === null) throw new Error('实例没有 room');
            // 继续 = 这个房间可以自己动了（重启续跑也恢复正常）
            store.setRoomStatus(run.roomId, 'active');
            ensureMembers(run);

            /*
             * 单元级：把 failed 的执行记录丢掉（重来一次），置 running 后重新 tick。
             *
             * 判据和 onStepReport / onTurnEnd 一样是「有没有**逐项节点**」，不是「有没有工作项」
             * —— 后者恒真（启动即建根项），单线模板（dev-review）点「继续」会被送进 tick，
             * 而 tick 对没有逐项节点的模板直接返回：状态翻成 running、什么也不发生，
             * 15 分钟后看门狗再把它判回 paused（用户实测「点了继续，啥也没发生」）。
             */
            if (unitNodesOf(run.steps).length > 0) {
                for (const stepRun of listStepRuns(store.db, run.id)) {
                    if (stepRun.status === 'failed') {
                        saveStepRun(store.db, {
                            id: stepRun.id,
                            runId: stepRun.runId,
                            nodeId: stepRun.nodeId,
                            unitId: stepRun.unitId,
                            status: 'queued',
                            attempts: stepRun.attempts,
                            output: null,
                        });
                    }
                }
                store.saveWorkflowRun({
                    id: run.id,
                    taskId: run.taskId,
                    goalId: run.goalId,
                    templateId: run.templateId,
                    steps: run.steps,
                    stepBots: run.stepBots,
                    cursor: run.cursor,
                    round: run.round,
                    status: 'running',
                    roomId: run.roomId,
                    startedAt: run.startedAt,
                    updatedAt: Date.now(),
                });
                await this.tick(run.id);
                return;
            }

            const stepId = run.cursor;
            if (stepId === null) throw new Error('实例没有当前步骤');
            const botId = run.stepBots[stepId];
            if (botId === undefined) throw new Error(`步骤 ${stepId} 没有对应的 bot`);
            // **轮次归零**：暂停多半是因为撞了熔断（round=20），不清零的话一点继续就立刻又停。
            // 人点「继续」= 我接手了，重新给 N 轮机会。
            const saved = store.saveWorkflowRun({
                id: run.id,
                taskId: run.taskId,
                goalId: run.goalId,
                templateId: run.templateId,
                steps: run.steps,
                stepBots: run.stepBots,
                cursor: run.cursor,
                round: 0,
                status: 'running',
                roomId: run.roomId,
                startedAt: run.startedAt,
                updatedAt: Date.now(),
            });
            deps.updateRoomData(run.roomId, {
                steps: saved.steps.map((step) => step.id),
                cursor: saved.cursor,
                round: saved.round,
                status: saved.status,
            });
            const goal = goalFactsOf(store, run.taskId, run.goalId, run.speech);
            const step = saved.steps.find((item) => item.id === stepId);
            if (step === undefined) throw new Error(`步骤不存在：${stepId}`);
            const index = saved.steps.findIndex((item) => item.id === stepId);
            const prompt = buildStepPrompt({ step, index, total: saved.steps.length, goal });
            // 与 start / applyAction 同一口径：派活就落一条 running 的执行记录
            const rootUnit = leavesOf(saved.items)[0];
            if (rootUnit !== undefined) {
                saveStepRun(store.db, {
                    id: `sr-${saved.id}-${stepId}-${rootUnit.id}-${String(Date.now())}`,
                    runId: saved.id,
                    nodeId: stepId,
                    unitId: rootUnit.id,
                    status: 'running',
                    input: prompt,
                });
            }
            await deps.sayAsBot(run.roomId, botId, prompt);
        },

        /**
         * 暂停：running → paused。
         *
         * 不打断正在跑的那一轮（turn 内部打不断，见 2026-11-30 的设计）：置 paused 后，
         * 那一轮的 `turn.end` 会看到状态不是 running，直接不推进 —— 效果就是「本轮跑完就停」。
         */
        async pauseRun(runId: string): Promise<void> {
            const run = store.workflowRunOf(runId);
            if (run === undefined) throw new Error(`实例不存在：${runId}`);
            if (run.status !== 'running') return;
            const saved = store.saveWorkflowRun({
                id: run.id,
                taskId: run.taskId,
                goalId: run.goalId,
                templateId: run.templateId,
                steps: run.steps,
                stepBots: run.stepBots,
                cursor: run.cursor,
                round: run.round,
                status: 'paused',
                roomId: run.roomId,
                startedAt: run.startedAt,
                updatedAt: Date.now(),
            });
            if (run.roomId !== null) {
                // room 自己的生命周期（2026-12-03）：暂停 = 这个房间别自己动。
                // 重启续跑由 room 层按它甄别（见 entity-runtime 的 recover），
                // 工作流这一层只负责「把房间设成 paused」。
                store.setRoomStatus(run.roomId, 'paused');
                deps.updateRoomData(run.roomId, {
                    steps: saved.steps.map((step) => step.id),
                    cursor: saved.cursor,
                    round: saved.round,
                    status: saved.status,
                });
                await deps.saySystem(
                    run.roomId,
                    '已暂停：当前这一步会跑完并收尾，之后不再往下走（随时可继续）。',
                );
            }
        },

        /**
         * 审批一个 waiting 的执行（approval 能力的节点跑完后停在这里）。
         *
         * 通过 → 标 done(verdict=pass) 并继续推进；打回 → 标 done(verdict=reject)，
         * 调度把该工件退回上一个逐项节点（nextUnitAction 里那条 reject 规则）。
         */
        async approve(input: {
            runId: string;
            stepRunId: string;
            verdict: 'pass' | 'reject';
            reason?: string;
        }): Promise<void> {
            const run = store.workflowRunOf(input.runId);
            if (run === undefined) throw new Error(`实例不存在：${input.runId}`);
            const stepRun = listStepRuns(store.db, run.id).find((item) => item.id === input.stepRunId);
            if (stepRun === undefined) throw new Error(`执行记录不存在：${input.stepRunId}`);
            if (stepRun.status !== 'waiting') throw new Error(`这条执行不在等审批（当前 ${stepRun.status}）`);
            saveStepRun(store.db, {
                id: stepRun.id,
                runId: stepRun.runId,
                nodeId: stepRun.nodeId,
                unitId: stepRun.unitId,
                status: 'completed',
                attempts: stepRun.attempts,
                output: {
                    value: {
                        ...(stepRun.output?.value as Record<string, unknown> | undefined),
                        verdict: input.verdict,
                        approved: true,
                        ...(input.reason === undefined ? {} : { reason: input.reason }),
                    },
                },
            });
            if (run.roomId !== null) {
                await deps.saySystem(
                    run.roomId,
                    `审批${input.verdict === 'pass' ? '通过' : '打回'}：${stepRun.unitId ?? ''} 的 ${stepRun.nodeId}${input.reason === undefined ? '' : `（${input.reason}）`}`,
                );
            }
            await this.tick(run.id);
        },

        /**
         * 批量审批：把当前所有 waiting 的执行一次性批掉（2026-12-03 用户定：
         * 同一 split 段内的审批合并成一张卡，人不会一次读 N 张）。
         *
         * 为什么一次 tick 而不是逐个 approve：逐个会在中间状态派活（第一个批完就推进），
         * 后面的审批对象已经被跳过，人点了个寂寞。
         */
        async approveBatch(input: { runId: string; verdict: 'pass' | 'reject'; reason?: string }): Promise<number> {
            const run = store.workflowRunOf(input.runId);
            if (run === undefined) throw new Error(`实例不存在：${input.runId}`);
            const waiting = listStepRuns(store.db, run.id).filter((stepRun) => stepRun.status === 'waiting');
            if (waiting.length === 0) return 0;
            for (const stepRun of waiting) {
                saveStepRun(store.db, {
                    id: stepRun.id,
                    runId: stepRun.runId,
                    nodeId: stepRun.nodeId,
                    unitId: stepRun.unitId,
                    status: 'completed',
                    attempts: stepRun.attempts,
                    output: {
                        value: {
                            ...(stepRun.output?.value as Record<string, unknown> | undefined),
                            verdict: input.verdict,
                            approved: true,
                            ...(input.reason === undefined ? {} : { reason: input.reason }),
                        },
                    },
                });
            }
            if (run.roomId !== null) {
                await deps.saySystem(
                    run.roomId,
                    `审批${input.verdict === 'pass' ? '通过' : '打回'} ${String(waiting.length)} 项${input.reason === undefined ? '' : `（${input.reason}）`}`,
                );
            }
            await this.tick(run.id);
            return waiting.length;
        },

        /**
         * 裁决卡住的工作项（2026-12-03）：重试 或 丢弃该项。
         *
         * 丢弃 ≠ 删除：工件留在树里标 `dropped`（记录与清理依据都还在），调度跳过它继续做其余的。
         */
        async resolveBlocked(input: {
            runId: string;
            unitId: string;
            action: 'retry' | 'drop';
        }): Promise<void> {
            const run = store.workflowRunOf(input.runId);
            if (run === undefined) throw new Error(`实例不存在：${input.runId}`);
            const stepRuns = listStepRuns(store.db, run.id);
            const failed = stepRuns.filter((stepRun) => stepRun.unitId === input.unitId && stepRun.status === 'failed');
            if (failed.length === 0) throw new Error(`工作项 ${input.unitId} 没有失败的执行记录`);

            if (input.action === 'retry') {
                for (const stepRun of failed) {
                    saveStepRun(store.db, {
                        id: stepRun.id,
                        runId: stepRun.runId,
                        nodeId: stepRun.nodeId,
                        unitId: stepRun.unitId,
                        status: 'queued',
                        attempts: stepRun.attempts,
                        output: null,
                    });
                }
            } else {
                for (const stepRun of failed) {
                    saveStepRun(store.db, {
                        id: stepRun.id,
                        runId: stepRun.runId,
                        nodeId: stepRun.nodeId,
                        unitId: stepRun.unitId,
                        status: 'completed',
                        attempts: stepRun.attempts,
                        output: { value: { verdict: 'reject', dropped: true, reason: '人裁决：丢弃该项' } },
                    });
                }
            }
            const items =
                input.action === 'drop' ? markDropped(run.items, input.unitId) : run.items;
            const saved = store.saveWorkflowRun({
                id: run.id,
                taskId: run.taskId,
                goalId: run.goalId,
                templateId: run.templateId,
                steps: run.steps,
                stepBots: run.stepBots,
                cursor: run.cursor,
                round: run.round,
                status: 'running',
                roomId: run.roomId,
                items,
                startedAt: run.startedAt,
                updatedAt: Date.now(),
            });
            if (run.roomId !== null) {
                deps.updateRoomData(run.roomId, { status: saved.status });
                await deps.saySystem(
                    run.roomId,
                    input.action === 'retry' ? `重试 ${input.unitId}` : `丢弃 ${input.unitId}（继续做其余的）`,
                );
            }
            await this.tick(run.id);
        },

        /** 停止：置 aborted（已完成的部分保留；再启动是另一次运行） */
        async stopRun(runId: string): Promise<void> {
            const run = store.workflowRunOf(runId);
            if (run === undefined) throw new Error(`实例不存在：${runId}`);
            if (run.status === 'completed' || run.status === 'cancelled') return;
            const saved = store.saveWorkflowRun({
                id: run.id,
                taskId: run.taskId,
                goalId: run.goalId,
                templateId: run.templateId,
                steps: run.steps,
                stepBots: run.stepBots,
                cursor: run.cursor,
                round: run.round,
                status: 'cancelled',
                roomId: run.roomId,
                startedAt: run.startedAt,
                updatedAt: Date.now(),
            });
            if (run.roomId !== null) {
                // 停止 = 这个房间别再自己跑（重启也不续跑）
                store.setRoomStatus(run.roomId, 'stopped');
                deps.updateRoomData(run.roomId, {
                    steps: saved.steps.map((step) => step.id),
                    cursor: saved.cursor,
                    round: saved.round,
                    status: saved.status,
                });
                await deps.saySystem(run.roomId, '工作流已停止（已完成的步保留）。');
            }
        },

        /**
         * 导航用：这个任务下的实例。
         *
         * 2026-12-03 补了卡片要的几样（用户：任务左栏要有「工作流」tab，列卡片）：
         * 内容标题（根工件 / 启动那句话）、到第几步、工作项数、时间。
         * 不带 stepRuns —— 那是 `status` 的事，列表每 5 秒轮询不该把几十条执行记录拖下来。
         */
        list(taskId: string) {
            return store.listWorkflowRuns(taskId).map((run) => {
                const position = runPosition(store, run.id);
                const root = run.items[0];
                return {
                    runId: run.id,
                    roomId: run.roomId,
                    goalId: run.goalId,
                    templateId: run.templateId,
                    status: run.status,
                    cursor: run.cursor,
                    round: run.round,
                    steps: run.steps.map((step) => step.id),
                    index: position?.index ?? -1,
                    /** 这张卡片说的是哪件事（根工件标题；没有就退回启动那句话） */
                    title: (root?.title ?? run.speech ?? '').trim(),
                    /** 叶子工件数（plan 拆过之后 > 1） */
                    total: leavesOf(run.items).length,
                    startedAt: run.startedAt,
                    updatedAt: run.updatedAt,
                };
            });
        },

        /** 一个实例的当前状态（界面顶部的顺序条读它） */
        async status(runId: string) {
            let run = store.workflowRunOf(runId);
            if (run === undefined) return null;

            /**
             * 懒清理（2026-12-03）：界面每 3 秒轮询一次 —— 顺便把「超时的 running」判死并触发 tick。
             *
             * 为什么不在定时器里做：进程重启 / turn 中断之后没有任何事件会再触发 tick，
             * 那条执行记录就永远挂在 running（界面「卡住」，用户只能手动停止）。
             * 人在看的时候顺手修，是最便宜的挂点。
             */
            if (run.status === 'running') {
                const stale = listStepRuns(store.db, run.id).filter(
                    (stepRun) => stepRun.status === 'running' && Date.now() - stepRun.updatedAt > 5 * 60 * 1000,
                );
                if (stale.length > 0) {
                    for (const stepRun of stale) {
                        saveStepRun(store.db, {
                            id: stepRun.id,
                            runId: stepRun.runId,
                            nodeId: stepRun.nodeId,
                            unitId: stepRun.unitId,
                            status: 'failed',
                            finishedAt: Date.now(),
                            attempts: [...stepRun.attempts, { at: Date.now(), reason: '超时（5 分钟没有收尾）' }],
                            output: stepRun.output,
                        });
                    }
                    void this.tick(run.id).catch(() => undefined);
                }
            }

            /*
             * run 级的「卡住」判据（2026-12-03 用户：「当前任务状态又处于一个未知状态」）。
             *
             * 上面那一段只管**有 stepRun** 的 run。单线模板（dev-review）和早期 room 驱动的
             * 老 run 一条 stepRun 都没有，于是它们可以「运行中」挂一整天，界面上看不出任何异常 ——
             * 这正是用户看到的那种「未知状态」。
             *
             * 判据：running + 没有 bot 在这一间房里跑 + 最后活动（run 与任何 stepRun 的
             * 更新时刻）超过 15 分钟 → 判 paused 并说清。为什么是 paused 不是 failed：
             * 它没有失败，只是没人推动；点「继续」还能接着走。
             */
            const STALL_MS = 15 * 60 * 1000;
            if (run.status === 'running' && run.roomId !== null && !deps.isRoomBusy(run.roomId)) {
                const stepRunsNow = listStepRuns(store.db, run.id);
                const lastActive = Math.max(run.updatedAt, ...stepRunsNow.map((item) => item.updatedAt));
                if (Date.now() - lastActive > STALL_MS) {
                    const minutes = Math.round((Date.now() - lastActive) / 60000);
                    const roomId = run.roomId;
                    run = store.saveWorkflowRun({
                        id: run.id,
                        taskId: run.taskId,
                        goalId: run.goalId,
                        speech: run.speech,
                        templateId: run.templateId,
                        steps: run.steps,
                        stepBots: run.stepBots,
                        cursor: run.cursor,
                        round: run.round,
                        status: 'paused',
                        roomId: run.roomId,
                        items: run.items,
                        startedAt: run.startedAt,
                    });
                    // 看门狗判卡住 = 让房间也停下来，免得重启时又把它投起来
                    store.setRoomStatus(roomId, 'paused');
                    deps.updateRoomData(roomId, { status: run.status });
                    await deps
                        .saySystem(
                            roomId,
                            `工作流卡住：${String(minutes)} 分钟没有任何活动，已暂停 —— 看一眼会话，然后点「继续」。`,
                        )
                        .catch(() => undefined);
                }
            }
            const position = runPosition(store, runId);
            const stepRuns = listStepRuns(store.db, runId).map((stepRun) => ({
                id: stepRun.id,
                nodeId: stepRun.nodeId,
                unitId: stepRun.unitId,
                status: stepRun.status,
                output: stepRun.output,
                attempts: stepRun.attempts,
                input: stepRun.input,
                finishedAt: stepRun.finishedAt,
                createdAt: stepRun.startedAt,
                updatedAt: stepRun.updatedAt,
            }));
            /*
             * 派生好的快照（2026-12-03 用户：状态只由 server 管，UI 不派生）。
             *
             * 卡片状态 / 横幅 / 当前步全部从 `snapshotOf` 出来 —— 界面不再 import 任何
             * filter 规则（之前「卡住」横幅与卡片各判一份，两条结论打架）。
             */
            const snapshot = snapshotOf({
                status: run.status,
                steps: run.steps.map((step) => step.id),
                scopes: scopesOf(run.steps),
                items: run.items,
                stepRuns,
            });
            return {
                runId: run.id,
                roomId: run.roomId,
                status: run.status,
                snapshot,
                cursor: run.cursor,
                round: run.round,
                steps: run.steps.map((step) => step.id),
                // 配置抽屉：步骤定义（instruction / abilities）—— 快照，改模板不影响本次运行
                stepDefs: run.steps,
                // 每步处在「整批」还是「逐项」段（由拆合推导）—— UI 靠它决定「还没开始的工件」画在哪栏
                scopes: scopesOf(run.steps),
                templateId: run.templateId,
                index: position?.index ?? -1,
                // 盒流页要的两个真相源（2026-12-02）：拆出来的单元 + 每个单元的执行记录
                items: run.items,
                stepRuns,
            };
        },
    };
}

export type WorkflowHost = ReturnType<typeof workflowHost>;
export type { WorkflowRoomData as WorkflowRoomDataShape };
