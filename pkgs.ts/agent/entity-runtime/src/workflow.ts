// workflow.ts —— 工作流的两张表：**定义**（共享模板）与**实例**（绑目标的一次运行）。
//
// ── 用户口径（2026-12-01）────────────────────────────────────────
// ① 工作流分「定义」和「工作流本身」两个概念：定义是共享模板，实例是绑某个目标的一次运行；
// ② **步骤即 bot**：建步骤 = 建一个同名 bot（`id` 既是步骤名也是 bot 名），各自 session 1:1，
//    不单独选 bot；删步骤 = 归档 bot（不真删 —— 历史消息要能解释）；
// ③ 步骤可随时增删，步骤里只填**指令**（`instruction`）；
// ④ 规则只有三条：谁先执行、谁后执行、可打回；打回**不设上限**。
//
// ── 为什么实例要存 `template_snapshot` 与 `step_bots` ──────────────
// 定义是可改的共享模板，实例必须能回答「我启动那一刻流程长什么样、每一步用的是哪个 bot」：
//   · `template_snapshot` —— 改模板不动已在跑的实例（否则历史步骤会凭空变形）；
//   · `step_bots`         —— 删掉 `review` 再建一个同名 `review` 是**另一个 bot**，
//     只按名字找会把历史指向错人（同名不代表同一个）。
//
// ── 为什么不用老 flow 包 ────────────────────────────────────────
// 用户明确「老 flow 只做概念参考，不做实现依据」。这里没有边、没有 guard 表达式、
// 没有参数层、没有折线 —— 只有「有序步骤 + 游标 + 轮次」。

import type { DbLike } from './artifacts.js';

/**
 * 一个节点的**能力集合**（2026-12-04 简化定形）。
 *
 * 为什么不是 kind/type：所有节点都由 bot 执行，人通过 approval 参与、action 是工具不是节点。
 * 2026-12-04 用户定：**去掉拆合**（`)split` / `join`）—— 模板只描述「每个工作项走一遍」，
 * 「整批 / 逐项」这两段概念随之消失。剩下真正需要声明的只有两类：
 *   · `tools`    —— 额外工具（跑测试、gh pr、读写文件…）
 *   · `approval` —— 完成前要人批一下（发 ask 卡片）
 */
export interface WorkflowAbilities {
    readonly tools?: readonly string[];
    /** 完成前等人批（发审批卡，人批完才继续） */
    readonly approval?: boolean;
}

/** 一步：`id` 同时是步骤名与 bot 名（「步骤即 bot」的唯一标识） */
export interface WorkflowStep {
    readonly id: string;
    /** 这一步的指令（会进 bot 的提示词）；空串不合法 */
    readonly instruction: string;
    /** 能力集合（可省 = 只拿默认工具、不拆不合不审批） */
    readonly abilities?: WorkflowAbilities;
}

/**
 * 实例状态。
 *
 * `awaiting` = **待人验收**（2026-12-04 需求批次模型）：所有需求都被满足（每条需求被覆盖、
 * 覆盖它的工作项全部 pass），但人还没对着需求清单批完。批完才 `completed`。
 */
export const WORKFLOW_STATUSES = ['running', 'awaiting', 'paused', 'blocked', 'completed', 'cancelled'] as const;
export type WorkflowRunStatus = (typeof WORKFLOW_STATUSES)[number];

/**
 * 一条需求（2026-12-04 需求批次模型）：**这次运行要满足的一件事**。
 *
 * 审（bot 的 review 节点）与验（人对需求清单）看的都是它 —— 工作项只是实现它的零件。
 * `accept` = 验收条件，评审和验收都对照这一句。
 */
export interface Requirement {
    readonly id: string;
    /** 满足什么（一句话） */
    readonly title: string;
    /** 怎么算满足（验收条件） */
    readonly accept: string;
    /**
     * 人显式放弃这条需求（2026-12-04）。丢弃 ≠ 删除：留在清单里、覆盖它的工作项跟着 dropped，
     * 记录还在 —— 这样「这条为什么没做」以后查得到，而不是让对应关系悄悄漂移。
     */
    readonly dropped?: boolean;
    /**
     * 人验收结论（run 进入 awaiting 后，人对着需求清单逐条批）：pass / reject。
     * reject 的会让覆盖它的工作项重做（见 server 的 accept）。
     */
    readonly verdict?: 'pass' | 'reject';
}

