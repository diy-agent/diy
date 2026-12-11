// flow.ts —— 新版工作流的类型与行映射（2026-12-04 第三轮简化）。
//
// 模型：**一个 run = 一个任务单元 + 模板定义的阶段序列**。
// 没有工作项矩阵、没有拆合、没有「节点 × 单元」；一个阶段一次执行，推进看阶段。
//
// 两张表（迁移 050）：flow_runs / flow_step_runs。旧表（workflow_runs / step_runs）只读留档。

// ── 阶段执行者（executor）────────────────────────────────
//
// `executor: { type, data }` 是**判别式联合**，与仓里另外三处同一形状
// （`compaction.ts` 的 `mode` / `modeData`、`ToolResultPolicySchema` 的 `render` / `renderData`）：
// **公共字段与 `type` 平级，该 type 私有的整包装进 `data`**（换 type 就换一整包）。
// 归属在结构里，不靠注释：`type: human` 时压根没有 `data` 这个位置，
// 于是「人阶段配了 instruction，永不生效」这类错**在 schema 层就写不出来**。
//
// 定稿见 `docs/plans/2026-12-08-stage-executor.md`（u208 / u211 / u212）。

/** `type: bot` 的用哪个 bot：`owner` = 复用 room 的 owner bot（它记得整个 run）；`new` = 为这段专建一个 */
export type StageBotUse = 'owner' | 'new';

/** bot 阶段私有的那一包 */
export interface StageBotData {
    /** 缺省 `owner`（读时归一成 owner）。给了就落进 yaml，因为「这个节点是不是专建 bot」得看得见 */
    readonly use?: StageBotUse;
    /** **必填** —— 没有它 bot 不知道干什么，而起跑前校验不出来就是「起跑才发现」 */
    readonly instruction: string;
}

/**
 * 阶段由谁执行。**只有三种**（`type` 是唯一判别键）。
 *
 * · `bot`   —— 机器人干，干完自动进下一段；
 * · `human` —— 人审批（提交 / 打回固定套路），**没有 data**：人没有可指令的东西；
 * · `end`   —— 终态，**虚拟节点**：不建 bot、不执行，只是「这条序列走完了」的落点。
 */
export type StageExecutor =
    | { readonly type: 'bot'; readonly data: StageBotData }
    | { readonly type: 'human' }
    | { readonly type: 'end' };

export type StageExecutorType = StageExecutor['type'];

export interface FlowStage {
    readonly id: string;
    /** 展示名（实现 / 评审 / 验证 / 结束） */
    readonly name: string;
    /** 谁执行这段（判别式联合；缺省 / 漏写由 `validateStages` 拦住） */
    readonly executor: StageExecutor;
}

/** 三种 type 的取值（校验用；也是「归一出 type」的唯一判据） */
export const STAGE_EXECUTOR_TYPES: readonly StageExecutorType[] = ['bot', 'human', 'end'];

/**
 * run 只有 5 个状态（2026-12-05 用户定的口径）。
 *
 * 没有 done（bot 干完是事件不是状态）、没有 held（并进 pending）、没有 waiting / blocked
 * （都是 pending 的不同原因）。节点状态是派生的，不进这里。
 */
/**
 * run 的生命周期状态。
 *
 * 2026-12-06（u34）对齐业界：把 `failed` 从「pending 的一个原因」提升为**独立状态**。
 * 原先是 `status='pending' && reason='failed'` 两处一起看才判得出「失败了」——
 * 每个调用方都得知道这个组合（库里 4 处读取点各写一遍），而业界（GitHub Actions /
 * Argo / Temporal）都是 `failed` 独立成一档。
 *
 * 于是：
 *   queued    建好了还没轮到
 *   running   在跑
 *   pending   停住等人（原因见 FlowReason：走到人阶段 / 手动挡 / 没交结论 / 干了活还没收尾）
 *   completed 走完所有阶段
 *   failed    某一步失败（工具挂 / 模型错 / 超时），需要人决定重试还是放弃
 *   cancelled 人取消
 *
 * 没有 done（bot 干完是事件不是状态）、没有 held / waiting / blocked（并进 pending）。
 * 阶段级状态是派生的，不进这里。
 */
export type FlowRunStatus = 'queued' | 'running' | 'pending' | 'completed' | 'failed' | 'cancelled';

