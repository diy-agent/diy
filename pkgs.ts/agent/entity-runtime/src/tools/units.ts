// tools/units.ts —— 任务「需求账本」的读写工具：让 agent 把任务里**要做成的东西**一条条写下来。
//
// 2026-12-09 用户裁「只有一级」：父子（目标 → 需求）那套退役 —— 一条工作就是一个条目，
// 子项文字并进父条（迁移 `064-unit-single-level`）。工具面因此又小了一截：
// `parent` 参数、两层的校验、「删目标时子项上提」全部删掉。
//
// 2026-11-25 用户裁：账本只记「要做什么」，**不记执行规划**。所以这里只剩两类操作 ——
// 往树上加/改/删条目。曾经有 `unit_link` / `unit_unlink`（依赖边）、`batch_*`（交付批次）、
// 「同父兄弟串行」：那些是「怎么排期」，写进账本要人提前排一遍、排完还得维护，而模型每个
// 回合本来就会自己挑几条做（看 `ready` 就行）。删掉之后工具面从 12 个降到 6 个。
//
// 与 journal 的分工（用户 2026-11-24 裁）：unit 变更**走 events**（`task.unit.*`），
// 不走 journal —— journal 的最近 24 条要进 system 上下文，unit 变更频率高，塞进去会把
// 真决策挤出去。取消 = 真删，但删除前把 title / reason 记进事件，所以「这步为什么没了」答得出。

import { tool, type ToolSet } from 'ai';
import { z } from 'zod';

import { UNIT_STATUSES, type Store, type UnitRecord } from '../db';
import { unitBoard, unitLabel, unitTreeLines, type UnitBoard } from '../units';
import { toolReminder, type RemindMode } from '../units-remind';

/** 工具写入落点：只认 store + 一个 taskId（unit 是 task 私有的，id 只在该 task 内唯一） */
export interface UnitHost {
    store: Store;
    /** 这个房间对应的任务 id；unit 都挂它 */
    taskId: string;
    /**
     * C 档提醒（`units-remind.ts`）：把「这句话里如果有新需求就先落一条」写进 `unit_add`
     * 的描述。不传 = 不提醒（实验里的 `off` / `a` / `b` 档）。
     */
    remind?: RemindMode;
    /**
     * 这条需求来自哪句人话（**宿主盖章**）。模型根本看不到 message id，让它填只会编错 ——
     * 所以由房间在「本轮触发消息」上取，`unit_add` 落库时自动带上。
     */
    sourceOf?: () => string | undefined;
    /**
     * 账本变了（2026-12-06 events-only）：`unit_add` / `unit_update` / `unit_drop` 落库后回调。
     *
     * 为什么要这个回调：用户定的口径是「事件类上下文变化要以消息形式投到房间」——
     * 人要能看见 room 的变化，而不是只在下一轮请求前静默 diff 一段 user 增量。
     * 由宿主实现（房间拿它发 `sayEvent`），工具层只负责「说发生了什么」。
     *
     * 为什么不让工具直接发消息：工具不该知道房间的存在（它只跟 store 打交道），
     * 而且 `unit_add` 一次可能建多条，合并成**一条**事件比每建一条发一条更像人话。
     */
    onChange?: (event: { verb: 'add' | 'update' | 'drop'; ids: readonly string[]; summary: string }) => void;
}

/** 事件名（`<type>.<verb>`，与 `task.journal` 同一套命名） */
const EVENT = {
    added: 'task.unit.added',
    updated: 'task.unit.updated',
    dropped: 'task.unit.dropped',
} as const;

/** 历史查询的前缀 = `task.`（unit 与 journal 同一条时间线） */
const EVENT_PREFIX = 'task.';

/**
 * key 的合法形状：小写字母开头，小写英文 / 数字 / `-` / `_`。
 *
 * 它不只是别名 —— **key 就是 unit 的 id**（见 `unit_add` 注释）。限定字符集是为了让 id 进得了
 * 事件、URL、聊天引用，也不必为「模型随手起中文 key」再写一套转义。
 */