/** 一次运行的需求边界：目的 + 需求清单（启动时定死；要改 = 另起一次 run） */
export interface WorkflowBrief {
    /** 目的：一句话说清这批要达成什么 */
    readonly objective: string;
    /** 需求清单（至少 1 条；启动时校验每条都有工作项覆盖） */
    readonly requirements: readonly Requirement[];
}

/**
 * 一个工作项（2026-12-04 简化后：**平铺，不再是一棵树**）。
 *
 * 拆合逻辑去掉之后，工作项就是「启动时手给的那几条」—— 每条走完模板的所有节点，
 * 全部通过 = 完成。没有 children、没有「叶子」概念，调度就是一张平铺的循环表。
 *
 * · **不存状态**：它走到哪，由它在 step_runs 里的最新一条执行记录推出来 —— 两份状态迟早打架。
 */
export interface WorkItem {
    readonly id: string;
    readonly title: string;
    /** 给这一步 bot 的指令（与模板步骤的 instruction 同性质） */
    readonly instruction: string;
    /**
     * 这个工作项服务哪几条需求（`brief.requirements[].id`；2026-12-04 需求批次模型）。
     * 空数组 = 纯执行分解（老数据 / 没声明需求来源）。
     */
    readonly covers?: readonly string[];
    /**
     * 人裁决「这一项不要了」：卡住后可以选择丢弃它继续做其余的。
     * 丢弃 ≠ 删除：它仍在列表里（记录、清理依据都还在），只是调度跳过它。
     */
    readonly dropped?: boolean;
}

/** 一次节点执行的结局。`reject` 走控制流回上游；`failed` 才是执行失败（会卡住 barrier） */
export type StepRunStatus = 'queued' | 'running' | 'waiting' | 'completed' | 'failed';

/**
 * 一次执行记录：**某个工作项 × 某个工作流节点**跑了一遍。
 *
 * ── 术语（2026-12-03 用户问「step_runs 是 bot session 的 step 还是工作流的」）──
 *
 * 这里的 step **只指工作流节点**（模板里的 dev / review / plan / agg），跟 agent 单轮里
 * 「最多调用几次工具」（`maxSteps`）没有任何关系。同一行里：
 *   · 表名 `step_runs`（步）与列名 `node_id`（节点）是同一个东西的两个叫法 —— 历史遗留；
 *   · 代码里 **新写的接口一律叫 node**（`nodeId` / `nodeBots` / `nextNodeAction`），
 *     `step` 只在既有列名 / 表名 / 模板字段（`steps`）里保留，不再扩散；
 *   · 界面中文统一说「节点」，不说「步骤」「第几步」。
 *
 * 真的把表改名（`step_runs` → `node_runs`）要一次迁移 + 全仓引用改名，收益是清晰度、
 * 成本是碰所有读路径 —— 等 stateOf 那一轮重构一起做，别单独动。
 */
export interface StepRun {
    readonly id: string;
    readonly runId: string;
    /** 节点 id（run 级节点不带 unitId，unit 级节点 = 模板步骤） */
    readonly nodeId: string;
    readonly unitId: string | null;
    readonly status: StepRunStatus;
    /** 每次执行尝试（重试 / 模型报错都追加，不产生新 StepRun） */
    readonly attempts: readonly { at: number; reason?: string }[];
    /** 结构化输出：`value`（verdict/route）+ `artifacts`（引用） */
    readonly output: { value?: unknown; artifacts?: readonly unknown[] } | null;
    /** 发起这次执行时发出去的 prompt 快照（重放 / 对比时不用翻 room 消息） */
    readonly input: string | null;
    readonly startedAt: number;
    /** 收尾时间；null = 还没结束 */
    readonly finishedAt: number | null;
    readonly updatedAt: number;
}

