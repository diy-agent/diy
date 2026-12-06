// flow.ts —— 新版工作流的类型与行映射（2026-12-04 第三轮简化）。
//
// 模型：**一个 run = 一个任务单元 + 模板定义的阶段序列**。
// 没有工作项矩阵、没有拆合、没有「节点 × 单元」；一个阶段一次执行，推进看阶段。
//
// 两张表（迁移 050）：flow_runs / flow_step_runs。旧表（workflow_runs / step_runs）只读留档。

/** 谁执行这个阶段 */
export type FlowActor = 'bot' | 'human' | 'action';
/** 这个阶段跑完后：auto = 自动进下一段；human = 停下等人点 */
export type FlowAdvance = 'auto' | 'human';

export interface FlowStage {
    readonly id: string;
    /** 展示名（实现 / 评审 / 验证 / PR / merge / 结束） */
    readonly name: string;
    readonly actor: FlowActor;
    readonly advance: FlowAdvance;
    /** bot 阶段的提示词（会拼进这一轮）；human / action 阶段可省 */
    readonly instruction?: string;
}

/**
 * run 只有 5 个状态（2026-12-05 用户定的口径）。
 *
 * 没有 done（bot 干完是事件不是状态）、没有 held（并进 pending）、没有 waiting / blocked
 * （都是 pending 的不同原因）。节点状态是派生的，不进这里。
 */
export type FlowRunStatus = 'queued' | 'running' | 'pending' | 'completed' | 'cancelled';

/**
 * pending 的原因（只有 status=pending 时有意义）：
 *   not_started  还没开始
 *   human_stage  走到了人 / 动作阶段（本来就等人）
 *   manual       手动挡：bot 干完不能提交，等人放行
 *   no_report    bot 跑完但没交结论（缺一个 submit_step_result）
 *   failed       bot 失败（工具挂 / 模型错）
 *   interrupted  人点了「停止本轮」
 *   stopped      人停工（不干了）
 */
export type FlowReason =
    | 'not_started'
    | 'human_stage'
    | 'manual'
    | 'no_report'
    | 'failed'
    | 'interrupted'
    | 'stopped';

/** 自动挡 / 手动挡：不是状态，是「bot 干完能不能把工作推向下一节点」的开关 */
export type FlowGear = 'auto' | 'manual';

/** 一条验收项：两个勾 + 一个备注（bot / 人都能写备注，不强制） */
export interface FlowAcceptanceItem {
    readonly id: string;
    readonly text: string;
    /** bot 勾的「完成」 */
    readonly botDone: boolean;
    /** 人勾的「验收」 */
    readonly humanDone: boolean;
    readonly note: string;
}

export interface FlowHistoryEntry {
    readonly at: number;
    /** start / advance / back / cancel / complete */
    readonly action: 'start' | 'advance' | 'back' | 'cancel' | 'complete';
    readonly from?: string;
    readonly to?: string;
    /** 谁做的：human / bot / workflow */
    readonly by: string;
    readonly reason?: string;
}

export interface FlowRun {
    readonly id: string;
    /**
     * 归属：task | project —— run 属于哪个容器。
     *
     * `taskId` 已于 2026-12-06 删除（u149）。原先它与 `ownerId` 双写：
     * 默认情况下两者逐字相同（lab 库 9 条 run 实测 100% 一致），
     * 「项目发起的 run 把项目 id 塞进 taskId」那种老数据也被 `owner_*` 覆盖了。
     * 它当时唯一还能干的事是给工作流房定目录 —— 而那条路已由 `room.data.dir`
     * 与 `cwdOf` 的 project 分支接管（见 apps/diy2/server/app.ts 的 cwdOf）。
     */
    readonly ownerType: 'task' | 'project';
    readonly ownerId: string;
    readonly title: string;
    readonly templateId: string;
    /** 启动那一刻的模板快照（改模板不动已跑的 run） */
    readonly stages: readonly FlowStage[];
    readonly currentStage: string | null;
    readonly status: FlowRunStatus;
    /** pending 的原因（其余状态为 null） */
    readonly reason: FlowReason | null;
    readonly gear: FlowGear;
    /** 需求正文（markdown；bot 与人共编） */
    readonly doc: string;
    readonly acceptance: readonly FlowAcceptanceItem[];
    readonly history: readonly FlowHistoryEntry[];
    readonly roomId: string | null;
    /** 阶段 → bot id（bot 阶段才有） */
    readonly bots: Record<string, string>;
    /** 打回次数 */
    readonly round: number;
    readonly createdAt: number;
    readonly updatedAt: number;
}

export type FlowStepStatus = 'queued' | 'running' | 'passed' | 'rejected' | 'failed' | 'cancelled';

export interface FlowStepRun {
    readonly id: string;
    readonly runId: string;
    readonly stage: string;
    readonly status: FlowStepStatus;
    readonly output: unknown;
    readonly input: string | null;
    readonly createdAt: number;
    readonly updatedAt: number;
    readonly finishedAt: number | null;
}

// ── 行 ↔ 对象 ───────────────────────────────────────────

export function parseStages(value: unknown): FlowStage[] {
    if (!Array.isArray(value)) return [];
    const out: FlowStage[] = [];
    for (const raw of value) {
        if (typeof raw !== 'object' || raw === null) continue;
        const item = raw as Record<string, unknown>;
        if (typeof item['id'] !== 'string' || item['id'] === '') continue;
        const actor = item['actor'] === 'human' || item['actor'] === 'action' ? item['actor'] : 'bot';
        out.push({
            id: item['id'],
            name: typeof item['name'] === 'string' && item['name'] !== '' ? item['name'] : item['id'],
            actor,
            advance: item['advance'] === 'human' ? 'human' : 'auto',
            ...(typeof item['instruction'] === 'string' && item['instruction'] !== ''
                ? { instruction: item['instruction'] }
                : {}),
        });
    }
    return out;
}

export function parseAcceptance(value: unknown): FlowAcceptanceItem[] {
    if (!Array.isArray(value)) return [];
    const out: FlowAcceptanceItem[] = [];
    for (const raw of value) {
        if (typeof raw !== 'object' || raw === null) continue;
        const item = raw as Record<string, unknown>;
        if (typeof item['id'] !== 'string' || item['id'] === '') continue;
        out.push({
            id: item['id'],
            text: typeof item['text'] === 'string' ? item['text'] : '',
            botDone: item['botDone'] === true,
            humanDone: item['humanDone'] === true,
            note: typeof item['note'] === 'string' ? item['note'] : '',
        });
    }
    return out;
}

export function parseHistory(value: unknown): FlowHistoryEntry[] {
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is FlowHistoryEntry => typeof item === 'object' && item !== null);
}

/** 阶段的下标（找不到 = -1） */
export function stageIndex(stages: readonly FlowStage[], id: string | null): number {
    if (id === null) return -1;
    return stages.findIndex((stage) => stage.id === id);
}

/** 给定阶段，能回退到哪些阶段（模板声明的 back；没声明 = 之前所有阶段） */
export function backTargetsOf(stages: readonly FlowStage[], currentId: string | null): FlowStage[] {
    const index = stageIndex(stages, currentId);
    if (index <= 0) return [];
    return stages.slice(0, index);
}