/**
 * pending 的原因（只有 status=pending 时有意义）。
 *
 * 注意 `failed` **不在**这里了（u34）：失败已经是一个独立状态。
 * 但 `failed` 仍留在 `FlowReason` 里，因为它还用来标**阶段级**的失败原因
 * （`FlowStepRun.status === 'failed'`）—— 那是另一层，见 flow_step_runs.status。
 *
 *   not_started  还没开始
 *   human_stage  走到了人 / 动作阶段（本来就等人）
 *   manual       手动挡：bot 干完不能提交，等人放行
 *   no_report    bot 跑完但没交结论（缺一个 submit_step_result）
 *   failed       失败（保留：run 级已提成 status，这里仍给阶段级用）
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
    /**
     * start / advance / back / cancel / complete / push-spec / **nudge**
     *
     * `push-spec` = 人把新的流程定义推给了这条 run（2026-12-06 u152）：
     * 它的 `stages` 快照被替换成新 spec，历史要留痕 —— 否则事后看「为什么这一步重跑了」
     * 找不到原因（看起来像凭空回到上一个阶段）。
     *
     * `nudge` = 引擎**追问**（u217）：这个阶段那一轮结束了，但 bot 没交 `submit_step_result`，
     * 于是又去问它一次。有这条才回答得出「这一步被追问过几次」—— 只发消息不留痕的话，
     * 事后只看到房间里忽然多了一句话，判断不出是重试、打回还是追问。
     */
    readonly action: 'start' | 'advance' | 'back' | 'cancel' | 'complete' | 'push-spec' | 'nudge';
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
    /**
     * 这条 run 用的是哪份 **spec**（可编辑的流程定义）。
     *
     * 2026-12-06 从 `templateId` 改名（u153）。用户原话：
     *   「不是模版，应该叫 spec。模版的意思是套出来就和模版没关系了吧？」
     * 两者语义完全不同 —— 模版套出来就断开了，而 spec 改了可以**推送**回在跑的 run。
     * 名字叫模版会让人以为「改了不影响」，那正是我们要避免的误解。
     */
    readonly specId: string;
    /**
     * 起点用的第几版定义；0 = 不知道（2026-12-06 u168）。
     *
     * 为什么要有它：定义改成「目录 + 版本」后，「这条 run 用哪一版」**从快照反推不出来**
     * （两版可能只差一个字，也可能被手改回原样）。用户要求「运行时显示所用 spec 的版本」，
     * 所以起 run / 推送时把版本号明确写下来。存量 run 一律 0，界面显示成 `—` ——
     * 回填一个假版本号比写 0 更坏。
     */
    readonly specVersion: number;
    /**
     * 启动那一刻的 **spec 快照**。
     *
     * 为什么是快照而不是引用（用户 2026-12-06）：
     *   「快照的目的是给调测 flow 留出空间，不要改一下、改错了，影响现有流程。」
     * 改 spec 不动这里；**推送**（`FlowHost.pushSpec`）才替换它。
     */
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
    /**
     * 这个 run 的**唯一** bot（一房一 bot 一 session，2026-12-11 用户裁）。
     *
     * 以前是「阶段 → bot」的映射（`Record<stageId, botId>`），因为当时的设计是「一个节点一个
     * bot」；u198 之后阶段只是同一个 bot 的不同要求，映射里每个 key 都指向同一个 id ——
     * 多出来的只是「谁在跑这一阶段」的假象（实测生产 12 条 run 里 11 条映射值全同）。
     * 现在只存一个 id：阶段由 `currentStage` 表达，执行者永远是它。
     */
    readonly botId: string;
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

/** 一条 spec：可编辑的阶段序列 + 版本号 */
export interface FlowSpec {
    readonly id: string;
    readonly name: string;
    readonly stages: readonly FlowStage[];
    /** 内置的不能删（可以改阶段 —— 「以库里为准」正是改的意义） */
    readonly builtin: boolean;
    /** 每次保存 +1；推送时用来比对「对方是不是已经最新」（u152） */
    readonly version: number;
    readonly createdAt: number;
    readonly updatedAt: number;
}

export interface FlowSpecInput {
    readonly id: string;
    readonly name: string;
    readonly stages: readonly FlowStage[];
}

/**
 * 把一个「阶段形状的东西」归一成 `StageExecutor`（纯函数、永不抛）。
 *
 * 认两种形状：
 *   ① 新形状 `{ executor: { type, data } }`；
 *   ② **旧形状**（存量 spec.yaml / 存量 `flow_runs.stages` 快照）：`actor` / `advance` /
 *      `instruction` 三个平铺字段 —— `actor: bot` → bot、`actor: human|action` → human
 *      （`action` 并入 human：代码里两者走完全同一个分支，只差一句提示文案）。
 *
 * 返回 `undefined` = **什么可辨的东西都没有**（连 `executor` 与 `actor` 都缺）：
 * 校验层拿它报「这一阶段没写 executor」，读侧拿它兑底成 human（不静默造一个没指令的 bot）。
 *
 * 为什么归一只有一个入口：读快照 / 读 spec 文件 / 读 RPC 入参三条路都要它，
 * 各自写一份的下场与这次治的病一样（改一处漏一处）。
 */