export interface WorkflowTemplate {
    id: string;
    name: string;
    steps: WorkflowStep[];
    /** 内置模板：可复制编辑，但不可删（现在只有一个 `dev-review`） */
    builtin: boolean;
    createdAt: number;
}

export interface WorkflowRun {
    id: string;
    taskId: string;
    /** 短标题（列表 / 房间标题 / 面包屑用；2026-12-04 起自成一个字段，不再从工作项标题凑） */
    title: string;
    /** 绑定的目标（`task_units.id` 顶层那条）；null = 2026-12-02 起的解耦 run（输入是 speech） */
    goalId: string | null;
    /** 启动时人写的那段需求原文（`/workflow/<模板> <这段话>`）；null = 老 run / 从目标启动 */
    speech: string | null;
    /** 需求边界（目的 + 需求清单，2026-12-04 需求批次模型）；null = 老 run */
    brief: WorkflowBrief | null;
    templateId: string;
    /** 启动那一刻的步骤（快照）：改模板不动它 */
    steps: WorkflowStep[];
    /** 每步实际用的 bot（步骤 id → bot id）—— 同名步骤重建后指向不同 bot */
    stepBots: Record<string, string>;
    /** 当前步骤 id；null = 还没开始 */
    cursor: string | null;
    /** 打回次数（不设上限，只用于显示「第 N 轮」） */
    round: number;
    status: WorkflowRunStatus;
    /** 工作流自己的 room（独立 room 方案）；null = 还没建 */
    roomId: string | null;
    /** 这次运行的工作项（启动时手给的 N 条，平铺） */
    items: readonly WorkItem[];
    startedAt: number;
    updatedAt: number;
}

/** 步骤 id 的合法形状：小写字母开头，小写英文 / 数字 / `-` / `_`，≤24 */
const STEP_ID = /^[a-z][a-z0-9_-]{0,23}$/;

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 校验并规范化 steps。**失败即抛**（不静默丢步）—— 少一步等于流程少一环，
 * 悄悄吞掉只会让人对着一个「跑完了但没审」的实例发愣。
 */
export function parseSteps(value: unknown, path = 'steps'): WorkflowStep[] {
    if (!Array.isArray(value)) throw new Error(`${path} 应为数组`);
    if (value.length === 0) throw new Error(`${path} 至少要一步`);
    const seen = new Set<string>();
    return value.map((item, i) => {
        if (!isObject(item)) throw new Error(`${path}[${String(i)}] 应为对象`);
        const id = typeof item.id === 'string' ? item.id.trim() : '';
        const instruction = typeof item.instruction === 'string' ? item.instruction.trim() : '';
        if (!STEP_ID.test(id)) {
            throw new Error(`${path}[${String(i)}].id 不合法（小写字母开头、小写英文/数字/-_、≤24）：${JSON.stringify(item.id)}`);
        }
        if (seen.has(id)) throw new Error(`${path} 里步骤 id 重复：${id}（步骤名 = bot 名，必须唯一）`);
        seen.add(id);
        if (instruction === '') throw new Error(`${path}[${String(i)}].instruction 不能为空（这一步要干什么）`);
        return { id, instruction, ...(abilitiesOf(item) === undefined ? {} : { abilities: abilitiesOf(item)! }) };
    });
}

/**
 * 解析能力集合。2026-12-03 之前的老写法（`kind: 'plan'` / `abilities.split` /
 * `abilities.join`）**一律忽略** —— 拆合已去掉（2026-12-04），旧模板加载时也只是
 * 少一个能力，不报错。
 */
function abilitiesOf(item: Record<string, unknown>): WorkflowAbilities | undefined {
    const raw = isObject(item.abilities) ? item.abilities : undefined;
    const abilities: { tools?: readonly string[]; approval?: boolean } = {};
    const tools = raw?.tools;
    if (Array.isArray(tools)) {
        const list = tools.filter((tool): tool is string => typeof tool === 'string' && tool.trim() !== '');
        if (list.length > 0) abilities.tools = list;
    }
    if (raw?.approval === true || item.kind === 'hold') abilities.approval = true;
    return Object.keys(abilities).length === 0 ? undefined : abilities;
}

