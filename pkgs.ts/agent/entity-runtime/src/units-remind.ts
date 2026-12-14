// units-remind.ts —— 「提醒模型把人的话变成需求」的三种做法 + 需求 / 步骤的判据
//
// ── 要解决的事（2026-11-26 用户实测）──
// 模型不会自己把「人的一句话」变成账本条目：非要人说「把这件事拆成几步」它才动手。
// 而且拆出来的东西容易滑成**实现步骤 / 执行日志**（「改 db.ts」「跑测试」「先做 A 再做 B」）——
// 这个账本是**给人看的需求分解**：人要看到「这件事要做成什么」，每条都得能被验收；
// 「怎么做」是执行过程，写 journal 或不写。
//
// ── 三种提醒（用户裁：每条人话都该先判一遍有没有需求）──
//   A 常驻提示词：每轮 system 里都写「先判这句话里有没有新需求」+ 需求 / 步骤判据
//   B 信封注记：只在**有触发条件**时才在 `units` 节挂一行 `hint`（账本空 / 上一轮有人发言）
//   C 工具话术：把触发条件写进 `unit_add` 的描述（模型选工具时读的就是它）
//
// 为什么三种并存而不是挑一个：它们的**失效方式**不同 —— A 会被长提示词稀释、
// B 依赖状态判据准确、C 只在模型已经想「记点什么」时才生效。实验要看的正是这个差别，
// 所以这里做成可组合的开关（`DIY2_UNITS_REMIND=a` / `bc` / `off` …），
// 也允许用 `<home>/units-remind.txt` 覆盖 —— 这样在跑着的 lab 上换档位**不用重启**。

import { readFileSync } from 'node:fs';
import path from 'node:path';