export function stageExecutorOf(raw: unknown): StageExecutor | undefined {
    if (typeof raw !== 'object' || raw === null) return undefined;
    const item = raw as Record<string, unknown>;
    /*
     * ① 新形状：`executor` 在。
     *
     * `type` 不合法 / `data` 缺失时只取 `type`，**不在读侧悄悄纠成别的 type** ——
     * 读侧静默纠错的话，人在 yaml 里写错的东西永远不会被校验层说出来（校验层读的是同一份
     * `stageExecutorOf`，它就再也看不到「原本是什么」了）。差的那部分交给 `validateStages` 报。
     */
    const rawExecutor = item['executor'];
    if (typeof rawExecutor === 'object' && rawExecutor !== null) {
        const exec = rawExecutor as Record<string, unknown>;
        const type = exec['type'];
        if (type === 'end') return { type: 'end' };
        if (type === 'human') return { type: 'human' };
        if (type === 'bot') {
            const data = exec['data'];
            const bag = typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {};
            const use = bag['use'];
            const instruction = bag['instruction'];
            return {
                type: 'bot',
                data: {
                    ...(use === 'owner' || use === 'new' ? { use } : {}),
                    instruction: typeof instruction === 'string' ? instruction : '',
                },
            };
        }
        // `type` 写错（如 `action` / 空）：**当人阶段**收着，不造一个没指令的 bot
        return { type: 'human' };
    }
    /*
     * ② 旧形状（存量 spec.yaml 与存量 run 快照）：三个平铺字段。
     *
     * `actor: human` 与 `actor: action` 走同一个分支（见 `docs/plans/2026-12-08-stage-executor.md` §3.1），
     * `advance` 不再读：它一直是「type 的第二份真源」，旧数据里零反例。
     */
    const rawActor = item['actor'];
    if (rawActor === 'bot') {
        return {
            type: 'bot',
            data: { instruction: typeof item['instruction'] === 'string' ? item['instruction'] : '' },
        };
    }
    if (rawActor === 'human' || rawActor === 'action') return { type: 'human' };
    return undefined;
}

/** 这一阶段是不是机器人干（唯一判据；别处不要再写 `actor === 'bot'` 那种第二份真源） */
export function isBotStage(stage: FlowStage): boolean {
    return stage.executor.type === 'bot';
}

/** 终态（虚拟节点）：不建 bot、不启动、不占席位 */
export function isEndStage(stage: FlowStage): boolean {
    return stage.executor.type === 'end';
}

/** bot 阶段要用的那个 bot 是复用 room 的 owner，还是为这段专建一个（缺省 owner） */
export function stageBotUse(stage: FlowStage): StageBotUse {
    return stage.executor.type === 'bot' ? (stage.executor.data.use ?? 'owner') : 'owner';
}

/** bot 阶段的提示词（人 / 终态阶段没有；调用方不必自己判 type） */
export function stageInstruction(stage: FlowStage): string {
    return stage.executor.type === 'bot' ? stage.executor.data.instruction : '';
}

/**
 * 校验一份阶段序列，返回人话错误列表（空数组 = 合法）。
 *
 * 为什么在存储层校验而不是界面层：spec 可以经 RPC 改、将来也能从文件导入，
 * 每个入口自己校验一遍必然漏。**这是唯一一道门。**
 *
 * 入参是**原始形状**（可能是新形状、也可能是旧形状）：校验必须看得见人真正写下的东西
 * —— 先归一成 `executor` 再校验的话，「人阶段配了 data」这种错就被归一吞掉了（u211）。
 */