function toTemplate(row: Record<string, unknown>): WorkflowTemplate {
    return {
        id: String(row['id']),
        name: String(row['name']),
        steps: parseSteps(JSON.parse(String(row['steps']))),
        builtin: Number(row['builtin']) === 1,
        createdAt: Number(row['created_at']),
    };
}

function toRun(row: Record<string, unknown>): WorkflowRun {
    const stepBots = JSON.parse(String(row['step_bots'])) as Record<string, unknown>;
    const bots: Record<string, string> = {};
    for (const [step, bot] of Object.entries(stepBots)) {
        if (typeof bot === 'string' && bot !== '') bots[step] = bot;
    }
    const status = String(row['status']);
    return {
        id: String(row['id']),
        taskId: String(row['task_id']),
        // 老数据没有 title：回退到 speech（再不行留空，由调用方用第一条工作项兜）
        title:
            typeof row['title'] === 'string' && row['title'].trim() !== ''
                ? row['title']
                : typeof row['speech'] === 'string'
                  ? row['speech'].trim().slice(0, 20)
                  : '',
        goalId: typeof row['goal_id'] === 'string' && row['goal_id'] !== '' ? row['goal_id'] : null,
        speech: typeof row['speech'] === 'string' && row['speech'] !== '' ? row['speech'] : null,
        brief: parseBrief(row['brief']),
        templateId: String(row['template_id']),
        steps: parseSteps(JSON.parse(String(row['template_snapshot']))),
        stepBots: bots,
        cursor: typeof row['cursor'] === 'string' && row['cursor'] !== '' ? row['cursor'] : null,
        round: Number(row['round']),
        status: (WORKFLOW_STATUSES as readonly string[]).includes(status) ? (status as WorkflowRunStatus) : 'running',
        roomId: typeof row['room_id'] === 'string' && row['room_id'] !== '' ? row['room_id'] : null,
        items: parseItems(row['work_set']),
        startedAt: Number(row['started_at']),
        updatedAt: Number(row['updated_at']),
    };
}

/** `work_set` 列 → WorkSet（坏 JSON / 空值都当「没有」） */
function parseItems(raw: unknown): WorkItem[] {
    if (typeof raw !== 'string' || raw === '') return [];
    try {
        const data = JSON.parse(raw) as unknown;
        // 兼容两种落盘形态：老的 `{status, items}` 与新的裸数组
        const list = Array.isArray(data) ? data : ((data as { items?: unknown } | null)?.items ?? []);
        return toItems(list);
    } catch {
        return [];
    }
}

/** `brief` 列 → WorkflowBrief（坏 JSON / 空值都当「没有」） */
function parseBrief(raw: unknown): WorkflowBrief | null {
    if (typeof raw !== 'string' || raw === '') return null;
    try {
        const data = JSON.parse(raw) as { objective?: unknown; requirements?: unknown };
        const objective = typeof data.objective === 'string' ? data.objective.trim() : '';
        if (!Array.isArray(data.requirements)) return null;
        const requirements: Requirement[] = [];
        for (const item of data.requirements) {
            if (typeof item !== 'object' || item === null) continue;
            const row = item as {
                id?: unknown;
                title?: unknown;
                accept?: unknown;
                dropped?: unknown;
                verdict?: unknown;
            };
            if (typeof row.id !== 'string' || typeof row.title !== 'string' || typeof row.accept !== 'string') continue;
            requirements.push({
                id: row.id,
                title: row.title,
                accept: row.accept,
                ...(row.dropped === true ? { dropped: true } : {}),
                ...(row.verdict === 'pass' || row.verdict === 'reject' ? { verdict: row.verdict } : {}),
            });
        }
        return requirements.length === 0 ? null : { objective, requirements };
    } catch {
        return null;
    }
}