const KEY_PATTERN = /^[a-z][a-z0-9_-]{0,23}$/;

/**
 * 给模型看的账本：**缩进树 + 现在能挑的**。
 *
 * 树行里已带状态，所以不再另给一份分层 JSON —— 那是同一份事实的第二份。
 * `ready` / `doing` 还点名一次：那是行动指令，值得重复。
 */
function briefBoard(host: UnitHost) {
    const board = boardOf(host);
    const labelOf = (id: string): string => unitLabel(board.rows.find((row) => row.id === id)?.requirement ?? '');
    const number = board.focus === null ? 0 : (board.rows.find((row) => row.id === board.focus)?.number ?? 0);
    return {
        ...(board.focus === null
            ? {}
            : { focus: { id: board.focus, number, requirement: labelOf(board.focus) } }),
        ready: board.ready.map((id) => ({ id, requirement: labelOf(id) })),
        counts: {
            open: board.rows.filter((row) => row.status === 'open').length,
            closed: board.rows.filter((row) => row.status === 'closed').length,
        },
        tree: unitTreeLines(board),
    };
}

function boardOf(host: UnitHost): UnitBoard {
    // 聚焦在任务行上（`tasks.focus_unit`），不在 unit 行上 —— 一级账本里它是任务级的单值
    return unitBoard(host.store.listUnits(host.taskId), host.store.taskOf(host.taskId)?.focusUnit ?? null);
}

function need(host: UnitHost, id: string): UnitRecord {
    const unit = host.store.unitOf(host.taskId, id);
    if (unit === undefined) throw new Error(`unit 不存在：${id}（先 unit_list 看现在的树）`);
    return unit;
}

function emit(host: UnitHost, event: string, data: unknown, options?: { quiet?: boolean }): void {
    host.store.appendEvent({ event, subject: host.taskId, data });
    /*
     * 账本变了 → 让宿主把它作为**事件消息**投到房间（2026-12-06 events-only）。
     *
     * 为什么统一挂在这里而不是每个工具各写一遍：`unit_add` / `unit_update` / `unit_drop`
     * 都走 `emit`（那是「账本变了」的唯一记账点），挂一处就不会漏。
     *
     * `quiet`：批量场景用。`unit_add` 一次能建 N 条（每条都 emit 一次记账），
     * 若每条都发一条房间消息就是刷屏 —— 那些调用点传 quiet，由工具在**收尾时**
     * 用下面那个 `notifyChange` 合并成一条。
     */
    if (options?.quiet === true) return;
    if (host.onChange !== undefined) {
        const verb = event === EVENT.added ? 'add' : event === EVENT.dropped ? 'drop' : 'update';
        const payload = data as
        | { ids?: readonly string[]; id?: string; title?: string; requirement?: string; number?: number }
        | undefined;
        const ids = payload?.ids ?? (payload?.id === undefined ? [] : [payload.id]);
        const label =
            payload?.number === undefined
                ? (payload?.requirement ?? payload?.title ?? ids.join(' / '))
                : `#${String(payload.number)} ${payload.requirement ?? payload?.title ?? ''}`.trim();
        host.onChange({ verb, ids, summary: label });
    }
}

/**
 * 把一组变化合并成**一条**房间事件（批量写收尾时调）。
 *
 * 为什么需要它：`unit_add` 一次建 N 条，每条都会 `emit(quiet)` 记账，
 * 但人不需要看 N 条消息 —— 一条「新增 3 条：#7 / #8 / #9」更好读。
 */