export function validateStages(stages: readonly unknown[]): string[] {
    const errors: string[] = [];
    if (stages.length === 0) {
        errors.push('阶段序列不能为空');
        return errors;
    }
    const seen = new Set<string>();
    for (const [index, raw] of stages.entries()) {
        const at = `第 ${String(index + 1)} 段`;
        const item = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
        const id = item['id'];
        if (typeof id !== 'string' || id.trim() === '') {
            errors.push(`${at}：id 不能为空`);
        } else if (!/^[a-z][a-z0-9_-]{0,23}$/.test(id)) {
            errors.push(`${at}：id 只能小写字母开头，限 a-z 0-9 _ -（≤24 字），当前是「${id}」`);
        } else if (seen.has(id)) {
            errors.push(`${at}：id「${id}」重复了（阶段 id 必须唯一，推进靠它认阶段）`);
        } else {
            seen.add(id);
        }
        const name = item['name'];
        if (typeof name !== 'string' || name.trim() === '') {
            errors.push(`${at}：名字不能为空`);
        }
        const label = typeof id === 'string' && id !== '' ? `「${id}」` : '';
        const executor = item['executor'];
        /*
         * 旧形状（`actor` 平铺）**照样收**：存量 spec.yaml 与存量 run 快照都是它，
         * 迁移策略是「读时兼容、不改人的文件」（定稿 §4.1）。所以这里只有在
         * **两种形状都没写**时才报「没配 executor」。
         */
        if (typeof executor !== 'object' || executor === null) {
            if (item['actor'] === undefined) {
                errors.push(
                    `${at}${label}：没配 executor —— 要写 \`executor: { type: bot | human | end }\`` +
                        '（省略与「终点」分不开，所以必须显式写）',
                );
                continue;
            }
            // 旧形状：类型与提示词的判据与下面同一份，只是取值位置不同
            const legacyBot = item['actor'] === 'bot';
            if (legacyBot && (typeof item['instruction'] !== 'string' || item['instruction'].trim() === '')) {
                errors.push(`${at}${label}：bot 阶段必须写 instruction（否则这一步的 bot 不知道要干什么）`);
            }
            if (!legacyBot && item['instruction'] !== undefined) {
                errors.push(
                    `${at}${label}：人阶段没有可指令的东西 —— \`instruction\` 只是 bot 阶段的字段，` +
                        '写在这里永不生效；要留说明请写进需求文档或验收项',
                );
            }
            continue;
        }
        const exec = executor as Record<string, unknown>;
        const type = exec['type'];
        if (type !== 'bot' && type !== 'human' && type !== 'end') {
            errors.push(`${at}${label}：executor.type 只能是 bot / human / end，当前是「${String(type)}」`);
            continue;
        }
        const data = exec['data'];
        const hasData = data !== undefined && data !== null;
        if (type !== 'bot') {
            /*
             * 人 / 终态阶段**不许有 data**。
             *
             * 这正是 type+data 形状要治的病：全平铺时「人阶段配了 instruction」schema 能过、
             * YAML 能读，语义是错的，要到运行时才发现「永不生效」。多一层嵌套后这个位置
             * 根本不存在 —— schema 层就写不出来，校验层再说一遍人话。
             */
            if (hasData) {
                errors.push(
                    `${at}${label}：${type === 'human' ? '人阶段没有可指令的东西' : '终态阶段不执行任何东西'}` +
                        ' —— 不能配 `executor.data`',
                );
            }
            if (type === 'end') {
                if (index !== stages.length - 1) {
                    errors.push(`${at}${label}：end 是走完的落点，只能是最后一段`);
                }
            }
            continue;
        }
        // ── type: bot ──
        if (!hasData || typeof data !== 'object') {
            errors.push(`${at}${label}：bot 阶段必须写 \`executor.data.instruction\`（否则这一步的 bot 不知道要干什么）`);
            continue;
        }
        const bag = data as Record<string, unknown>;
        if (typeof bag['instruction'] !== 'string' || bag['instruction'].trim() === '') {
            errors.push(`${at}${label}：bot 阶段必须写 instruction（否则这一步的 bot 不知道要干什么）`);
        }
        const use = bag['use'];
        if (use !== undefined && use !== 'owner' && use !== 'new') {
            errors.push(`${at}${label}：executor.data.use 只能是 owner / new（缺省 owner），当前是「${String(use)}」`);
        }
    }
    return errors;
}

/**
 * 把任意来源的阶段序列归一成**新形状**（纯函数、永不抛）。
 *
 * 三个来源都要它：`flow_specs.stages`（库里）、`flow_runs.stages`（存量 run 快照）、
 * spec.yaml（磁盘）。旧形状由 `stageExecutorOf` 认，于是「旧文件不改也能推进」。
 */