/** 三档开关（各自独立） */
export interface RemindMode {
    /** A：常驻提示词 */
    prompt: boolean;
    /** B：信封注记（`units.hint`） */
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

/** 实验期覆盖文件（放在数据根里，`<home>/units-remind.txt`）；不存在就是没覆盖 */
export function remindModeFile(home: string | undefined): string | undefined {
    return home === undefined ? undefined : path.join(home, 'units-remind.txt');
}

/**
 * 取当前档位：`DIY2_UNITS_REMIND` 环境变量 → `<home>/units-remind.txt` → 全开。
 *
 * 文件这一档是**给实验用的**：环境变量在进程启动时定死，而实验要在同一个 lab 实例上
 * 连跑几档（每档起一个新任务）。读文件即可换档，代价是一次 4KB 内的同步读
 * （只在开会话时读一次，不在每轮）。
 */
export function resolveRemindMode(opts: { env?: NodeJS.ProcessEnv; home?: string } = {}): RemindMode {
    const env = opts.env ?? process.env;
    const fromEnv = env['DIY2_UNITS_REMIND'];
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
 * 2026-11-26 实测的教训：老文案写「有就先 unit_add 落成条目（一句话一条）」时，模型就**真的只落一条**
 * —— 提醒里的数量词会被当成目标（说「一条」就一条，说「2~5 条」才会成树）。所以这里必须写清
 * 「不止一步 → 母项 + 2~5 叶子」「一步的小改才单条」，两头都点名，模型才有个判据可用。
 */
export const DECOMPOSE =
    '**落条目先定形状**：数这句话里有几件「做完能被人验收的产出」—— ' +
    '≥2 件就一次 unit_add 出 2~5 条**平级**条目（每件产出一条，账本只有一级、没有父子）；' +
    '只有 1 件、验收一句话说得完，才落单条。把整句话概括成一条就完事 = 人还得再说一遍「拆成几步」。' +
    '拆完在正文里用一行说清「拆成了哪几条」，人好核对。';

/**
 * 账本的形状：几层、每层是什么、什么不进账本（A / C 共用同一份措辞；别在两处各写一句）。
 *
 * 2026-11-27 裁定后重写：原先这里教模型用 `kind: step` 把执行步骤挂到需求下，而生产库
 * 153 条 unit 里 step **一条都没被用过** —— 那一层事实上不存在，改成直接告诉它「步骤不进账本」。
 */
export const LEDGER_SHAPE =
    '**账本是一张平铺的工作列表（workitem），没有层级**（2026-12-09 用户裁：树取消）。' +
    '一条 = 一件能被人验收的产出，四个字段：' +
    '`requirement`（**需求全文**，只有这一份、没有单独的短名）/ `plan`（**怎么做**，步骤，可推翻重写）/ `status` / ' +
    '`todos`（**这条需求拆成哪几件要做的事**：一条一个勾，只有你勾，见下）/ `owner`（**谁在实现**：bot 名或工作流实例；空 = 还没人领 —— 需求是公共的，可被别的 run 领去干，列表仍挂在父任务下）。' +
    '**状态只有 open / closed**（与任务同构）；「在做」不是状态，是**任务级的一条聚焦**：' +
    '上下文 `units.focus` 就是这一轮要做的那条，换它用 `unit_focus`。' +
    '**「待改」是人的意见，归你处理**（2026-12-10 用户裁）：条目上 `reviewNotes` 是人写的一段话（哪里不行），' +
    '正文里看到行尾 `待改 N` 就是它。改完后用 `unit_update notes: [{ id, done: true, reply: "改在哪" }]` 盖你的章 —— ' +
    '它变成 `待复查`，人才知道该回来再看；`resolved` 你动不了（收掉必须是人）。' +
    '**todos 是你自己的清单**（2026-12-10 用户裁）：一件一行、行首一个勾；做完一件就 `unit_update` 传 `todos` 把那条的 `done` 勾上。' +
    '建的时候还不知道怎么拆就留空，别硬凑；拆得出来就写「点导出真的落文件」这种**能被自己核对**的句子。' +
    '**关闭权在人**：`unit_update status=closed` 一律被拒 —— 你把 todo 勾上、在正文里说一句「#N 等你验收」，' +
    '人看一眼点「完成」收口，或点「取消」放弃。人只做这两个动作，不再逐条勾。' +
    '**写错格子就是把需求当记事本**：`requirement` 里出现第二个句号或编号列表 = 该拆、或该写进 `plan`；' +
    '步骤 / 改哪个文件 / 跑什么命令一律进 `plan`，不进 `requirement`。' +
    '**进展不进账本**：做完什么、遇到什么只进 journal 与工具记录。' +
    '**决策**（选了哪条路、为什么）用 journal 的 `decision` 记，带 `unit` 指向那条工作。';

/**
 * 产物的汇报格式（2026-11-28 用户：「问链接、起 lab 的发言非常多，说明是个需求」）。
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
    '① 地址 —— 能点的 URL 或**仓库相对路径**（`docs/plans/x.md`；**别贴 worktree 绝对路径 / `file://`**，' +
    '分支一删就打不开）；' +
    '② 用途 —— 一句话，点开能看到什么；' +
    '③ 寿命 —— 怎么停（`./sha.sh stop`）/ 什么时候失效（"分支合并后失效"）；' +
    '写文档时一并说档位（草稿 / 候选 / 定稿）：草稿只活在工作区/分支，定稿才在 main 且被索引收录 —— 别让草稿听起来像口径。' +
    '**不要只说「已启动」「已完成」而不给地址**；同一个产物在一轮里只给一次地址，旧地址作废要明说。' +
    '用 `work_artifact` 挂产物时**写一句 `title`**（≤40 字说清它是干啥的，如「四状态 UI：执行中/暂停/会议/完成」）—— ' +
    '界面主要显示它，只留文件名人看不出内容。' +
    '用户说「更新产物链接 / 这个地址换了 / 这条是某条需求的产物」时，用 `work_artifact` 工具改账本里那条' +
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

/** 对外复述需求的写法（2026-12-01 用户：「这些英文 key 没有和树展示对应，看不懂」） */
export const UNIT_NARRATION =
    '**对人复述需求时用「标题（#3）」**：`#3` 是给人看的号（创建时分配、永不复用），标题是中文句子；' +
    '`id`（`chaos-cases-drop` 这种 slug）只在工具参数里用，不要直接说给人听。' +
    '正文里要指向某条需求时写 `[标题](unit:ID)`（宿主会渲染成可点的 chip，悬停能看状态与验收口径）。';

/** A：常驻提示词（接在 toolsHint 末尾；`mode.prompt` 关着返回空串） */
export function promptReminder(mode: RemindMode): string {
    if (!mode.prompt) return '';
    return (
        // 「先看账本再回答」这句是实验里 bot 自己提的（它跑 B 档时把这条需求写进了自己改的文案）：
        // 光说「有需求就先 unit_add」时，模型倾向于先长篇回答、事后再补（那时已经忘了）。
        '\n**人说话的当轮，先看账本再回答**：用户每句话先问一遍「这要我做点什么」—— ' +
        '要做就把 unit_add 当第一个动作落成条目，然后才回答；不要先写长篇回答、事后再补账本。' +
        '只有纯提问（要的只是一句话的答案、没让你改任何东西）才不落条目；别等人说「拆一下」。' +
        '\n' +
        DECOMPOSE +
        '\n' +
        LEDGER_SHAPE +
        '\n' +
        ARTIFACT_REPORT +
        '\n' +
        DIR_OWNERSHIP +
        '\n**每轮从账本里挑活**：上下文 units 节的 `focus` 是这一轮要做的那条（没有就先用 `unit_focus` 挑一条，' +
        'ready 里能挑的不必先 unit_list）；**一次只做一条**，做完标 closed、再换聚焦；' +
        '需求变了就让账本跟着变（unit_update / unit_drop）。'
    );
}

/** C：`unit_add` 描述里的触发条件（`mode.tool` 关着返回空串） */
export function toolReminder(mode: RemindMode): string {
    if (!mode.tool) return '';
    return (
        '用户这句话里**如果有新需求**，先调用它把需求记下来再动手 —— 不要等被要求「拆一下」。' +
        DECOMPOSE +
        LEDGER_SHAPE
    );
}

/** B 判据的输入：由房间在开每轮上下文时算 */
export interface RemindState {
    /** 账本一条都没有 */
    empty: boolean;
    /** 上一次账本变更之后，有人类发过言（= 这条人话可能带来新需求） */
    humanSince: boolean;
    /**
     * **当前批的 todo 已全勾完、但还没收口**（「我干完了，在等你收批」）。
     *
     * 2026-12-12 起 todo 只长在批次上（unit 上没有），所以这一档也从「几条 unit 等你验收」
     * 变成「这一批等你收」—— 同一个信号，换了个容器。
     */
    batchWaiting: boolean;
    /**
     * **有活可干、但还没有当前批次**（`task_batches` 没有 active 且池子里有 open）。
     *
     * 2026-12-13 用户裁「只允许工作在当前批次上」：没有批就没有工作范围 ——
     * 这时模型该先开一批（`unit_batch open`），而不是直接开工。
     */
    noBatch: boolean;
}

/**
 * B：`units` 节里的那一行 `hint`（`mode.envelope` 关 / 没有触发条件 → undefined）。
 *
 * 为什么只在有触发条件时出现：常驻一句「别忘了建账本」会变成噪音（模型很快学会忽略），
 * 而「账本空着」和「刚有人说了新要求」是**两个具体的事实**，读到就能动手。
 */
export function envelopeHint(mode: RemindMode, state: RemindState): string | undefined {
    if (!mode.envelope) return undefined;
    if (state.empty)
        return (
            '账本还是空的：这句话里要做的事，先拆成 **2~5 条可验收的条目**（每件产出一条）再动手' +
            '（只有一步的小改就落一条；别记实现步骤）'
        );
    if (state.batchWaiting)
        return (
            '当前批的 todo 都勾完了 —— 在正文里跟人说一句「批 N 等你收批」（收批是人点一下，`unit_batch accept`）；' +
            '还有个没收的批注就先按它改完（`unit_batch reply` 盖章）。' +
            '下一批要等这一批收掉才开得出来（一个任务同时只有一批），所以别急着 open'
        );
    if (state.noBatch)
        return (
            '池子里有需求，但**还没有当前批次**：工作只能在批次里做 —— ' +
            '挑一起交付的那几条用 `unit_batch({ action: "open", title, requirements })` 开一批，' +
            '做法与 todo 写在这批上；做完勾 todo，收批是人点一下'
        );
    if (state.humanSince)
        return (
            '上一轮之后有人发言：先数这句话里有几件可验收的产出 —— ≥2 件就 unit_add 出平级的几条' +
            '（已有条目要改的用 unit_update），再回答；别把需求留在正文里'
        );
    return undefined;
}
