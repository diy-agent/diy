// workItems-remind.ts —— 「提醒模型把人的话变成WorkItem」的三种做法 + WorkItem / 步骤的判据
//
// ── 要解决的事（2026-11-26 用户实测）──
// 模型不会自己把「人的一句话」变成账本条目：非要人说「把这件事拆成几步」它才动手。
// 而且拆出来的东西容易滑成**实现步骤 / 执行日志**（「改 db.ts」「跑测试」「先做 A 再做 B」）——
// 这个账本是**给人看的WorkItem分解**：人要看到「这件事要做成什么」，每条都得能被验收；
// 「怎么做」是执行过程，写 journal 或不写。
//
// ── 三种提醒（用户裁：每条人话都该先判一遍有没有WorkItem）──
//   A 常驻提示词：每轮 system 里都写「先判这句话里有没有新WorkItem」+ WorkItem / 步骤判据
//   B 信封注记：只在**有触发条件**时才在 `workItems` 节挂一行 `hint`（账本空 / 上一轮有人发言）
//   C 工具话术：把触发条件写进 `workitem_upsert` 的描述（模型选工具时读的就是它）
//
// 为什么三种并存而不是挑一个：它们的**失效方式**不同 —— A 会被长提示词稀释、
// B 依赖状态判据准确、C 只在模型已经想「记点什么」时才生效。实验要看的正是这个差别，
// 所以这里做成可组合的开关（`DIY2_WORKITEMS_REMIND=a` / `bc` / `off` …），
// 也允许用 `<home>/workItems-remind.txt` 覆盖 —— 这样在跑着的 lab 上换档位**不用重启**。

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { batchFlowView, type ApprovalMode, type BatchFlowState, type FlowCatalog } from '@diy-agent/protocol';

/** 三档开关（各自独立） */
export interface RemindMode {
    /** A：常驻提示词 */
    prompt: boolean;
    /** B：信封注记（`workItems.hint`） */
    envelope: boolean;
    /** C：工具描述 */
    tool: boolean;
}

const OFF: RemindMode = { prompt: false, envelope: false, tool: false };
/** 缺省全开：三处口径一致，模型既在 system 里看到判据、也在工具描述里看到触发条件 */
const ALL: RemindMode = { prompt: true, envelope: true, tool: true };

/**
 * 解析档位字符串：`off` / `a` / `ab` / `abc` / 空 → 全开。
 *
 * 为什么不用枚举而用一个字母串：实验要跑「只开 A」「只开 B」这种组合，
 * 字符串能一眼看出开了哪几档，也方便命令行临时覆盖。
 */
export function parseRemindMode(raw: string | undefined): RemindMode {
    const value = (raw ?? '').trim().toLowerCase();
    if (value === '') return ALL;
    if (value === 'off' || value === 'none' || value === '0') return OFF;
    const mode: RemindMode = { ...OFF };
    for (const ch of value) {
        if (ch === 'a') mode.prompt = true;
        else if (ch === 'b') mode.envelope = true;
        else if (ch === 'c') mode.tool = true;
        // 其它字符忽略：写错一个字母不该让整个提醒消失（那会把「实验没效果」误判成「做法无效」）
    }
    return mode;
}

/** 实验期覆盖文件（放在数据根里，`<home>/workItems-remind.txt`）；不存在就是没覆盖 */
function remindModeFile(home: string | undefined): string | undefined {
    return home === undefined ? undefined : path.join(home, 'workItems-remind.txt');
}

/**
 * 取当前档位：`DIY2_WORKITEMS_REMIND` 环境变量 → `<home>/workItems-remind.txt` → 全开。
 *
 * 文件这一档是**给实验用的**：环境变量在进程启动时定死，而实验要在同一个 lab 实例上
 * 连跑几档（每档起一个新任务）。读文件即可换档，代价是一次 4KB 内的同步读
 * （只在开会话时读一次，不在每轮）。
 */
export function resolveRemindMode(opts: { env?: NodeJS.ProcessEnv; home?: string } = {}): RemindMode {
    const env = opts.env ?? process.env;
    const fromEnv = env['DIY2_WORKITEMS_REMIND'];
    if (fromEnv !== undefined && fromEnv !== '') return parseRemindMode(fromEnv);
    const file = remindModeFile(opts.home);
    if (file !== undefined) {
        try {
            return parseRemindMode(readFileSync(file, 'utf8'));
        } catch {
            // 文件不存在 = 没覆盖（不是错误）：实验脚本按档位写/删它
        }
    }
    return ALL;
}