function notifyChange(
    host: UnitHost,
    verb: 'add' | 'update' | 'drop',
    rows: readonly { id: string; number?: number; requirement?: string; title?: string }[],
): void {
    if (host.onChange === undefined || rows.length === 0) return;
    const ids = rows.map((row) => row.id);
    const label =
        rows.length === 1
            ? `#${String(rows[0]!.number ?? '')} ${rows[0]!.requirement ?? rows[0]!.title ?? ''}`.replace(/^#\s/, '#').trim()
            : `${String(rows.length)} 条：${rows.map((row) => (row.number === undefined ? row.id : `#${String(row.number)}`)).join(' / ')}`;
    host.onChange({ verb, ids, summary: label });
}

/**
 * 六个工具。返回给模型的都只是**确认 + 变化**，不回整棵树 ——
 * 下一模型步的 system 上下文里已经有全量树（`unitsProvider`），重复只会多花 token 且制造第二份真源。
 */
export function unitTools(host: UnitHost): ToolSet {
    return {
        unit_list: tool({
            description:
                '看这张需求账本的当前状态：`tree` 是一行一条的清单（`x`=做完 / `>`=现在能挑 / `~`=在做），' +
                '`ready` 是现在可以挑的条目。**每轮的 system 上下文里已经有全量**（units 节），' +
                '所以只在「要拿准某个 id / 想知道某条 plan」时才调它，不必先查再动手。',
            inputSchema: z.object({}),
            execute: async () => briefBoard(host),
        }),

        unit_add: tool({
            description: [
                ...(toolReminder(host.remind ?? { prompt: false, envelope: false, tool: false }) === ''
                    ? []
                    : [toolReminder(host.remind as RemindMode)]),
                '往账本里加条目：**一次调用 = 一批**（这件事要做的几条一次给全最好）。',
                '**接到需求、或需求变了的时候，这是第一步** —— 先把「要做成哪些东西」写下来，再动手。',
                '',
                '**账本只有一级**（2026-12-09 用户裁）：一条 unit 就是一条工作，**没有父子、不能嵌套**。',
                '几件事分属不同目标时，直接写成平级的几条 —— 不要把目标当成一条 unit 再往里挂。',
                '',
                '**一条 unit = 一件能被验收的产出**：',
                '· 判据：做完之后能拿什么东西给人看（新行为 / 新接口 / 改好的数据 / 一份能引用的结论）。',
                '· 反例（**别进账本**）：读某文件、改某文件、跑测试、扫尾翻新、提 PR —— ' +
                    '那些是**执行步骤**，不进账本（决策写 journal，进度与输出留在工具记录里）。',
                '· 正例：「deleteRoom 事务化（中途失败不留半个删）」「unit 取消后下游不再引用它，且给得出原因」。',
                '',
                '**字段分工（写错格子就是「把需求当记事本」的根源）**：',
                '· `requirement` = **需求全文**（人说的那段话，可多行）：它是这条工作唯一的名字，没有单独的短名。',
                '· `plan`  = 怎么做：步骤 / 改哪个文件 / 跑什么命令 —— 可长、可推翻、可重写，**不写进 requirement**。',
                '· `checks`= 怎么算完：逐条验收，每条两个勾（bot 勾完成 / 人勾验收）。空 = 人一眼看得见的窟窿。',
                '',
                '粒度参考：一次 2~7 条；再多就看看它们是不是其实是几件独立的事。',
                '`key` 必填：**它就是这条 unit 的 id**（起短名，如 `state` / `cancel-tool`，小写英文 / 数字 / - _，≤24）。',
                '`accept` 写验收口径（一句话能判断完 / 未完）。',
                '',
                '**不要**在这里排先后、写批次：账本只回答「要做成哪些东西」，先做哪个由你每轮自己挑。',
            ].join('\n'),
            inputSchema: z.object({
                items: z
                    .array(
                        z.object({
                            key: z
                                .string()
                                .regex(KEY_PATTERN, 'key 只能是小写字母开头的小写英文 / 数字 / - _，≤24 字符')
                                .describe(
                                    '这条 unit 的 id（自起的短名，如 state / cancel-tool）；后面的项与以后的操作都用它引用',
                                ),
                            requirement: z
                                .string()
                                .optional()
                                .describe(
                                    '需求全文（人说的那段话，可多行）：这条工作**唯一的名字**，也是卡片上显示的内容' +
                                        '（按视图宽度截首行）。写完能被人验收的那件事就写在第一行。**必填**',
                                ),
                            title: z
                                .string()
                                .optional()
                                .describe('@deprecated 没有短名字段了：不传 requirement 时会被当作 requirement'),
                            plan: z
                                .string()
                                .optional()
                                .describe(
                                    '怎么做：步骤 / 改哪个文件 / 跑什么命令。**步骤写这里，不写进 requirement**；可推翻重写。' +
                                        '（老参数名 body 仍可用，会当作 plan）',
                                ),
                            checks: z
                                .array(
                                    z.object({
                                        text: z.string().describe('一条能判断完/未完的验收条件'),
                                        botDone: z.boolean().optional().describe('bot 勾的「我做完了」（缺省未勾）'),
                                        humanDone: z.boolean().optional().describe('人勾的「我验收了」（缺省未勾，别替人签收）'),
                                        note: z.string().optional(),
                                    }),
                                )
                                .optional()
                                .describe(
                                    '怎么算完：逐条验收（如「点导出真的落文件，且首末轮都在」）。**尽量写**：' +
                                        '空数组的人一眼看得见，会回来问你。（老参数 accept 仍可用，会变成第一条）',
                                ),
                            body: z
                                .string()
                                .optional()
                                .describe('@deprecated 改用 plan（步骤 / 怎么做）；两者都给时以 plan 为准'),
                            accept: z
                                .string()
                                .optional()
                                .describe('@deprecated 改用 checks（逐条验收）；给了会变成 checks 的第一条'),
                            owner: z
                                .string()
                                .optional()
                                .describe(
                                    '谁在实现这条（bot 名 / 工作流实例 id；缺省 = 还没人领）。需求是公共的，别把它当「人的认领」',
                                ),
                        }),
                    )
                    .min(1),
            }),
            execute: async ({ items }) => {
                // 先校验整批再动库：半截写入比直接报错更难收拾
                const batchKeys = new Set<string>();
                for (const item of items) {
                    if (!KEY_PATTERN.test(item.key)) {
                        throw new Error(`key 只能用 小写字母开头的小写英文 / 数字 / - _（≤24 字符）：${item.key}`);
                    }
                    if (batchKeys.has(item.key)) throw new Error(`同批 key 重复：${item.key}`);
                    batchKeys.add(item.key);
                }
                // `key` 只是**本批内的别名**：真 id 由系统分配（`u3` ⇔ `#3`）。一级账本，没有第二趟。
                const idOfKey = new Map<string, string>();
                for (const item of items) {
                    const requirement = item.requirement ?? item.title ?? '';
                    if (requirement.trim() === '') throw new Error(`unit 的 requirement（需求全文）不能为空：${item.key}`);
                    const saved = host.store.saveUnit({
                        taskId: host.taskId,
                        requirement,
                        plan: item.plan ?? item.body ?? '',
                        /*
                         * **人那个勾不由模型写**（2026-12-09 用户裁「关闭权在人」）：
                         * `unit_add` 的参数里也有人传过 `humanDone: true` 的路子 —— 新建即「人验收过」，
                         * 随后关闭闸就放行。验收是人的凭据，模型给什么一律按未验收落地。
                         */
                        checks: (item.checks ?? []).map((check, index) => ({
                            id: `c${String(index + 1)}`,
                            text: check.text,
                            botDone: check.botDone === true,
                            humanDone: false,
                            note: check.note ?? '',
                        })),
                        // 来源自动盖章：只认宿主给的「本轮触发消息」，模型填不了也没必要填
                        ...(host.sourceOf?.() === undefined ? {} : { source: host.sourceOf() }),
                        status: 'open',
                        ...(item.owner === undefined ? {} : { owner: item.owner }),
                    });
                    idOfKey.set(item.key, saved.id);
                }
                const added: Array<{ id: string; number: number; key: string; requirement: string }> = [];
                for (const item of items) {
                    const id = idOfKey.get(item.key) ?? '';
                    const saved = host.store.unitOf(host.taskId, id);
                    const number = saved?.number ?? 0;
                    // quiet：批量建 N 条时逐条发消息会刷屏，收尾用 notifyChange 合并成一条
                    const requirement = item.requirement ?? item.title ?? '';
                    emit(host, EVENT.added, { id, number, requirement }, { quiet: true });
                    added.push({ id, number, key: item.key, requirement });
                }
                notifyChange(host, 'add', added);
                const board = boardOf(host);
                return {
                    ok: true,
                    added,
                    ready: board.ready,
                    /*
                     * 建完条目却没聚焦 ⇒ 直接在这一句里指路（2026-12-09 实测：模型建完就往下干，
                     * 账本上永远没有「现在做的那条」，上下文里也读不到 focus）。
                     * 已经聚焦过就不再唠叨：那时新增的条目只是排队。
                     */
                    ...(board.focus === null && board.ready.length > 0
                        ? {
                              next:
                                  '还没有聚焦：用 unit_focus 钉一条（挑最该做的那条），然后**就为它工作** —— ' +
                                  '上下文 units.focus 下一轮会指着它，人也会在「目标」视图的「现在」块里看到',
                          }
                        : {}),
                };
            },
        }),

        unit_focus: tool({
            description:
                '把**这一轮要做的那一条**钉住（任务级单值，同一时刻只有一条）；传 null = 清空。' +
                '换任务时就换它 —— 上下文 `units.focus` 跟着变，人也能在界面上点同一件事。' +
                '一条都还没挑时先用它选一条，再开做；**别同时标好几条**（账本里没有「在做」这个状态了）。',
            inputSchema: z.object({
                id: z.string().nullable().describe('要聚焦的 unit id；null = 取消聚焦'),
            }),
            execute: async ({ id }) => {
                if (id !== null) need(host, id);
                host.store.setUnitFocus(host.taskId, id);
                const unit = id === null ? undefined : host.store.unitOf(host.taskId, id);
                emit(host, EVENT.updated, {
                    id: id ?? '',
                    fields: { focus: id },
                });
                return {
                    ok: true,
                    focus:
                        id === null || unit === undefined
                            ? null
                            : { id, number: unit.number, requirement: unitLabel(unit.requirement) },
                    ready: boardOf(host).ready,
                };
            },
        }),

        unit_update: tool({
            description:
                '改一条 unit：requirement / plan / checks / owner，或推状态（closed=做完、open=退回去重做）。' +
                '**字段分工**：requirement = 需求全文（唯一的名字）；plan = 怎么做；checks = 怎么算完（逐条）。没有 title。' +
                '**账本只有一级**：没有 parent，也没有「由子派生状态」这回事 —— 每个条目自己说了算。' +
                '未知字段不要瞎猜，先 unit_get 看它现在是什么。',
            inputSchema: z.object({
                id: z.string(),
                title: z.string().optional().describe('@deprecated 没有 title 了：传它就当作 requirement 的新值'),
                requirement: z
                    .string()
                    .optional()
                    .describe('用户需求全文（可多行）—— 用户改口时整段替换，卡片正面显示两行'),
                plan: z
                    .string()
                    .optional()
                    .describe('怎么做：步骤 / 改哪个文件 / 跑什么命令 —— 进展不要写这里（进展用 journal）'),
                checks: z
                    .array(
                        z.object({
                            text: z.string(),
                            botDone: z.boolean().optional(),
                            humanDone: z.boolean().optional(),
                            note: z.string().optional(),
                        }),
                    )
                    .optional()
                    .describe('怎么算完：整列替换（逐条，两个勾分开）'),
                owner: z
                    .string()
                    .optional()
                    .describe('谁在实现这条（bot 名 / 工作流实例 id）；空串 = 还没人领'),
                body: z.string().optional().describe('@deprecated 改用 plan'),
                accept: z.string().optional().describe('@deprecated 改用 checks（给了会变成第一条）'),
                status: z.enum(UNIT_STATUSES).optional().describe('open / closed'),
            }),
            execute: async ({ id, title, requirement, plan, checks, owner, body, accept, status }) => {
                const current = need(host, id);
                /*
                 * 重写验收时 **人那个勾原样保留**（2026-12-09 用户裁「关闭权在人」）：
                 * bot 写 checks 只能改文本与 botDone —— 不然 model 随手把 `humanDone: true` 塞进参数
                 * 就等于替人验收了，这条规矩形同虚设。
                 */
                /*
                 * 模型要写的验收（`accept` 是老字段，等价于「只有一条」）。
                 * `undefined` = 这次不动验收，原样留着。
                 */
                const requested: Array<{ text: string; botDone?: boolean; note?: string }> | undefined =
                    checks ??
                    (accept === undefined ? undefined : [{ text: accept, botDone: false, note: '' }]);
                /*
                 * **人勾过的验收不许被删**（2026-12-09 复审：`checks: []` 能一把清空，
                 * 闸只拦关闭、不拦删验收，人的勾与文字都不可恢复）。
                 * 只按文本比：改措辞等于换了一条新的验收 —— 那时该先跟人说一声，工具层不替它兜。
                 */
                if (requested !== undefined) {
                    const acceptedTexts = new Set(
                        current.checks.filter((check) => check.humanDone).map((check) => check.text),
                    );
                    const missing = [...acceptedTexts].filter(
                        (text) => !requested.some((check) => check.text === text),
                    );
                    if (missing.length > 0) {
                        throw new Error(
                            `不能删掉人已经验收过的条目：${missing.join(' / ')} —— ` +
                                '验收是人的凭据；确实要去掉先跟人确认，别用 unit_update 抹掉',
                        );
                    }
                }
                const nextChecks =
                    requested === undefined
                        ? current.checks
                        : requested.map((check, index) => {
                              /*
                               * 人的勾只按**同一条验收（文本相同）**继承 —— 不看下标。
                               * 下标兜底会把「新加的一条」继承成上一条的勾（复审实测：一条人从没看过的
                               * 验收显示成「人验收过」，于是关闭闸放行）。
                               */
                              const same = current.checks.find((item) => item.text === check.text);
                              return {
                                  id: `c${String(index + 1)}`,
                                  text: check.text,
                                  botDone: check.botDone === true,
                                  humanDone: same?.humanDone ?? false,
                                  note: check.note ?? '',
                              };
                          });
                const nextStatus = status ?? current.status;
                /*
                 * **关闭权在人**（2026-12-09 用户：「在验收没有被全部通过时，bot 不能关闭需求，
                 * 只有 user 可以自己关闭，因为需求是为用户服务的」）。
                 * 关闭未完成的条目 = 取消 —— 那也归人，不归 bot（bot 要取消用 unit_drop，留 reason）。
                 */
                if (nextStatus === 'closed' && current.status !== 'closed') {
                    if (nextChecks.length === 0) {
                        throw new Error(
                            `${id} 还没有验收口径（checks），不能关闭 —— 先补上「怎么算完」；` +
                                '关闭权在人：bot 只能勾 botDone 等人验收',
                        );
                    }
                    const pending = nextChecks.filter((check) => !check.humanDone);
                    if (pending.length > 0) {
                        throw new Error(
                            `${id} 还有 ${String(pending.length)} 条验收没被人勾通过（${pending
                                .map((check) => check.text)
                                .join(' / ')}）：关闭权在人 —— ` +
                                'bot 只能把 botDone 勾上、然后等人验收；人也可以自己关（关掉未完成的条目 = 取消）',
                        );
                    }
                }
                const next = host.store.saveUnit({
                    taskId: host.taskId,
                    id,
                    // 没有 title 字段了：老参数 title 只在 requirement 缺省时当它的新值
                    requirement: requirement ?? title ?? current.requirement,
                    plan: plan ?? body ?? current.plan,
                    checks: nextChecks,
                    status: nextStatus,
                    ...(owner === undefined ? {} : { owner }),
                });
                const fields = {
                    ...(requirement === undefined && title === undefined ? {} : { requirement: requirement ?? title }),
                    ...(plan === undefined ? {} : { plan }),
                    ...(checks === undefined ? {} : { checks }),
                    ...(owner === undefined ? {} : { owner }),
                    ...(body === undefined ? {} : { body }),
                    ...(accept === undefined ? {} : { accept }),
                    ...(status === undefined ? {} : { status }),
                };
                // 关闭的正是聚焦的那条 ⇒ 聚焦自动清掉（不做这一步的话，界面上「现在」会指着一条已关闭的卡）
                if (next.status === 'closed' && host.store.unitFocusOf(host.taskId) === id) {
                    host.store.setUnitFocus(host.taskId, null);
                }
                emit(host, EVENT.updated, { id, fields });
                const board = boardOf(host);
                // 回给模型的每一句都带上「号 + 标题」：它接下来对人复述时就不用去猜 slug 是什么
                return {
                    ok: true,
                    id,
                    number: next.number,
                    requirement: unitLabel(next.requirement),
                    status: next.status,
                    ready: board.ready,
                    /*
                     * 这条刚变成「等验收」⇒ 直接把「去跟人说一句」放在返回里
                     * （2026-12-09 用户裁：把等你验收喊出来。人是唯一能关它的人，闷着不说等于沉底）。
                     */
                    ...(board.waiting.includes(id)
                        ? {
                              next:
                                  `#${String(next.number)} 的验收你这边都勾完了 —— 在正文里跟人说一句「等你验收」，` +
                                  '别自己关（关闭权在人）；然后接着挑下一条',
                          }
                        : {}),
                };
            },
        }),

        unit_drop: tool({
            description:
                '取消一条 unit：**从账本里真删掉**（只有一级，不会牵连别的条目）。' +
                '必须给 reason —— 事件里会留下需求首行 + reason，所以「这条为什么没了」以后还查得到。',
            inputSchema: z.object({
                id: z.string(),
                reason: z.string().min(1).describe('为什么取消（一句话，给未来的自己看）'),
            }),
            execute: async ({ id, reason }) => {
                const current = need(host, id);
                if (host.store.unitFocusOf(host.taskId) === id) host.store.setUnitFocus(host.taskId, null);
                host.store.removeUnit(host.taskId, id);
                emit(host, EVENT.dropped, { id, requirement: unitLabel(current.requirement), reason });
                return {
                    ok: true,
                    dropped: id,
                    ready: boardOf(host).ready,
                };
            },
        }),

        unit_get: tool({
            description:
                '看一条 unit 的全文（requirement / plan / checks / source / 状态 / owner）。' +
                '`requirement` = 需求全文（这条工作唯一的名字）；`plan` = 怎么做（步骤）；' +
                '`checks` = 怎么算完（逐条，两个勾分开；空数组 = 还没写，该补）；`source` = 这条需求来自哪句人话。',
            inputSchema: z.object({ id: z.string() }),
            execute: async ({ id }) => {
                const unit = need(host, id);
                const row = boardOf(host).rows.find((item) => item.id === id);
                return {
                    id: unit.id,
                    number: unit.number,
                    requirement: unit.requirement,
                    plan: unit.plan,
                    checks: unit.checks,
                    owner: unit.owner,
                    // 来源由宿主盖章（模型看不到 message id，不该由它填）
                    source: unit.source,
                    status: row?.status ?? unit.status,
                };
            },
        }),

        // 历史不在界面上看，但要能查：unit_drop 之后「它曾经是什么、为什么被取消」
        unit_history: tool({
            description: '查这本账本的历史事件（新增 / 改动 / 删除 + 原因），新→旧。',
            inputSchema: z.object({ limit: z.number().int().min(1).max(200).optional() }),
            execute: async ({ limit }) => {
                const events = host.store.eventsOf(host.taskId, EVENT_PREFIX, limit ?? 30);
                return {
                    events: events.map((event) => ({
                        at: event.at,
                        event: event.event.slice(EVENT_PREFIX.length),
                        data: event.data,
                    })),
                };
            },
        }),
    };
}