function toItems(raw: unknown): WorkItem[] {
    if (!Array.isArray(raw)) return [];
    const out: WorkItem[] = [];
    for (const item of raw) {
        if (typeof item !== 'object' || item === null) continue;
        const row = item as {
            id?: unknown;
            title?: unknown;
            instruction?: unknown;
            dropped?: unknown;
            covers?: unknown;
            /** 老数据（拆合时代）的 children：平铺时把子项提上来，父项只是一个分组名 */
            children?: unknown;
        };
        if (typeof row.id !== 'string' || typeof row.title !== 'string' || typeof row.instruction !== 'string') {
            continue;
        }
        out.push({
            id: row.id,
            title: row.title,
            instruction: row.instruction,
            ...(Array.isArray(row.covers)
                ? { covers: row.covers.filter((id): id is string => typeof id === 'string' && id !== '') }
                : {}),
            ...(row.dropped === true ? { dropped: true } : {}),
        });
        // 兼容：老 run 的 children 直接提为同级（父项本身不执行，只保留它的标题作记录）
        out.push(...toItems(row.children));
    }
    return out;
}

/**
 * 内置模板「两步开发」（dev → review）。
 *
 * 为什么单独一个函数：migration 038 只在**建表**时插一次，而新库是 `createSchema` 建的表
 * （038 的 `done` 判据只看表在不在，所以新库会跳过 038）—— 新库因此一条模板都没有。
 * 故 openStore 末尾再幂等兑一次，两个来路都能拿到。
 */
export const BUILTIN_TEMPLATE: { id: string; name: string; steps: WorkflowStep[] } = {
    id: 'dev-review',
    name: '两步开发',
    steps: [
        {
            id: 'dev',
            instruction:
                '按目标的验收口径实现。做完在最后一行写：结论：通过（一句话说清改了什么）。' +
                '如果这是被打回后的修复，先看打回原因，逐条修完再写结论。',
        },
        {
            id: 'review',
            instruction:
                '你是评审，对照目标的验收口径审这次改动（看 diff、跑测试）。' +
                '通过就在最后一行写：结论：通过；否则写：结论：打回（原因，一条一行）。' +
                '不要自己动手改代码。',
        },
    ],
};

/** 幂等插内置模板（已有同 id 就不动 —— 用户可以改它，不该被重启盖回去） */
export function seedBuiltinTemplate(db: DbLike): void {
    db.prepare(
        'INSERT OR IGNORE INTO workflow_templates (id, name, steps, builtin, created_at) VALUES (?,?,?,1,?)',
    ).run(BUILTIN_TEMPLATE.id, BUILTIN_TEMPLATE.name, JSON.stringify(BUILTIN_TEMPLATE.steps), Date.now());
}

export function listTemplates(db: DbLike): WorkflowTemplate[] {
    const rows = db.prepare('SELECT * FROM workflow_templates ORDER BY builtin DESC, created_at ASC').all() as Record<
        string,
        unknown
    >[];
    return rows.map(toTemplate);
}