/**
 * 拆解判据：一句话 → 树还是单条（A / B / C 共用同一份措辞）。
 *
 * 2026-11-26 实测的教训：老文案写「有就先 workitem_upsert 落成条目（一句话一条）」时，模型就**真的只落一条**
 * —— 提醒里的数量词会被当成目标（说「一条」就一条，说「2~5 条」才会成树）。所以这里必须写清
 * 「不止一步 → 母项 + 2~5 叶子」「一步的小改才单条」，两头都点名，模型才有个判据可用。
 */
const DECOMPOSE =
    '**落条目先定形状**：数这句话里有几件「做完能被人验收的产出」—— ' +
    '≥2 件就一次 `workitem_upsert` 出 2~5 条**平级**WorkItem（每件产出一条，账本只有一级、没有父子）；' +
    '只有 1 件、验收一句话说得完，才落单条。把整句话概括成一条就完事 = 人还得再说一遍「拆成几步」。' +
    '拆完在正文里用一行说清「拆成了哪几条」，人好核对。';

/**
 * 账本的形状：几层、每层是什么、什么不进账本（A / C 共用同一份措辞；别在两处各写一句）。
 *
 * 2026-11-27 裁定后重写：原先这里教模型用 `kind: step` 把执行步骤挂到WorkItem下，而生产库
 * 153 条 workitem 里 step **一条都没被用过** —— 那一层事实上不存在，改成直接告诉它「步骤不进账本」。
 */
export const LEDGER_SHAPE =
    '**账本以批次为中心**（2026-12-16 用户裁）：未关闭批次在 `vars.batches`（map，key = 批号），' +
    '每个批有 `title` / `status`（派生：`not_started` / `in_progress` / `awaiting_accept`；**WorkItem全 done 且 flow 也全 done 才算待验收**，flow 没走完归进行中）/ `flow`（步骤 + 每步 hint + `current` 当前步 + `done`）/ `workItems`（有序 = 做的顺序）/ `plan` / `todos` / `notes` / `git`（现场列表，可多条）。' +
    '**建批与WorkItem分开**（2026-12-20 用户裁）：新批先 `batch({ action: "create", title })` 显式建，再 `workitem_upsert({ batch, items })`（`batch` 新建必填，不再自动建批）。' +
    '**每条WorkItem必属某一批**（没有单独的待选池）：一条WorkItem只有 `workitem`（WorkItem全文，唯一的名字）+ `status`：' +
    '`open`（没做完）/ `done`（**由你标注完成**）/ `closed`（验收收批后自动关）。' +
    '**WorkItem勾选只有 AI（你）能做——人界面没有打勾 / 勾选按钮**：**人只写修改要求（notes）+ 打回**。' +
    '**你负责标 done**：每做完一条**立刻**用 `workitem_upsert` 把它 `status: "done"`（可一次多条；人看它就是打勾）；' +
    '**done 的判据 = 开发活动完成**（2026-12-23 用户裁）：worktree 里功能做完（测试过、开 PR 交 review）就算 done；' +
    'review / 合入 / 上线是**流程层**的事，不改变WorkItem状态（流程进度在批的 `flow` 步骤里，见下）；' +
    '**没标 done = 你的活没交付**。' +
    '**默认工作态**（批 24 v3）：所有任务都有账本；**普通态**（task.flowId 为空，批 `flow` 为 null）没有阶段，直接WorkItem / 批；**工作流态**（选了 flow）批按阶段推进：做完当前阶段用 `batch({ action: "advance", batch })` 推进；不做的阶段 `action: "skip"`；退回更早阶段 `action: "reject", to, reason?`；待评估（换流 / 改模板 / 启用工作后）先 `action: "assess", to` 选阶段。**flow 没走完不算待验收**——WorkItem全 done 但 flow 没走完时别停，继续推 flow。' +
    '**审批挡**：验收闸 = WorkItem全标 done + 修改要求全收掉 + flow 走完（current 为 null）。`vars.workItems.approvalMode` 是当前挡位：**auto（自动挡，默认）**→ 闸过了你自己 `batch({ action: "accept", batch })` 验收收批（批 closed、WorkItem closed），不用等人；**human（人参与挡）**→ 闸过了在正文说一句「批 N 等你验收」，**人点验收**（你调不了）。' +
    '**plan / todos 是你的内部记录（人只看批次）**：步骤、检查清单写批上（`batch`），不写进WorkItem；todos 不挡验收，勾不勾都行。' +
    '**要记下来的是非（决策 / 踩坑 / 里程碑 / 学到什么）写 `journal`** —— 批上不再有 `memo`（2026-12-22 删，它与 journal 重复）。' +
    '**人的修改要求挂批次（notes）**：改完用 `batch({ action: "reply", noteId, reply: "改在哪" })` 盖章；没收掉会挡验收。' +
    '**写错格子就是把WorkItem当记事本**：`workitem` 里出现第二个句号或编号列表 = 该拆；' +
    '步骤 / 改哪个文件 / 跑什么命令一律进批次的 `plan`，不进 `workitem`。' +
    '**进展不进账本**：做完什么、遇到什么只进 journal 与工具记录。' +
    '**决策**（选了哪条路、为什么）用 journal 的 `decision` 记，带 `workitem` 指向那条工作。';