export function parseStages(value: unknown): FlowStage[] {
    if (!Array.isArray(value)) return [];
    const out: FlowStage[] = [];
    for (const raw of value) {
        if (typeof raw !== 'object' || raw === null) continue;
        const item = raw as Record<string, unknown>;
        if (typeof item['id'] !== 'string' || item['id'] === '') continue;
        out.push({
            id: item['id'],
            name: typeof item['name'] === 'string' && item['name'] !== '' ? item['name'] : item['id'],
            /*
             * 两种形状都认不出来时兑底成 `human`：**不静默造一个没指令的 bot** ——
             * 那种兑底会让一条坏数据变成「一个永远在等人、但看着像在跑的节点」（u186 那类病）。
             * 人阶段至少停下来、界面说「等你」。
             */
            executor: stageExecutorOf(item) ?? { type: 'human' },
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

/**
 * 一个 run 投影成**工作流 room 的 `data`** —— 唯一一处这么投影。
 *
 * 为什么要有这个函数（2026-12-06，导航树挂回任务下）：`listRooms` 里那份手写的
 * `data: { title, taskId, runId, flow, currentStage }` 已经腐烂两处：
 *   · `taskId` —— 该列被迁移 055 删掉了，`String(undefined)` 于是恒为字符串
 *     `"undefined"`。侧栏按 `data.taskId === task.id` 找子行**永远找不到** →
 *     「工作流挂不回任务下」（本次需求的直接成因）。
 *   · 状态 —— 一个字段都没投影（`status / reason / gear / 阶段进度`），侧栏那行只能
 *     是个没有状态的灰条（用户 2026-12-06：「workflow room 的状态也要提示出来，
 *     和任务的提示类似，要完整提示」）。
 *
 * 所以投影收成一份，三条路共用：启动时 `listRooms` 的全量重建、`flow.start` 建房、
 * 以及跑起来之后 `FlowHost.syncRoom` 的增量刷新。各写一份的话改一个字段必然漏一处 ——
 * 这次就是这么漏的。
 *
 * 只放**定位与显示**要用的：`flow_runs` 仍是阶段 / 文档 / 验收项的真源，这里不复制正文。
 */
export function flowRoomData(run: FlowRun): Record<string, unknown> {
    const known = stageIndex(run.stages, run.currentStage);
    const current = known < 0 ? undefined : run.stages[known];
    /**
     * 跑到第几段。
     *
     * `currentStage === null` 有两种处境，**不能都算 0**（2026-12-06 评审实测：完成的那次
     * 在侧栏上显示成「0/4」，看着像还没开始，与本需求「要完整提示」相悖）：
     *   · 收尾了（completed / cancelled）→ 全部走完，`stageTotal`；
     *   · 还没开始（queued）→ 0。
     * 其余未收尾却没有当前阶段的情况（数据脏了）给 0 —— 宁可说「不知道在哪」，不要谎报走完。
     */
    const finished = run.status === 'completed' || run.status === 'cancelled';
    const index = known >= 0 ? known + 1 : finished ? run.stages.length : 0;
    return {
        title: run.title,
        // 对外地址用 runId（`/workflow/<runId>`，room 自己那个 uuid 不进地址）
        runId: run.id,
        /**
         * 同一个 id 的**旧名字**，只给还在读它的两处（`apps/diy2/server/app.ts` 的成员自愈
         * 与「默认对话对象 = 当前阶段 bot」）。
         *
         * 为什么不能只有 `runId`（2026-12-06 评审实测回归）：投影改名之后那两处读到的恒为
         * `undefined`，于是**在工作流房间不带 @ 说话会退回任务助手**、@ 人的成员自愈也不再跑。
         * 这正是本提交要治的病「改一个字段漏一处」——手写投影的问题不在字段少，在于**没人
         * 知道还有谁在读它**。这里两个名字都写，等那两处改成读同一个入口（`runId`）再删旧的；
         * 删的时候会红在测试上，不会红在用户的房间里。
         */
        flowRunId: run.id,
        flow: true,
        // 归属：侧栏靠它把这一行挂到父容器下面（task 或 project）
        ownerType: run.ownerType,
        ownerId: run.ownerId,
        // 状态三件套：status 说大态、reason 说「为什么停」、gear 说「bot 能不能自己往下推」
        status: run.status,
        reason: run.reason,
        gear: run.gear,
        currentStage: run.currentStage,
        // 阶段名与「第几段 / 共几段」：侧栏那行要能说出「卡在哪」，光一个 status 不够
        ...(current === undefined ? {} : { currentStageName: current.name }),
        stageIndex: index,
        stageTotal: run.stages.length,
        round: run.round,
        acceptanceTotal: run.acceptance.length,
        acceptanceDone: run.acceptance.filter((item) => item.humanDone).length,
    };
}