export function templateOf(db: DbLike, id: string): WorkflowTemplate | undefined {
    const row = db.prepare('SELECT * FROM workflow_templates WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row === undefined ? undefined : toTemplate(row);
}

/** 建/改模板。`steps` 先过 `parseSteps` —— 非法定义进不了库。 */
export function saveTemplate(
    db: DbLike,
    input: { id: string; name: string; steps: unknown; builtin?: boolean; createdAt?: number },
): WorkflowTemplate {
    if (!STEP_ID.test(input.id)) throw new Error(`模板 id 不合法：${JSON.stringify(input.id)}`);
    const name = input.name.trim();
    if (name === '') throw new Error('模板 name 不能为空');
    const steps = parseSteps(input.steps);
    const createdAt = input.createdAt ?? Date.now();
    db.prepare(
        'INSERT INTO workflow_templates (id, name, steps, builtin, created_at) VALUES (?, ?, ?, ?, ?) ' +
            'ON CONFLICT(id) DO UPDATE SET name = excluded.name, steps = excluded.steps',
    ).run(input.id, name, JSON.stringify(steps), input.builtin === true ? 1 : 0, createdAt);
    return templateOf(db, input.id)!;
}

export function runOf(db: DbLike, id: string): WorkflowRun | undefined {
    const row = db.prepare('SELECT * FROM workflow_runs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row === undefined ? undefined : toRun(row);
}

/**
 * 按 room 反查实例 —— 工作流的 room 一个只跑一个实例；`turn.end` 粘子只知道 roomId，靠它找到 run。
 *
 * 取最新的那条：同一 room 理论上不会有两个 run，但留一条履次要能解释（重跑时复用 room 就会多行）。
 */
export function runByRoom(db: DbLike, roomId: string): WorkflowRun | undefined {
    const row = db
        .prepare('SELECT * FROM workflow_runs WHERE room_id = ? ORDER BY started_at DESC LIMIT 1')
        .get(roomId) as Record<string, unknown> | undefined;
    return row === undefined ? undefined : toRun(row);
}

/** 某个任务下的实例（新→旧）；导航里「任务下挂工作流子节点」就读这条 */
export function listRuns(db: DbLike, taskId: string): WorkflowRun[] {
    const rows = db
        .prepare('SELECT * FROM workflow_runs WHERE task_id = ? ORDER BY started_at DESC')
        .all(taskId) as Record<string, unknown>[];
    return rows.map(toRun);
}

/** 写一条实例（整行 upsert）。`updatedAt` 缺省 = 现在。 */
export function saveRun(
    db: DbLike,
    input: {
        id: string;
        taskId: string;
        /** 短标题（列表展示）；不传 = 从 speech 截 20 字 */
        title?: string;
        /** 需求边界（目的 + 需求清单）；不传 = 保留原值（老 run 为 null） */
        brief?: WorkflowBrief | null;
        goalId?: string | null;
        speech?: string | null;
        templateId: string;
        steps: WorkflowStep[];
        stepBots: Record<string, string>;
        cursor?: string | null;
        round?: number;
        status?: WorkflowRunStatus;
        roomId?: string | null;
        /** 工作项树（启动时写根项、plan 拆分时换掉；不传 = 保留原值） */
        items?: readonly WorkItem[];
        startedAt?: number;
        updatedAt?: number;
    },
): WorkflowRun {
    const steps = parseSteps(input.steps);
    const now = Date.now();
    const status = input.status ?? 'running';
    if (!(WORKFLOW_STATUSES as readonly string[]).includes(status)) throw new Error(`工作流状态不合法：${status}`);
    const cursor = input.cursor ?? null;
    if (cursor !== null && !steps.some((step) => step.id === cursor)) {
        throw new Error(`cursor 指向不存在的步骤：${cursor}（流程只有 ${steps.map((s) => s.id).join(' / ')}）`);
    }
    db.prepare(
        'INSERT INTO workflow_runs ' +
            '(id, task_id, title, goal_id, speech, brief, template_id, template_snapshot, step_bots, cursor, round, status, room_id, work_set, started_at, updated_at) ' +
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
            'ON CONFLICT(id) DO UPDATE SET cursor = excluded.cursor, round = excluded.round, status = excluded.status, ' +
            'room_id = excluded.room_id, step_bots = excluded.step_bots, ' +
            'brief = COALESCE(excluded.brief, workflow_runs.brief), ' +
            'work_set = COALESCE(excluded.work_set, workflow_runs.work_set), updated_at = excluded.updated_at',
    ).run(
        input.id,
        input.taskId,
        (input.title ?? (input.speech ?? '').trim().slice(0, 20)).trim(),
        input.goalId ?? null,
        input.speech ?? null,
        input.brief === undefined || input.brief === null ? null : JSON.stringify(input.brief),
        input.templateId,
        JSON.stringify(steps),
        JSON.stringify(input.stepBots),
        cursor,
        input.round ?? 0,
        status,
        input.roomId ?? null,
        input.items === undefined ? null : JSON.stringify(input.items),
        input.startedAt ?? now,
        input.updatedAt ?? now,
    );
    return runOf(db, input.id)!;
}

/** 一次执行记录 → StepRun */
function toStepRun(row: Record<string, unknown>): StepRun {
    const status = String(row['status']);
    const statuses: readonly StepRunStatus[] = ['queued', 'running', 'waiting', 'completed', 'failed'];
    return {
        id: String(row['id']),
        runId: String(row['run_id']),
        nodeId: String(row['node_id']),
        unitId: typeof row['unit_id'] === 'string' && row['unit_id'] !== '' ? row['unit_id'] : null,
        status: (statuses as readonly string[]).includes(status) ? (status as StepRunStatus) : 'queued',
        attempts: (() => {
            try {
                const raw = JSON.parse(String(row['attempts'] ?? '[]')) as unknown;
                return Array.isArray(raw) ? (raw as { at: number; reason?: string }[]) : [];
            } catch {
                return [];
            }
        })(),
        output: (() => {
            const raw = row['output'];
            if (typeof raw !== 'string' || raw === '') return null;
            try {
                return JSON.parse(raw) as { value?: unknown; artifacts?: readonly unknown[] };
            } catch {
                return null;
            }
        })(),
        input: typeof row['input'] === 'string' && row['input'] !== '' ? row['input'] : null,
        finishedAt: typeof row['finished_at'] === 'number' ? row['finished_at'] : null,
        startedAt: Number(row['created_at']),
        updatedAt: Number(row['updated_at']),
    };
}

/** 写一条执行记录（按 id upsert） */
export function saveStepRun(
    db: DbLike,
    input: {
        id: string;
        runId: string;
        nodeId: string;
        unitId?: string | null;
        status: StepRunStatus;
        attempts?: readonly { at: number; reason?: string }[];
        output?: { value?: unknown; artifacts?: readonly unknown[] } | null;
        /** prompt 快照（发起执行时给） */
        input?: string | null;
        /** 收尾时间（completed / failed 时给） */
        finishedAt?: number | null;
    },
): StepRun {
    const now = Date.now();
    db.prepare(
        'INSERT INTO step_runs (id, run_id, node_id, unit_id, status, attempts, output, input, finished_at, created_at, updated_at) ' +
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
            'ON CONFLICT(id) DO UPDATE SET status = excluded.status, attempts = excluded.attempts, ' +
            'output = excluded.output, input = COALESCE(excluded.input, step_runs.input), ' +
            'finished_at = COALESCE(excluded.finished_at, step_runs.finished_at), updated_at = excluded.updated_at',
    ).run(
        input.id,
        input.runId,
        input.nodeId,
        input.unitId ?? null,
        input.status,
        JSON.stringify(input.attempts ?? []),
        input.output === undefined || input.output === null ? null : JSON.stringify(input.output),
        input.input ?? null,
        input.finishedAt ?? null,
        now,
        now,
    );
    return stepRunOf(db, input.id)!;
}

export function stepRunOf(db: DbLike, id: string): StepRun | undefined {
    const row = db.prepare('SELECT * FROM step_runs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row === undefined ? undefined : toStepRun(row);
}

/** 一个 run 的全部执行记录（按创建顺序） */
export function listStepRuns(db: DbLike, runId: string): StepRun[] {
    const rows = db
        .prepare('SELECT * FROM step_runs WHERE run_id = ? ORDER BY created_at ASC, rowid ASC')
        .all(runId) as Record<string, unknown>[];
    return rows.map(toStepRun);
}

/** 目标侧的事实（拼提示词用）：标题 / 验收口径 / 子需求 */
export interface GoalFacts {
    readonly title: string;
    readonly accept: string;
    readonly needs: ReadonlyArray<{ readonly title: string; readonly accept: string }>;
}

/**
 * 拼这一步给 bot 的提示词（宿主拼，不靠模型自己回想）。
 *
 * 为什么固定把目标与验收口径写在最前面：一轮 turn 的 system 里有整张账本，但**当前在做哪个目标**
 * 只有这里说；打回后的修复轮如果不带原因，bot 会重新猜一遍上一轮为什么被打回。
 */
export function buildStepPrompt(input: {
    readonly step: WorkflowStep;
    readonly index: number;
    readonly total: number;
    readonly goal: GoalFacts;
    /** 上一轮的打回原因（修复轮才有） */
    readonly lastReject?: readonly string[];
}): string {
    const { step, index, total, goal } = input;
    const parts: string[] = [`你在跑一个工作流的第 ${String(index + 1)}/${String(total)} 步：${step.id}。`, ''];
    parts.push(`目标：${goal.title}`);
    parts.push(`验收口径：${goal.accept.trim() === '' ? '（没写 —— 按目标自己判断，并在结论里说清你怎么判的）' : goal.accept}`);
    if (goal.needs.length > 0) {
        parts.push('', '这个目标下的需求：');
        for (const need of goal.needs) {
            parts.push(`- ${need.title}${need.accept.trim() === '' ? '（未写验收）' : `（验收：${need.accept}）`}`);
        }
    }
    parts.push('', '本步指令：', step.instruction);
    const rejected = input.lastReject ?? [];
    if (rejected.length > 0) {
        parts.push('', '上一轮被打回，原因：');
        for (const reason of rejected) parts.push(`- ${reason}`);
        parts.push('先逐条修完，再写结论。');
    }
    parts.push(
        '',
        '**完成这一步时，必须调用 `submit_step_result` 工具**（这是唯一合法的结束方式，不要用正文写结论）：',
        '  · verdict=pass：这一步做完了，交给下一步；',
        '  · verdict=reject：没通过，打回（reason 必须写清哪里不对）。',
        '没有调用这个工具 = 这一轮不算完成，工作流会停下等人。',
    );
    return parts.join('\n');
}

/** 打回熔断的缺省值（用户 2026-12-01 定：不设上限的意图保留，但必须有硬上限；2026-12-04 熔断由 server 的 tick 判） */
export const DEFAULT_MAX_ROUNDS = 20;

/**
 * 为一次运行建「步骤 bot」—— **步骤即 bot**（用户 2026-12-01）。
 *
 * 命名：`bot-<runId>-<步骤 id>`。为什么要带 runId：同名步骤在不同运行里是**不同的 bot**
 * （各自一条 session），只按步骤名建会两轮工作流共用一个会话 —— 上下文串味。
 *
 * 出生模板（`profile_id`）取任务自己的 bot：指令单独写在模板的 `instruction` 里（见 §2 定义），
 * 不另造一套 profile。任务还没有 bot（老数据 / 刚建）直接报错 —— 不默建一个没名字的。
 *
 * 幂等：同一步骤已建过（同 runId + 同步骤）就复用，重复启动不会多出 bot。
 *
 * 归属写成 `('workflow-step', '<runId>:<step>')`：`bots` 上有 UNIQUE(domain_type, domain_id)，
 * 一个 run 要多个 bot，只能把「步骤」也纳入 domain —— 否则第二个步骤的 INSERT 会被静默忽略
 * （OR IGNORE），表现为「只有 dev 有 bot，review 永远没有」。
 */
export function ensureStepBots(
    db: DbLike,
    input: { taskId: string; runId: string; steps: readonly WorkflowStep[] },
): Record<string, string> {
    const profile = db
        .prepare(
            "SELECT profile_id FROM bots WHERE domain_type = 'task' AND domain_id = ? ORDER BY created_at ASC LIMIT 1",
        )
        .get(input.taskId) as { profile_id: string } | undefined;
    if (profile === undefined) {
        throw new Error(`任务 ${input.taskId} 还没有自己的 bot —— 先建房（ensureBot）再启动工作流`);
    }
    const insert = db.prepare(
        'INSERT OR IGNORE INTO bots (id, profile_id, domain_type, domain_id, created_at) VALUES (?,?,?,?,?)',
    );
    const out: Record<string, string> = {};
    for (const step of input.steps) {
        const botId = `bot-${input.runId}-${step.id}`;
        insert.run(botId, profile.profile_id, 'workflow-step', `${input.runId}:${step.id}`, Date.now());
        out[step.id] = botId;
    }
    return out;
}