/**
 * 产物的汇报格式（2026-11-28 用户：「问链接、起 lab 的发言非常多，说明是个WorkItem」）。
 *
 * 实测：当前库 1414 条人类发言里 150 条（10.6%）在提链接 / lab / 端口，其中大量是
 * 「给我链接」「弄完先看 lab 给链接」「lab 挂了重启一下」—— 因为汇报里只有「已启动 / 已完成」，
 * 地址得再问一次。这一段就是那个往复的最小成本解法：**没有地址 = 没汇报**。
 *
 * 为什么写「寿命」而不只写地址：lab 会停、端口会被重占、worktree 一删文档就没了
 * （今天刚删了 9 个 worktree，里面就有别人要看的阶段文档）。地址 + 寿命才是能用的产物。
 */
export const ARTIFACT_REPORT =
    '**产物要给地址、用途、寿命**（起服务 / 写文档 / 出报告之后，汇报里**必须有**这三样，缺一样等于没汇报）：' +
    '① 地址 —— 能点的 URL 或**仓库相对路径**（`docs/testing.md`；**别贴 worktree 绝对路径 / `file://`**，' +
    '分支一删就打不开）；' +
    '② 用途 —— 一句话，点开能看到什么；' +
    '③ 寿命 —— 怎么停（`./sha.sh stop`）/ 什么时候失效（"分支合并后失效"）；' +
    '写文档时一并说档位（草稿 / 候选 / 定稿）：草稿只活在工作区/分支，定稿才在 main 且被索引收录 —— 别让草稿听起来像口径。' +
    '**不要只说「已启动」「已完成」而不给地址**；同一个产物在一轮里只给一次地址，旧地址作废要明说。' +
    '用 `work_artifact` 挂产物时**写一句 `title`**（≤40 字说清它是干啥的，如「四状态 UI：执行中/暂停/会议/完成」）—— ' +
    '界面主要显示它，只留文件名人看不出内容。' +
    '用户说「更新产物链接 / 这个地址换了 / 这条是某条WorkItem的产物」时，用 `work_artifact` 工具改账本里那条' +
    '（attach / update / drop），**不要只在正文里答应** —— 正文会被压缩改写，账本里还是旧地址。';

/**
 * 目录 / 分支的归属口径（2026-11-29 立、2026-12-08 改）。
 *
 * 实证一：房间 29 的 bot 看到 `41-mig-hardening` 这种**不是本房间号前缀**的 worktree、文件又刚被改过，
 * 就断言「另一个 bot 正在写」，还写进了 journal（seq 948，后来用 seq 1354 纠正）—— 之后每一轮都
 * 当事实引用，于是用户「多次看到」。真相是同一个 bot 在房间 #41 的**另一条会话**里干的。
 *
 * 实证二（2026-12-08，更严重）：bot 看到 `68-workflow-nav` 的内容已全部合入 main，当死料删掉；
 * 而那条 run 的 pr-merge 阶段正要在这目录里干活。用户的话是判据：「以前没有的时候很少删错」。
 *
 * 两次同一个根：**目录名 + mtime 不是归属证据**（对「另一个房间的我」同样成立），
 * 而「内容已合入」也不是「没人还在用」。所以这段不教它「怎么分辨」，只教它**先查、别断言、别动手**：
 * 猜错一次的代价是一条错结论被反复引用，比多查一次贵得多。
 */
export const DIR_OWNERSHIP =
    '**别人的目录 / 分支：先查，再判断，别默认「可以删」** —— 你（同一个 bot）在多个房间并行，' +
    '每个房间一条独立会话、互相看不见；上下文里看到的一个目录名**不是归属证据**。' +
    '「内容已合入 main」也**不等于**「没人还在用」（2026-12-08 的真事：一条工作流的 pr-merge 阶段正要' +
    '在刚被删掉的那个 worktree 里干活）。不是你自己这次开出来的目录，**不提交、不 rebase、不 push、不删**：' +
    '先问人，或先确认没有在跑的 run / 作业在用它。查不清就说查不清（「这个目录的来历我确认不了」）；' +
    '**不要断言「另一个 bot 正在写」** —— 这句话一旦写进回复或 journal，后面每一轮都会当事实引用。';

