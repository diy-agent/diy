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
    DEFAULT_MAX_ROUNDS,
    goalFactsOf,
    itemsOf,
    listStepRuns,
    runPosition,
    saveStepRun,
    startRun,
    type StepRun,
    type WorkflowBrief,
    type WorkflowRun,
    type WorkflowStep,
    type WorkItem,
} from '@diy-agent/entity-runtime';
import { snapshotOf } from './workflow-state';

/** 需求边界规范化：id/title/accept 必填非空、id 唯一（结构化启动的第一道闸） */
function normalizeBrief(input: {
    readonly objective: string;
    readonly requirements: readonly { readonly id: string; readonly title: string; readonly accept: string }[];
}): { objective: string; requirements: { id: string; title: string; accept: string }[] } {
    const objective = input.objective.trim();
    if (objective === '') throw new Error('需求边界缺「目的」（objective）');
    const seen = new Set<string>();
    const requirements = input.requirements.map((need) => {
        const id = need.id.trim();
        const title = need.title.trim();
        const accept = need.accept.trim();
        if (id === '' || title === '' || accept === '') throw new Error('每条需求都要有 id / title / accept（验收条件）');
        if (seen.has(id)) throw new Error(`需求 id 重复：${id}`);
        seen.add(id);
        return { id, title, accept };
    });
    if (requirements.length === 0) throw new Error('需求边界至少要有 1 条需求');
    return { objective, requirements };
}

/** buildUnitPrompt 需要的最小 store 面（goalFactsOf 只读 task/units） */
type WorkflowDepsStore = Parameters<typeof goalFactsOf>[0];

/**
 * 调度推导（2026-12-04 简化后）：下一个该执行的「(工作项, 节点)」，或 done / 等。
 *
 * 模型只有一张平铺的表：**每个工作项按顺序走完模板的每个节点**（串行，先不管并行）。
 * - 某工作项某节点没有执行记录 → 前面都通过了就轮到它；
 * - 有 running / waiting → 等（null）；
 * - 有 failed → 卡住（null，人来看）；
 * - verdict=reject → 该工作项回第一个节点（控制流，不是失败）。
 *
 * 不再有「整批段 / 逐项段」两分：所有节点都对每个工作项执行一次。
 */
function nextUnitAction(
    units: readonly WorkItem[],
    steps: readonly WorkflowStep[],
    stepRuns: readonly StepRun[],
): { kind: 'run'; unitId: string; nodeId: string } | { kind: 'done' } | null {
    for (const unit of units) {
        if (unit.dropped === true) continue;
        for (const node of steps) {
            const latest = [...stepRuns]
                .filter((stepRun) => stepRun.unitId === unit.id && stepRun.nodeId === node.id)
                .at(-1);
            if (latest === undefined) return { kind: 'run', unitId: unit.id, nodeId: node.id };
            // queued = 待启动（人裁决重试 / 继续把它重置了），要拾起来跑
            if (latest.status === 'queued') return { kind: 'run', unitId: unit.id, nodeId: node.id };
            // running = 在跑，等它；waiting = 等人审批（approval 能力），也要等
            if (latest.status === 'running' || latest.status === 'waiting') return null;
            if (latest.status === 'failed') return null;
            const verdict = (latest.output?.value as { verdict?: string } | undefined)?.verdict;
            if (verdict === 'reject') {
                const first = steps[0];
                if (first === undefined) return null;
                // 已经打回到第一步、且第一步这一轮也跑完了（reject 的仍是它）→ 别无限原地转
                if (first.id === node.id) return null;
                return { kind: 'run', unitId: unit.id, nodeId: first.id };
            }
            // pass（含 dropped / 人裁决丢弃）→ 看下一个节点
        }
    }
    return { kind: 'done' };
}

/** 这个工作项在模板每个节点上都 pass 了吗（需求 met 的判据） */
function unitMetOf(run: WorkflowRun, unitId: string, stepRuns: readonly StepRun[]): boolean {
    return run.steps.every((step) => {
        const latest = [...stepRuns]
            .filter((stepRun) => stepRun.unitId === unitId && stepRun.nodeId === step.id)
            .at(-1);
        if (latest === undefined || latest.status !== 'completed') return false;
        return (latest.output?.value as { verdict?: string } | undefined)?.verdict === 'pass';
    });
}

