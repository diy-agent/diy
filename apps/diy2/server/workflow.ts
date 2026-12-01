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
import { runPosition, startRun, submitStepResult } from '@diy-agent/entity-runtime';

/** 宿主给 workflow 的最小依赖（都来自 app.ts 的现成能力） */
export interface WorkflowHostDeps {
    readonly store: Store;
    /** 建/取房间 actor（app.ts 的 `actorOf`） */
    readonly actorOf: (spec: Room) => RoomActor;
    /** 新实体 id */
    readonly newEntityId: () => string;
    /** 以某个 bot 的身份发一条消息（app.ts 里就是 `actor.say`） */
    readonly sayAsBot: (roomId: string, botId: string, text: string) => Promise<void>;
    /** 发一条系统提示（不带 bot 身份；卡住/完成用它） */
    readonly saySystem: (roomId: string, text: string) => Promise<void>;
    /** 把当前步/轮次写回 room 的 data（导航与顶部顺序条只读它，不再多一次 RPC） */
    readonly updateRoomData: (roomId: string, data: Record<string, unknown>) => void;
}

export interface StartWorkflowInput {
    readonly taskId: string;
    readonly goalId: string;
    readonly templateId?: string;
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

    /** 步骤 bot 的成员行：`bots` 表里存着它挂在哪个 profile 上 */
    function membersOfRun(runId: string, stepBots: Record<string, string>): RoomMember[] {
        const bots = store.listBots();
        const rows: RoomMember[] = [];
        for (const botId of Object.values(stepBots)) {
            const bot = bots.find((item) => item.id === botId);
            if (bot === undefined) continue;
            rows.push({ botId: bot.id, profileId: bot.profileId });
        }
        return rows;
    }

    return {
        /**
         * 从目标起一次运行。
         *
         * 顺序有讲究：**先建实例（生 step bots）→ 再建 room（成员要用 step bots）→ 最后发第一句**。
         * 反过来会拿到空成员（`membersOfRun` 找不到 bot），room 一建就是没人应答的房间。
         */
        async start(input: StartWorkflowInput): Promise<StartWorkflowResult> {
            const task = store.taskOf(input.taskId);
            if (task === undefined) throw new Error(`任务不存在：${input.taskId}`);
            const goal = store.unitOf(input.taskId, input.goalId);
            if (goal === undefined) throw new Error(`目标不存在：${input.goalId}`);
            const templateId = input.templateId ?? 'dev-review';
            const template = store.workflowTemplateOf(templateId);
            if (template === undefined) throw new Error(`工作流模板不存在：${templateId}`);
            // 步骤 bot 的出生模板取任务自己的 bot：老任务 / 手工建的任务可能还没建，先幂等兑一个。
            // 不兑的话启动直接报「任务还没有自己的 bot」—— 这个错应该由宿主消化，不该推给人。
            store.ensureBot('task', input.taskId);

            // 一个目标同时只跑一个：已经在跑就返回它（用户定的「不做排队/并行」）
            const running = store
                .listWorkflowRuns(input.taskId)
                .find((run) => run.goalId === input.goalId && run.status === 'running');
            if (running !== undefined && running.roomId !== null) {
                const position = runPosition(store, running.id);
                const stepId = running.cursor ?? '';
                const botId = running.stepBots[stepId] ?? '';
                return { roomId: running.roomId, runId: running.id, stepId, botId };
            }

            const roomId = deps.newEntityId();
            const action = startRun(store, {
                taskId: input.taskId,
                goalId: input.goalId,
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
                    title: `${goal.title} · ${template.name}`,
                    taskId: input.taskId,
                    goalId: input.goalId,
                    runId: run.id,
                    templateId,
                    // 界面直接读这四个：步骤顺序、当前步、轮次、状态
                    steps: run.steps.map((step) => step.id),
                    cursor: run.cursor,
                    round: run.round,
                    status: run.status,
                },
                members: membersOfRun(run.id, run.stepBots),
            };
            store.setMembers(roomId, spec.members);
            deps.actorOf(spec);
            await deps.sayAsBot(roomId, action.botId, action.prompt);
            return { roomId, runId: run.id, stepId: action.stepId, botId: action.botId };
        },

        /**
         * 某一轮结束了：是当前步骤的 bot 说的，就判结论、发下一句。
         *
         * `turn.end` 只带 botId，正文自己从库里取（该 bot 在这个房间的最后一条 chat）——
         * 不依赖调用方传正文，避免「事件和正文对不上」这种时序坑。
         */
        async onTurnEnd(input: { roomId: string; botId: string }): Promise<void> {
            const run = store.workflowRunByRoom(input.roomId);
            if (run === undefined) return;
            if (run.status !== 'running') return;
            const stepId = run.cursor;
            if (stepId === null) return;
            if (run.stepBots[stepId] !== input.botId) return; // 不是当前步的 bot（例如人插话触发的轮）

            const items = store.lastItemsOf(input.roomId, 60);
            const last = [...items]
                .reverse()
                .find((item) => item.type === 'chat' && item.author?.id === input.botId);
            if (last === undefined || last.type !== 'chat') return;

            const action = submitStepResult(store, { runId: run.id, text: last.data.text });
            const after = store.workflowRunOf(run.id);
            if (after !== undefined) {
                deps.updateRoomData(input.roomId, {
                    steps: after.steps.map((step) => step.id),
                    cursor: after.cursor,
                    round: after.round,
                    status: after.status,
                });
            }
            if (action.kind === 'send') {
                await deps.sayAsBot(input.roomId, action.botId, action.prompt);
                return;
            }
            if (action.kind === 'done') {
                await deps.saySystem(input.roomId, '工作流完成：所有步骤都过了。');
                return;
            }
            await deps.saySystem(input.roomId, `工作流停住了：${action.reason}`);
        },

        /** 导航用：这个任务下的实例（带上「到哪一步」） */
        list(taskId: string) {
            return store.listWorkflowRuns(taskId).map((run) => {
                const position = runPosition(store, run.id);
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
                };
            });
        },

        /** 一个实例的当前状态（界面顶部的顺序条读它） */
        status(runId: string) {
            const run = store.workflowRunOf(runId);
            if (run === undefined) return null;
            const position = runPosition(store, runId);
            return {
                runId: run.id,
                roomId: run.roomId,
                status: run.status,
                cursor: run.cursor,
                round: run.round,
                steps: run.steps.map((step) => step.id),
                index: position?.index ?? -1,
            };
        },
    };
}

export type WorkflowHost = ReturnType<typeof workflowHost>;
export type { WorkflowRoomData as WorkflowRoomDataShape };