/** 对外复述WorkItem的写法（2026-12-01 用户：「这些英文 key 没有和树展示对应，看不懂」） */
const _WORKITEM_NARRATION =
    '**对人复述WorkItem时用「标题（#3）」**：`#3` 是给人看的号（创建时分配、永不复用），标题是中文句子；' +
    '`id`（`chaos-cases-drop` 这种 slug）只在工具参数里用，不要直接说给人听。' +
    '正文里要指向某条WorkItem时写 `[#W3 WorkItem首行](ref:workitem:<workItemId>)`（统一引用形式；宿主会渲染成可点的 chip，悬停能看状态与验收口径）。';

/** A：常驻提示词（接在 toolsHint 末尾；`mode.prompt` 关着返回空串） */
export function promptReminder(mode: RemindMode): string {
    if (!mode.prompt) return '';
    // A / C 共用同一份判据：C 档（workitem_upsert 描述）开着时由工具描述负责，
    // system 里不再重复第二遍（2026-12-17 用户指 tools 描述两层重复）。
    const shared = mode.tool ? '' : '\n' + DECOMPOSE + '\n' + LEDGER_SHAPE;
    return (
        // 「先看账本再回答」这句是实验里 bot 自己提的（它跑 B 档时把这条WorkItem写进了自己改的文案）：
        // 光说「有WorkItem就先 workitem_upsert」时，模型倾向于先长篇回答、事后再补（那时已经忘了）。
        '\n**人说话的当轮，先看账本再回答**：用户每句话先问一遍「这要我做点什么」—— ' +
        '要做就把 `workitem_upsert` 当第一个动作落成条目，然后才回答；不要先写长篇回答、事后再补账本。' +
        '只有纯提问（要的只是一句话的答案、没让你改任何东西）才不落条目；别等人说「拆一下」。' +
        shared +
        '\n' +
        ARTIFACT_REPORT +
        '\n' +
        DIR_OWNERSHIP +
        '\n**每轮从账本里挑活**：`vars.batches` 是未关闭批次（map）—— 先挑 `status` 是 `in_progress`（还有 open WorkItem）的批，' +
        '按它的 `workItems` 顺序做，**一次做一条**：做完把该条 `status` 标 `done`（`workitem_upsert`）、在批的 `todos` 勾上、要记的写进 `journal`；' +
        '要开新批就先 `batch({ action: "create" })` 再 `workitem_upsert({ batch, items })`；全部标 done（且 flow 走完）后按审批挡：自动挡 `batch({ action: "accept", batch })` 收批，人参与挡在正文说「批 N 等你验收」。' +
        'WorkItem变了就让账本跟着变（`workitem_upsert` / `workitem_drop`）。'
    );
}

/** C：`workitem_upsert` 描述里的触发条件（`mode.tool` 关着返回空串） */
export function toolReminder(mode: RemindMode): string {
    if (!mode.tool) return '';
    return (
        '用户这句话里**如果有新WorkItem**，先调用它把WorkItem记下来再动手 —— 不要等被要求「拆一下」。' +
        DECOMPOSE +
        LEDGER_SHAPE
    );
}

/** B 判据的输入：由房间在开每轮上下文时算 */
export interface RemindState {
    /** 账本一条都没有 */
    empty: boolean;
    /** 上一次账本变更之后，有人类发过言（= 这条人话可能带来新WorkItem） */
    humanSince: boolean;
    /**
     * **待验收的批号**（未关闭 + 批内WorkItem全标 done；2026-12-20 起可多条同时待验收）。
     * 看的是WorkItem的 done 状态（todos 只是内部记录）。
     */
    waiting: string[];
    /** **进行中的批号**（未关闭 + 还有 open WorkItem；多条可同时进行中） */
    inProgress: string[];
    /** 进行中批里还 open 的WorkItem总数（全 done / 无进行中 = 0） */
    openCount: number;
    /** flow 还没走完的批（批 22 / u74）：batchId + 当前步标题 —— 提醒去推 flow，不是等验收 */
    flowPending?: Array<{ id: string; step: string }>;
    /** 生效的审批挡（批 24 v3）：auto（默认，agent 自行验收）| human（人参与） */
    approvalMode?: ApprovalMode;
}