/** 单元级/汇总节点的提示词（带单元信息；run 级 tail 节点传 undefined） */
function buildUnitPrompt(
    store: WorkflowDepsStore,
    run: WorkflowRun,
    step: WorkflowStep,
    unit: WorkItem | undefined,
): string {
    const goal = goalFactsOf(store, run.taskId, run.goalId, run.speech);
    // 需求批次（2026-12-04）：有 brief 就用它当目标与需求来源，账本只在老 run 上兜底
    const objective = run.brief?.objective ?? goal.title;
    const lines: string[] = [`目标：${objective}`];
    if (run.brief === null) {
        lines.push(`验收口径：${goal.accept.trim() === '' ? '（没写）' : goal.accept}`);
        if (goal.needs.length > 0) {
            lines.push('', '这个目标下的需求：');
            for (const need of goal.needs) lines.push(`- ${need.title}`);
        }
    }
    if (unit !== undefined) {
        lines.push('', `你负责的工作项：${unit.id} ${unit.title}`, `工作项指令：${unit.instruction}`);
        // 这个工作项服务哪几条需求 —— 评审与验收都对照它们
        const covered = (run.brief?.requirements ?? []).filter((need) => (unit.covers ?? []).includes(need.id));
        if (covered.length > 0) {
            lines.push('', '这个工作项要满足的需求（评审、验收都对照它们）：');
            for (const need of covered) lines.push(`- ${need.id} ${need.title}（验收：${need.accept}）`);
        }
    }
    lines.push('', `本步指令：${step.instruction}`);
    lines.push(
        '',
        '**完成后必须调用 submit_step_result 工具**（verdict=pass/reject + reason）；不调用 = 这一步不算完成。',
    );
    if (run.brief !== null) {
        lines.push('打回时 reason 说清是哪条需求的验收条件没满足（带需求编号）。');
    }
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
        meta?: {
            runId: string;
            unitId?: string | null;
            nodeId?: string;
            stepRunId?: string;
        },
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
    /** 启动输入：一段人话（多行 = 多个工作项；`/workflow/<模板> 甲\n乙`） */
    readonly speech?: string;
    /** 显式给的工作项（字符串 = 标题即指令；对象 = 标题/指令分开）；优先于 speech 拆行 */
    readonly units?: readonly (
        | string
        | { readonly title: string; readonly instruction: string; readonly covers?: readonly string[] }
    )[];
    /** 短标题（工作流列表展示用）；不传 = 从 speech 第一行截 20 字 */
    readonly title?: string;
    /**
     * 需求边界（目的 + 需求清单，2026-12-04 需求批次模型）。
     * 给了它就是「结构化启动」：每条需求必须有工作项 covers，否则直接拒。
     */
    readonly brief?: { readonly objective: string; readonly requirements: readonly { readonly id: string; readonly title: string; readonly accept: string }[] };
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

    /**
     * run 的**唯一写入口**（2026-12-03 用户：actor 模式唯一管理；u69）。
     *
     * 为什么必须有它：`saveWorkflowRun` 的缺省值是**覆盖**语义 —— 不传 `status` 就是
     * running、不传 `cursor` 就是 null、不传 `round` 就是 0。以前 12 处调用各自手写
     * 全字段清单，漏一个就把 paused 的 run 悄悄写回 running（「状态莫名回退」的一类来源）。
     *
     * 现在调用方只说「要改什么」，其余从现有 run 带过来；字段清单只在这一处维护。
     */
    function updateRun(
        run: WorkflowRun,
        patch: Partial<Pick<WorkflowRun, 'status' | 'cursor' | 'round' | 'stepBots' | 'items'>>,
    ): WorkflowRun {
        return store.saveWorkflowRun({
            id: run.id,
            taskId: run.taskId,
            goalId: run.goalId,
            speech: run.speech,
            templateId: run.templateId,
            steps: run.steps,
            stepBots: patch.stepBots ?? run.stepBots,
            cursor: patch.cursor === undefined ? run.cursor : patch.cursor,
            round: patch.round ?? run.round,
            status: patch.status ?? run.status,
            roomId: run.roomId,
            ...(patch.items === undefined ? {} : { items: patch.items }),
            startedAt: run.startedAt,
        });
    }

    async function tick(runId: string): Promise<void> {
        const run = store.workflowRunOf(runId);
        if (run === undefined || run.status !== 'running' || run.items.length === 0) return;
        if (run.roomId === null) return;
        ensureMembers(run);

        // 卡死的 running（进程重启 / turn 被打断后没人收尾）：超时判 failed，别让 tick 永远等它。
        //
        // **房间里还有 bot 在跑就不算死**（2026-12-04 修）：一轮真实工作（改代码 + 工具循环）
        // 经常超过 5 分钟，之前只看 stepRun.updatedAt（启动那一刻）就把长轮判死 ——
        // 实测两次 run 都是「dev 跑得好好的，第 5 分钟被 tick 判失败」。
        // 判据改成「超时 + 房间不 busy」；busy 时顺手续命（更新 updatedAt），
        // 这样它一空下来，超时从**最后活动时刻**起算，而不是从启动时刻。
        const STALE_MS = 5 * 60 * 1000;
        const now = Date.now();
        const roomBusy = deps.isRoomBusy(run.roomId);
        for (const stepRun of listStepRuns(store.db, run.id)) {
            if (stepRun.status !== 'running' || now - stepRun.updatedAt <= STALE_MS) continue;
            if (roomBusy) {
                // 续命：同一个 running 记录重写一次（updated_at = 现在），不产生新记录
                saveStepRun(store.db, {
                    id: stepRun.id,
                    runId: stepRun.runId,
                    nodeId: stepRun.nodeId,
                    unitId: stepRun.unitId,
                    status: 'running',
                    attempts: stepRun.attempts,
                    output: stepRun.output,
                });
                continue;
            }
            saveStepRun(store.db, {
                id: stepRun.id,
                runId: stepRun.runId,
                nodeId: stepRun.nodeId,
                unitId: stepRun.unitId,
                status: 'failed',
                attempts: [...stepRun.attempts, { at: now, reason: '超时（5 分钟没有任何活动，房间也不在跑）' }],
                output: stepRun.output,
            });
        }

        // 同一 (工作项, 节点) 只允许一条 running：continue / 重启 / 重复 tick 会留下多条，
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

        const next = nextUnitAction(run.items, run.steps, stepRuns);
        if (next === null) {
            // 有 failed 的执行没人处理 → 整次运行进 blocked（卡住不是终态，等人裁决：重试 / 丢弃 / 取消）。
            // 没有 failed 就是「有东西在跑 / 在等审批」，不动。
            const failed = stepRuns.filter((stepRun) => stepRun.status === 'failed');
            if (failed.length > 0 && run.status === 'running') {
                updateRun(run, { status: 'blocked' });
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
            /*
             * 所有工作项的所有节点都过了 —— 但**验收对象是需求**（2026-12-04 需求批次模型）：
             *   · 有需求边界（brief）→ 检查每条需求是否被满足；全 met → `awaiting`（待人验收），
             *     人对着需求清单批完才 completed；
             *   · 老 run（没有 brief）→ 保持原来的行为，直接 completed。
             */
            const needs = (run.brief?.requirements ?? []).filter((need) => need.dropped !== true);
            const unmet =
                needs.length === 0
                    ? []
                    : needs.filter((need) => {
                          const covering = run.items.filter((item) => (item.covers ?? []).includes(need.id));
                          return covering.length === 0 || !covering.every((item) => unitMetOf(run, item.id, stepRuns));
                      });
            if (needs.length > 0 && unmet.length > 0) {
                // 覆盖关系在启动时就校验过，走到这里说明数据被外部改坏了 —— 说清、别静默完成
                const waiting = updateRun(run, { status: 'awaiting' });
                deps.updateRoomData(run.roomId, { status: waiting.status });
                await deps.saySystem(
                    run.roomId,
                    `工作项都跑完了，但这些需求没有被满足：${unmet.map((need) => `${need.id} ${need.title}`).join('；')} —— 等人看。`,
                );
                return;
            }
            if (needs.length > 0) {
                const awaiting = updateRun(run, { status: 'awaiting' });
                deps.updateRoomData(run.roomId, {
                    status: awaiting.status,
                    cursor: awaiting.cursor,
                    round: awaiting.round,
                });
                await deps.saySystem(
                    run.roomId,
                    `所有需求都满足了（${String(needs.length)} 条）—— 等人对着需求清单验收（通过 / 打回）。`,
                );
                return;
            }
            const done = updateRun(run, { status: 'completed' });
            deps.updateRoomData(run.roomId, {
                status: done.status,
                cursor: done.cursor,
                round: done.round,
            });
            await deps.saySystem(run.roomId, '工作流完成：所有步骤都过了。');
            return;
        }

        const unit = run.items.find((item) => item.id === next.unitId);
        const node = run.steps.find((item) => item.id === next.nodeId);
        const botId = node === undefined ? undefined : run.stepBots[node.id];
        if (unit === undefined || node === undefined || botId === undefined) return;

        // 已有一条 queued（continue 把 failed 标记成待启动）就复用它，否则新建 ——
        // 不新建的理由：同一 (工作项, 节点) 出现两条记录会让出口校验分不清该收尾哪条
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
        // cursor 跟上当前节点：界面的「当前步」与 room.data 都读它
        if (run.cursor !== node.id) {
            const moved = updateRun(run, { cursor: node.id, round: run.round, status: run.status });
            if (run.roomId !== null) deps.updateRoomData(run.roomId, { cursor: moved.cursor });
        }
        await deps.sayAsBot(run.roomId, botId, prompt, {
            runId: run.id,
            nodeId: node.id,
            unitId: unit.id,
            stepRunId,
        });
    }

    /** 哪个房间的当前步 bot 已经用工具交了结局（turn 收尾时清） */
    const reported = new Map<string, string>();

    /** 在工作项列表里把某一项标成 dropped（人裁决「这个不要了」） */
    function markDropped(items: readonly WorkItem[], unitId: string): WorkItem[] {
        return items.map((item) => (item.id === unitId ? { ...item, dropped: true } : item));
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
        const same = have.length === want.length && want.every((member, index) => member.botId === have[index]?.botId);
        if (same) return;
        store.setMembers(run.roomId, want);
        deps.refreshRoom(run.roomId);
    }

    const host = {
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
            // 工作项 = 显式 units，或 speech 按**换行**拆（多行 = 多个工作项；2026-12-04 用户定）
            const items = itemsOf({ units: input.units, speech });
            if (items.length === 0) {
                throw new Error('工作流需要一个输入：一段描述（多行 = 多个工作项），或工作项列表');
            }
            // 需求边界（可选）：结构化启动时校验每条需求都有工作项覆盖、covers 不引用不存在的 id
            const brief = input.brief === undefined ? null : normalizeBrief(input.brief);
            if (brief !== null) {
                const needIds = new Set(brief.requirements.map((need) => need.id));
                const covered = new Set<string>();
                for (const item of items) {
                    for (const needId of item.covers ?? []) {
                        if (!needIds.has(needId)) {
                            throw new Error(`工作项 ${item.id} covers 了不存在的需求：${needId}（需求只有 ${[...needIds].join(' / ')}）`);
                        }
                        covered.add(needId);
                    }
                }
                const orphan = brief.requirements.filter((need) => !covered.has(need.id)).map((need) => `${need.id} ${need.title}`);
                if (orphan.length > 0) {
                    throw new Error(`这些需求没有任何工作项覆盖：${orphan.join('；')} —— 补上工作项、或把它们标成 dropped`);
                }
            }
            const templateId = input.templateId ?? 'dev-review';
            const template = store.workflowTemplateOf(templateId);
            if (template === undefined) throw new Error(`工作流模板不存在：${templateId}`);
            // 步骤 bot 的出生模板取任务自己的 bot：老任务 / 手工建的任务可能还没建，先幂等兑一个。
            // 不兑的话启动直接报「任务还没有自己的 bot」—— 这个错应该由宿主消化，不该推给人。
            store.ensureBot('task', input.taskId);

            // 复用判据 = **同一模板 + 同一组工作项**（同 input 重复点才复用）。
            // 按「input 即工作项」的口径，不同 input 必须是不同的一次运行。
            const signature = `${items.map((item) => item.instruction).join('\n')}\u0000${brief === null ? '' : JSON.stringify(brief)}`;
            const running = store
                .listWorkflowRuns(input.taskId)
                .find(
                    (run) =>
                        run.templateId === templateId &&
                        (run.status === 'running' || run.status === 'paused') &&
                        `${run.items
                            .filter((item) => item.dropped !== true)
                            .map((item) => item.instruction)
                            .join('\n')}\u0000${run.brief === null ? '' : JSON.stringify(run.brief)}` === signature,
                );
            if (running !== undefined && running.roomId !== null) {
                const stepId = running.cursor ?? '';
                const botId = running.stepBots[stepId] ?? '';
                return {
                    roomId: running.roomId,
                    runId: running.id,
                    stepId,
                    botId,
                };
            }

            const roomId = deps.newEntityId();
            // 短标题：显式给就用，否则取第一行截 20 字（列表里只该有一句话）
            const runTitle = (input.title ?? items[0]?.title ?? speech).trim().slice(0, 20);
            const started = startRun(store, {
                taskId: input.taskId,
                title: runTitle,
                ...(brief === null ? {} : { brief }),
                goalId,
                speech,
                ...(input.units === undefined ? {} : { units: input.units }),
                templateId,
                roomId,
            });
            const run = store.workflowRunOf(started.runId);
            if (run === undefined) throw new Error('实例刚建就找不到了（不该发生）');

            const spec: Room = {
                id: roomId,
                type: 'workflow',
                data: {
                    title: runTitle !== '' ? runTitle : `工作流 · ${template.name}`,
                    // 工作目录跟着任务走（`tasks.workspace`）：不传的话 room 的 cwd 是 undefined，
                    // 步骤 bot 手里只有 get_time —— 实测「dev 一次都没能动手，只能打回」(2026-12-01)。
                    ...(task.workspace === null || task.workspace === '' ? {} : { dir: task.workspace }),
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
            if (input.originRoomId !== undefined && input.originRoomId !== '') {
                if (speech !== '') await deps.sayHuman(input.originRoomId, speech);
                await deps.saySystem(
                    input.originRoomId,
                    `已启动工作流「${String(spec.data['title'] ?? run.id)}」\n\n[打开工作流](/workflow/${run.id})`,
                );
            }
            /*
             * 第一条工作项的第一个节点先落一条 running 的 StepRun —— 写记录与发消息必须成对，
             * 中间不能有「正在跑但没记录」的窗口（卡片上的「详情」靠它）。
             */
            const firstUnit = run.items[0];
            const first = run.steps[0];
            if (firstUnit === undefined || first === undefined) throw new Error('工作流没有工作项或步骤（不该发生）');
            const botId = run.stepBots[first.id];
            if (botId === undefined) throw new Error(`步骤 ${first.id} 没有对应的 bot`);
            const prompt = buildUnitPrompt(store, run, first, firstUnit);
            saveStepRun(store.db, {
                id: `sr-${run.id}-${first.id}-${firstUnit.id}-${String(Date.now())}`,
                runId: run.id,
                nodeId: first.id,
                unitId: firstUnit.id,
                status: 'running',
                input: prompt,
            });
            await deps.sayAsBot(roomId, botId, prompt, {
                runId: run.id,
                nodeId: first.id,
                unitId: firstUnit.id,
            });
            return { roomId, runId: run.id, stepId: first.id, botId };
        },

        /**
         * 某一轮结束了：是当前步骤的 bot 说的，就判结论、发下一句。
         *
         * `turn.end` 只带 botId，正文自己从库里取（该 bot 在这个房间的最后一条 chat）——
         * 不依赖调用方传正文，避免「事件和正文对不上」这种时序坑。
         */
        /**
         * 单元级调度（2026-12-02）：一次只推进一步（串行队列，库里用「running」判据拦重复）。
         *
         * 顺序：unit1.dev → unit1.review → unit2.dev → … → 全部通过 → run 级 tail 节点。
         * 打回：该单元回到第一个 unit 级节点（reject 是控制流，不是失败）。
         */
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
            // 暂停中仍然允许收尾当前这一步（用户：「暂停应该是执行完当前步骤」）——
            // 否则那条执行记录永远挂在 running，界面上看着「还在跑」，重启后还会被判 failed。
            if (run.status !== 'running' && run.status !== 'paused') return;

            const running = [...listStepRuns(store.db, run.id)]
                .reverse()
                .find((stepRun) => stepRun.status === 'running' && run.stepBots[stepRun.nodeId] === input.botId);
            if (running === undefined) return;
            // approval 能力：执行完了不直接推进，标 waiting 等人批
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

            /*
             * 打回 = 控制流：`nextUnitAction` 会把这个工作项送回第一个节点，这里只负责**计轮次**。
             *
             * 熔断（2026-12-01 实测：两个 bot 互不认可 3 分钟转 2138 轮，每轮都是真模型调用）：
             * round 到上限 → paused（停下等人，不是 aborted —— 人接手还能继续）。
             */
            if (input.verdict === 'reject') {
                const round = run.round + 1;
                if (round >= DEFAULT_MAX_ROUNDS) {
                    const paused = updateRun(run, { status: 'paused', round });
                    deps.updateRoomData(input.roomId, { status: paused.status, round: paused.round });
                    await deps.saySystem(
                        input.roomId,
                        `打回 ${String(round)} 次仍未通过 —— 已暂停，等人看一眼（继续 / 取消）。`,
                    );
                    return;
                }
                updateRun(run, { round });
            } else {
                updateRun(run, {});
            }

            // 人点过暂停：这一步已经安全收尾，但不再派下一步 —— 这才是「暂停」该有的样子
            if (run.status !== 'running') {
                await deps.saySystem(input.roomId, '已暂停：当前步骤已收尾，等你继续。');
                return;
            }
            await tick(run.id);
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
        async onTurnEnd(input: { roomId: string; botId: string; turnId: string; reasonType: string }): Promise<void> {
            const run = store.workflowRunByRoom(input.roomId);
            if (run === undefined) return;
            if (run.status !== 'running') return;

            // 这一轮属于哪个执行？按「这个 bot 有没有 running 的执行记录」判断，不看 cursor
            // （同一个 bot 可能在不同工作项上重复出现，cursor 只是「最近启动的那个节点」）。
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
            await tick(run.id);
        },

        /**
         * 继续一个暂停的实例：把当前步重新交给它的 bot。
         *
         * 不重跑已完成的步，也不新建实例 —— 就是把「停住的那一步」再发一遍。
         */
        async continueRun(runId: string): Promise<void> {
            const run = store.workflowRunOf(runId);
            if (run === undefined) throw new Error(`实例不存在：${runId}`);
            if (run.status !== 'paused' && run.status !== 'blocked') {
                throw new Error(`实例当前是 ${run.status}，只有 paused / blocked 能继续`);
            }
            if (run.roomId === null) throw new Error('实例没有 room');
            // 继续 = 这个房间可以自己动了（重启续跑也恢复正常）
            store.setRoomStatus(run.roomId, 'active');
            ensureMembers(run);

            /*
             * 把 failed 的执行记录丢掉（重来一次），置 running 后重新 tick。
             *
             * **轮次归零**：暂停多半是撞了熔断（round=20），不清零的话一点继续就立刻又停。
             * 人点「继续」= 我接手了，重新给 N 轮机会。
             */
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
            const saved = updateRun(run, { status: 'running', round: 0 });
            deps.updateRoomData(run.roomId, {
                steps: saved.steps.map((step) => step.id),
                cursor: saved.cursor,
                round: saved.round,
                status: saved.status,
            });
            await tick(run.id);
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
            const saved = updateRun(run, {
                status: 'paused',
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
                await deps.saySystem(run.roomId, '已暂停：当前这一步会跑完并收尾，之后不再往下走（随时可继续）。');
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
            /*
             * 打回**汇总（run 级）节点**不是「记一笔然后等人」—— 2026-12-03 用户报「选择拒绝后
             * 无法继续」：agg 打回后被标成 completed(reject)，tick 认为 tail 全部跑完 → run paused，
             * 但没有任何东西待重做，再点继续又立刻 paused，死循环。
             *
             * 语义定成「打回 = 让这个节点重做一次」：记录重置为 queued（结论清掉）→ tick 启动它。
             * 逐项节点（unitId 非空）的打回仍走 nextUnitAction 的回退规则（control flow），
             * 所以只对 unitId === null 的做重置。
             */
            const redo = input.verdict === 'reject' && stepRun.unitId === null;
            saveStepRun(store.db, {
                id: stepRun.id,
                runId: stepRun.runId,
                nodeId: stepRun.nodeId,
                unitId: stepRun.unitId,
                status: redo ? 'queued' : 'completed',
                attempts: stepRun.attempts,
                output: redo
                    ? null
                    : {
                          value: {
                              ...((stepRun.output?.value as Record<string, unknown> | undefined) ?? {}),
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
            // 审批是人的**推进动作**：run 还停在 paused 的话先放回 running ——
            // tick 开头对非 running 直接 return，否则批完之后什么都不发生（用户报「审批同意后没动静」）。
            // 打回计一轮（熔断与 onStepReport 同一口径）。
            const before = store.workflowRunOf(run.id);
            if (before !== undefined) {
                const round = input.verdict === 'reject' ? before.round + 1 : before.round;
                if (input.verdict === 'reject' && round >= DEFAULT_MAX_ROUNDS) {
                    const paused = updateRun(before, { status: 'paused', round });
                    if (run.roomId !== null) {
                        deps.updateRoomData(run.roomId, { status: paused.status, round: paused.round });
                        await deps.saySystem(
                            run.roomId,
                            `打回 ${String(round)} 次仍未通过 —— 已暂停，等人看一眼（继续 / 取消）。`,
                        );
                    }
                    return;
                }
                if (before.status !== 'running' || round !== before.round) {
                    updateRun(before, { status: 'running', round });
                }
            }
            await tick(run.id);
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
                // 与单条 approve 同一规则：打回 run 级（汇总）节点 = 重做它
                const redo = input.verdict === 'reject' && stepRun.unitId === null;
                saveStepRun(store.db, {
                    id: stepRun.id,
                    runId: stepRun.runId,
                    nodeId: stepRun.nodeId,
                    unitId: stepRun.unitId,
                    status: redo ? 'queued' : 'completed',
                    attempts: stepRun.attempts,
                    output: redo
                        ? null
                        : {
                              value: {
                                  ...((stepRun.output?.value as Record<string, unknown> | undefined) ?? {}),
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
            const beforeBatch = store.workflowRunOf(run.id);
            if (beforeBatch !== undefined) {
                const round = input.verdict === 'reject' ? beforeBatch.round + 1 : beforeBatch.round;
                if (input.verdict === 'reject' && round >= DEFAULT_MAX_ROUNDS) {
                    const paused = updateRun(beforeBatch, { status: 'paused', round });
                    if (run.roomId !== null) {
                        deps.updateRoomData(run.roomId, { status: paused.status, round: paused.round });
                        await deps.saySystem(
                            run.roomId,
                            `打回 ${String(round)} 次仍未通过 —— 已暂停，等人看一眼（继续 / 取消）。`,
                        );
                    }
                    return waiting.length;
                }
                if (beforeBatch.status !== 'running' || round !== beforeBatch.round) {
                    updateRun(beforeBatch, { status: 'running', round });
                }
            }
            await tick(run.id);
            return waiting.length;
        },

        /**
         * 人验收（2026-12-04 需求批次模型）：run 进入 `awaiting` 后，人对着**需求清单**逐条批。
         *
         * 与 approve（节点级、对单个工作项的产出批）的区别：这里批的是需求 ——
         * 工作项只是零件，验收对象是「这批需求满足了没有」。
         *
         * 规则：
         *   · 全部非 dropped 需求 pass → run `completed`；
         *   · 某条 reject → 该需求 verdict=reject，**覆盖它的工作项全部重做**（其余不动），run 回到 running；
         *   · 不批到的需求保持原样（人可以分几次批）。
         */
        async accept(input: {
            runId: string;
            results: readonly { needId: string; verdict: 'pass' | 'reject'; reason?: string }[];
        }): Promise<void> {
            const run = store.workflowRunOf(input.runId);
            if (run === undefined) throw new Error(`实例不存在：${input.runId}`);
            if (run.brief === null) throw new Error('这次运行没有需求边界（老 run），不能按需求验收');
            if (run.status !== 'awaiting' && run.status !== 'running' && run.status !== 'paused') {
                throw new Error(`实例当前是 ${run.status}，不能验收`);
            }
            const known = new Map(run.brief.requirements.map((need) => [need.id, need]));
            for (const result of input.results) {
                if (!known.has(result.needId)) throw new Error(`需求不存在：${result.needId}`);
            }
            const verdicts = new Map(input.results.map((result) => [result.needId, result] as const));
            const requirements = run.brief.requirements.map((need) => {
                const result = verdicts.get(need.id);
                if (result === undefined) return need;
                return {
                    ...need,
                    verdict: result.verdict,
                    ...(result.reason === undefined ? {} : { reason: result.reason }),
                };
            });
            const brief: WorkflowBrief = { objective: run.brief.objective, requirements };
            const rejected = requirements.filter((need) => need.dropped !== true && need.verdict === 'reject');
            const live = requirements.filter((need) => need.dropped !== true);

            // 条打回 → 覆盖它的工作项重做（把每个节点的最新记录重置为 queued）
            if (rejected.length > 0) {
                const stepRuns = listStepRuns(store.db, run.id);
                const redoUnits = new Set(run.items.filter((item) => (item.covers ?? []).some((id) => rejected.some((need) => need.id === id))).map((item) => item.id));
                for (const unitId of redoUnits) {
                    for (const step of run.steps) {
                        const latest = [...stepRuns]
                            .filter((stepRun) => stepRun.unitId === unitId && stepRun.nodeId === step.id)
                            .at(-1);
                        if (latest === undefined) continue;
                        saveStepRun(store.db, {
                            id: latest.id,
                            runId: latest.runId,
                            nodeId: latest.nodeId,
                            unitId: latest.unitId,
                            status: 'queued',
                            attempts: latest.attempts,
                            output: null,
                        });
                    }
                }
                const saved = store.saveWorkflowRun({
                    id: run.id,
                    taskId: run.taskId,
                    title: run.title,
                    brief,
                    goalId: run.goalId,
                    speech: run.speech,
                    templateId: run.templateId,
                    steps: run.steps,
                    stepBots: run.stepBots,
                    cursor: run.cursor,
                    round: run.round,
                    status: 'running',
                    roomId: run.roomId,
                    startedAt: run.startedAt,
                });
                if (run.roomId !== null) {
                    deps.updateRoomData(run.roomId, { status: saved.status });
                    await deps.saySystem(
                        run.roomId,
                        `需求打回：${rejected.map((need) => `${need.id} ${need.title}`).join('；')} —— ` +
                            `覆盖它们的 ${String(redoUnits.size)} 个工作项重做。`,
                    );
                }
                await tick(run.id);
                return;
            }

            const allPassed =
                live.length > 0 && live.every((need) => need.verdict === 'pass');
            const saved = store.saveWorkflowRun({
                id: run.id,
                taskId: run.taskId,
                title: run.title,
                brief,
                goalId: run.goalId,
                speech: run.speech,
                templateId: run.templateId,
                steps: run.steps,
                stepBots: run.stepBots,
                cursor: run.cursor,
                round: run.round,
                status: allPassed ? 'completed' : run.status,
                roomId: run.roomId,
                startedAt: run.startedAt,
            });
            if (run.roomId !== null) {
                deps.updateRoomData(run.roomId, { status: saved.status });
                await deps.saySystem(
                    run.roomId,
                    allPassed
                        ? '验收通过：所有需求都满足了，工作流完成。'
                        : `已验收 ${String(input.results.length)} 条需求（还有没批的）。`,
                );
            }
        },

        /**
         * 裁决卡住的工作项（2026-12-03）：重试 或 丢弃该项。
         *
         * 丢弃 ≠ 删除：工件留在树里标 `dropped`（记录与清理依据都还在），调度跳过它继续做其余的。
         */
        async resolveBlocked(input: { runId: string; unitId: string; action: 'retry' | 'drop' }): Promise<void> {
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
                        output: {
                            value: {
                                verdict: 'reject',
                                dropped: true,
                                reason: '人裁决：丢弃该项',
                            },
                        },
                    });
                }
            }
            const items = input.action === 'drop' ? markDropped(run.items, input.unitId) : run.items;
            const saved = updateRun(run, {
                status: 'running',
                items,
            });
            if (run.roomId !== null) {
                deps.updateRoomData(run.roomId, { status: saved.status });
                await deps.saySystem(
                    run.roomId,
                    input.action === 'retry' ? `重试 ${input.unitId}` : `丢弃 ${input.unitId}（继续做其余的）`,
                );
            }
            await tick(run.id);
        },

        /** 停止：置 aborted（已完成的部分保留；再启动是另一次运行） */
        async stopRun(runId: string): Promise<void> {
            const run = store.workflowRunOf(runId);
            if (run === undefined) throw new Error(`实例不存在：${runId}`);
            if (run.status === 'completed' || run.status === 'cancelled') return;
            const saved = updateRun(run, {
                status: 'cancelled',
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
                /*
                 * 需求进度（2026-12-04 审计）：需求批次模型下，卡片该说「几条需求满足了」，
                 * 不是「几个工作项」。有 brief 才算 —— 老 run 退回工作项数。
                 */
                const needs = (run.brief?.requirements ?? []).filter((need) => need.dropped !== true);
                const needRuns = needs.length === 0 ? [] : listStepRuns(store.db, run.id);
                const metNeeds =
                    needs.length === 0
                        ? 0
                        : needs.filter((need) => {
                              const covering = run.items.filter((item) => (item.covers ?? []).includes(need.id));
                              return covering.length > 0 && covering.every((item) => unitMetOf(run, item.id, needRuns));
                          }).length;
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
                    /** 短标题（2026-12-04 起自成一列；老数据回退到 speech / 第一条工作项） */
                    title: (run.title || run.items[0]?.title || run.speech || '').trim(),
                    /** 第一条工作项的完整标题（列表里 title 很短，悬停看这个） */
                    firstItem: run.items[0]?.title ?? '',
                    /** 工作项数（启动时手给了几条） */
                    total: run.items.filter((item) => item.dropped !== true).length,
                    /** 需求进度（有 brief 才有）：满足数 / 总数 */
                    ...(needs.length === 0 ? {} : { needs: { met: metNeeds, total: needs.length } }),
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
                            attempts: [
                                ...stepRun.attempts,
                                {
                                    at: Date.now(),
                                    reason: '超时（5 分钟没有收尾）',
                                },
                            ],
                            output: stepRun.output,
                        });
                    }
                    void tick(run.id).catch(() => undefined);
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
                    run = updateRun(run, {
                        status: 'paused',
                        items: run.items,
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
                ...(run.brief === null ? {} : { requirements: run.brief.requirements }),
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
                // 需求边界（目的 + 需求清单）—— 需求批次的主视图直接渲染它
                brief: run.brief,
                title: run.title,
                // 步骤 → bot id（配置抽屉里给每个 bot 单列模型 / 上下文 / 花费）
                stepBots: run.stepBots,
                // 配置抽屉：步骤定义（instruction / abilities）—— 快照，改模板不影响本次运行
                stepDefs: run.steps,
                templateId: run.templateId,
                index: position?.index ?? -1,
                // 盒流页要的两个真相源（2026-12-02）：拆出来的单元 + 每个单元的执行记录
                items: run.items,
                stepRuns,
            };
        },
    };

    /**
     * 门面（2026-12-03 用户：领域模型要**高内聚聚合**，对外只暴露少量接口，
     * 内部状态与变迁过程不出门）。
     *
     * 从 14 个平铺方法收成四组：
     *   · `start`     —— 起一次运行；
     *   · `control`   —— 人对这次运行能做的事（暂停 / 继续 / 停止 / 审批 / 卡住裁决 / 成员自愈）；
     *   · `onTurnEnd` / `onReport` —— **事件入口**（actor 的 turn.end、工具的结构化结论）；
     *   · `status` / `list` —— 只读查询（`status` 回的是派生好的快照）。
     *
     * `tick` / `updateRun` / `ensureMembers` 全是内部实现，外部门面里没有 ——
     * 想推进、想收尾，只能通过上面这几组入口。
     */
    return {
        start: host.start,
        control: {
            pause: host.pauseRun,
            resume: host.continueRun,
            stop: host.stopRun,
            approve: host.approve,
            approveBatch: host.approveBatch,
            accept: host.accept,
            resolveBlocked: host.resolveBlocked,
            syncMembers: host.syncMembers,
        },
        onTurnEnd: host.onTurnEnd,
        onReport: { step: host.onStepReport },
        status: host.status,
        list: host.list,
    };
}

export type WorkflowHost = ReturnType<typeof workflowHost>;
export type { WorkflowRoomData as WorkflowRoomDataShape };