/**
 * flow 还没走完的批（批 22 / u74·u76）：只算**进行中**的批 —— 未开始（还没落WorkItem）不催 flow，
 * 待验收 = flow 已走完。返回批号 + 当前步标题（hint 里点名）。
 */
export function flowPendingOf(
    batches: ReadonlyArray<{ readonly id: string; readonly status?: string; readonly flow?: BatchFlowState | null }>,
    catalog: FlowCatalog | undefined,
    taskFlowId: string | null | undefined,
): Array<{ id: string; step: string }> {
    const out: Array<{ id: string; step: string }> = [];
    for (const batch of batches) {
        if (batch.status !== 'in_progress') continue;
        const view = batchFlowView(catalog, taskFlowId, batch.flow);
        if (view.flow === null || view.done) continue;
        const step = view.assess
            ? '待评估（换流 / 改模板 / 启用工作后，要先选一个阶段）'
            : (view.steps.find((item) => item.id === view.current)?.title ?? view.current ?? '');
        out.push({ id: batch.id, step });
    }
    return out;
}

/**
 * B：`workItems` 节里的那一行 `hint`（`mode.envelope` 关 / 没有触发条件 → undefined）。
 *
 * 为什么只在有触发条件时出现：常驻一句「别忘了建账本」会变成噪音（模型很快学会忽略），
 * 而「账本空着」和「刚有人说了新要求」是**两个具体的事实**，读到就能动手。
 */
export function envelopeHint(mode: RemindMode, state: RemindState): string | undefined {
    if (!mode.envelope) return undefined;
    if (state.empty)
        return (
            '账本还是空的：这句话里要做的事，先拆成 **2~5 条可验收的WorkItem**（`workitem_upsert`，每件产出一条）再动手' +
            '（只有一步的小改就落一条；别记实现步骤）'
        );
    if (state.waiting.length > 0) {
        const auto = (state.approvalMode ?? 'auto') === 'auto';
        return auto
            ? `批 ${state.waiting.join('、')} 已达到验收条件 —— **自动挡**：直接 \`batch({ action: "accept", batch: "…" })\` 验收收批（不用等人）；` +
                  '有没收的修改要求就先按它改完（`batch({ action: "reply" })` 盖章）再说'
            : `批 ${state.waiting.join('、')} 的WorkItem都标成 done 了 —— 在正文里跟人说一句「批 N 等你验收」（人参与挡：验收是人点一下）；` +
                  '还有没收的修改要求就先按它改完（`batch({ action: "reply" })` 盖章）';
    }
    if (state.openCount > 0 && (state.flowPending ?? []).length === 0)
        return (
            `进行中的批（${state.inProgress.join('、')}）还有 ${String(state.openCount)} 条WorkItem是 open：` +
            '**WorkItem勾选只有你能做（人的界面没有打勾按钮，人只写修改要求 + 打回）** —— ' +
            '每做完一条立刻 `workitem_upsert` 标 `status: "done"`（可一次多条）；全批都标 done 后' +
            ((state.approvalMode ?? 'auto') === 'auto'
                ? '直接 `batch({ action: "accept", batch })` 收批（自动挡）'
                : '才说「批 N 等你验收」（人参与挡）')
        );
    // 批 22 / u74：flow 没走完 → 说清当前该推哪一步（WorkItem全 done 也不算待验收）
    const flowPending = state.flowPending ?? [];
    if (flowPending.length > 0)
        return (
            `批 ${flowPending.map((item) => `${item.id}（flow 还没走完，当前阶段：${item.step}）`).join('、')} —— ` +
            'flow 没走完不算待验收：按当前阶段的 hint 做完后 `batch({ action: "advance", batch })` 推进到下一阶段（不做的阶段用 `action: "skip"` 跳过；退回到更早阶段用 `action: "reject", to`；待评估先用 `action: "assess", to` 选阶段（不给 `batch` + `to` 缺省 = 全部待评估批一键重设到第一步））；flow 走完（current 为 null）后' +
            ((state.approvalMode ?? 'auto') === 'auto'
                ? '直接 `batch({ action: "accept", batch })` 收批（自动挡）'
                : '才轮到人验收（人参与挡）') +
            (state.openCount > 0
                ? `；另外还有 ${String(state.openCount)} 条 open WorkItem做完立刻 workitem_upsert 标 done`
                : '')
        );
    if (state.humanSince)
        return (
            '上一轮之后有人发言：先数这句话里有几件可验收的产出 —— ≥2 件就 `workitem_upsert` 出平级的几条' +
            '（已有条目要改的也走它），再回答；别把WorkItem留在正文里'
        );
    return undefined;
}
