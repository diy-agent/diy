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
// 真决策挤出去。取消 = 真删，但删除前把需求首行 / reason 记进事件，所以「这步为什么没了」答得出。

import { tool, type ToolSet } from 'ai';
import { z } from 'zod';

import { UNIT_STATUSES, type Store, type UnitRecord } from '@diy-agent/entity-runtime';
import { unitBoard, unitLabel, unitPoolLines, type UnitBoard } from '@diy-agent/work';
import { toolReminder, type RemindMode } from '@diy-agent/entity-runtime';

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
}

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
 * `pool` 是行动指令（待选池一行一条）；批内成员在 `batch.requirements` 里，不在这里重复。
 */
function briefBoard(host: UnitHost) {
    const board = boardOf(host);
    const labelOf = (id: string): string => unitLabel(board.rows.find((row) => row.id === id)?.requirement ?? '');
    return {
        ready: board.ready.map((id) => ({ id, requirement: labelOf(id) })),
        counts: {
            open: board.rows.filter((row) => row.status === 'open').length,
            closed: board.rows.filter((row) => row.status === 'closed').length,
        },
        pool: unitPoolLines(board),
        // 当前批摘要（2026-12-13，u8）：回包里给一眼就能用的那几项 —— 全量在上下文 units 节
        ...(board.batch === undefined
            ? {}
            : {
                  batch: {
                      id: board.batch.id,
                      title: board.batch.title,
                      requirements: board.batch.requirements.length,
                      todos: {
                          done: board.batch.todos.filter((todo) => todo.done).length,
                          total: board.batch.todos.length,
                      },
                      notesPending: board.batch.notes.filter((note) => note.state !== 'done').length,
                  },
              }),
    };
}

function boardOf(host: UnitHost): UnitBoard {
    // 工作范围 = 当前批次（2026-12-13：单条需求的焦点退役）—— 不带它，回包与上下文就看不到
    // 「这批怎么做」，会把批内成员当池子里的候选。
    return unitBoard(host.store.listUnits(host.taskId), host.store.activeBatchOf(host.taskId));
}

/**
 * 账本的四步用法 —— `unit_*` 与 `unit_batch` 的描述共用这一段。
 *
 * 为什么整段共用而不是各写一份：工具描述是模型**唯一**会认真读的说明书，
 * 两处写两遍迟早分叉（一处说「先开批」、另一处说「先落需求」，模型就卡住）。
 * 谁改这段，两个工具同时变。
 */
export const ACCOUNT_FLOW = [
    '**账本怎么用（四步）**',
    '1. `unit_add` —— 先落「要做成哪些东西」，一条 = 一件能被验收的产出（只写「要什么」）；',
    '2. `unit_batch({ action: "open", title, requirements })` —— 把要一起做的几条开成一批',
    '   （requirements 有序 = 做的顺序），做法 / 验收 / 统一的勾都写在这批上；',
    '3. 做活时把批次的 `todos` 一条条勾上（`unit_batch({ action: "update", todos })`），',
    '   条目本身不用你关 —— 收批时一次关掉；',
    '4. `unit_batch({ action: "accept" })` —— 两把闸都开才收得掉：todo 全勾 + 人的批注全收掉。',
].join('\n');

function need(host: UnitHost, id: string): UnitRecord {
    const unit = host.store.unitOf(host.taskId, id);
    if (unit === undefined) throw new Error(`unit 不存在：${id}（先 unit_list 看现在的树）`);
    return unit;
}

/**
 * 六个工具。返回给模型的都只是**确认 + 变化**，不回整棵树 ——
 * 下一模型步的 system 上下文里已经有全量树（`unitsProvider`），重复只会多花 token 且制造第二份真源。
 */
export function unitTools(host: UnitHost): ToolSet {
    return {
        unit_list: tool({
            description:
                '看这张账本的当前状态：`pool` 是待选池（一行一条：`- [>] #5 需求首行 (u5)`）、' +
                '`counts` 是条数、`batch` 是当前批（含 todo 勾到哪、人的意见收了没）。' +
                '**每轮的 system 上下文里已经有全量**（units 节），所以只在「要拿准某个 id」时才调它。' +
                '「这批怎么做」不在这条工具里，在 `unit_batch`。',
            inputSchema: z.object({}),
            execute: async () => briefBoard(host),
        }),

        unit_add: tool({
            description: [
                ...(toolReminder(host.remind ?? { prompt: false, envelope: false, tool: false }) === ''
                    ? []
                    : [toolReminder(host.remind as RemindMode)]),
                '往账本里加条目：**一次调用 = 几条需求**（这件事要做的几条一次给全最好）。',
                '**接到需求、或需求变了的时候，这是第一步** —— 先把「要做成哪些东西」写下来，再动手。',
                '',
                ACCOUNT_FLOW,
                '',
                '**别拿它干什么**：不要在这里写做法 / 步骤 / 勾（那是 `unit_batch` 的）、' +
                    '不要用它记进展（进展进 journal 与工具记录）、不要为还没想清楚的事硬凑条目。',
                '',
                '**账本只有一级**（2026-12-09 用户裁）：一条 unit 就是一条工作，**没有父子、不能嵌套**。',
                '几件事分属不同目标时，直接写成平级的几条 —— 不要把目标当成一条 unit 再往里挂。',
                '',
                '**一条 unit = 一件能被验收的产出**：',
                '· 判据：做完之后能拿什么东西给人看（新行为 / 新接口 / 改好的数据 / 一份能引用的结论）。',
                '· 反例（**别进账本**）：读某文件、改某文件、跑测试、扫尾翻新、提 PR —— ' +
                    '那些是**执行步骤**，不进账本（决策写 journal，进度与输出留在工具记录里）。',
                '· 正例：「deleteChat 事务化（中途失败不留半个删）」「unit 取消后下游不再引用它，且给得出原因」。',
                '',
                '**只写「要什么」**（2026-12-12 用户裁）：',
                '· `requirement` = **需求全文**（人说的那段话，可多行）：它是这条工作唯一的名字，没有单独的短名。',
                '· `key` = 这条 unit 的 id（你自己的短名，如 `state` / `cancel-tool`，≤24 字符）。',
                '',
                '**这里没有计划、也没有 todo** —— 它们属于「这一批怎么做」（`unit_batch`），不写在单条上：',
                '同一片的几条一起做时，先开一批（`unit_batch({ action: "open", title, requirements })`），',
                '做法与统一的勾都写在批次里。还没挑进批的条目只有一个需求句，**不许为还没做的事写计划**。',
                '',
                '粒度参考：一次 2~7 条；再多就看看它们是不是其实是几件独立的事。',
                '**不要**在这里排先后：账本只回答「要做成哪些东西」，先做哪个由你每轮自己挑。',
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
                    const requirement = item.requirement ?? '';
                    if (requirement.trim() === '') throw new Error(`unit 的 requirement（需求全文）不能为空：${item.key}`);
                    /*
                     * 只写「要什么」（2026-12-12 用户裁「批次是容器」）：
                     * plan / todos / accept 再也不落在 unit 上 —— 它们属于批次（`unit_batch`）。
                     */
                    const saved = host.store.saveUnit({
                        taskId: host.taskId,
                        requirement,
                        // 来源自动盖章：只认宿主给的「本轮触发消息」，模型填不了也没必要填
                        ...(host.sourceOf?.() === undefined ? {} : { source: host.sourceOf() }),
                        status: 'open',
                    });
                    idOfKey.set(item.key, saved.id);
                }
                const added: Array<{
                    id: string;
                    number: number;
                    key: string;
                    requirement: string;
                }> = [];
                for (const item of items) {
                    const id = idOfKey.get(item.key) ?? '';
                    const saved = host.store.unitOf(host.taskId, id);
                    const number = saved?.number ?? 0;
                    const requirement = item.requirement ?? '';
                    added.push({ id, number, key: item.key, requirement });
                }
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
                    ...(board.batch === undefined && board.ready.length > 0
                        ? {
                              next:
                                  '还没有当前批次：**工作只能在批次里做** —— 挑要一起交付的几条，' +
                                  '用 unit_batch({ action: "open", title, requirements }) 开一批（做法与 todo 写在这批上）',
                          }
                        : {}),
                };
            },
        }),

        unit_update: tool({
            description:
                '改一条 unit：需求正文（人改口径时照抄人的话）或状态。' +
                '**什么时候用**：人把需求说变了、或这条要退回重做（`status: "open"`）。' +
                '**别拿它干什么**：做法 / 勾 / 验收 / 人的意见都不在 unit 上 —— 那些用 `unit_batch`；' +
                'bot **关不掉**一条需求（关闭权在人），要把活收回用 `unit_drop` 并写 reason。' +
                '拿不准这条现在是什么，先 `unit_get`。',
            inputSchema: z.object({
                id: z.string(),
                requirement: z
                    .string()
                    .optional()
                    .describe('用户需求全文（可多行）—— 用户改口时整段替换，卡片正面显示两行'),
                status: z.enum(UNIT_STATUSES).optional().describe('open / closed'),
            }),
            execute: async ({ id, requirement, status }) => {
                const current = need(host, id);
                const nextStatus = status ?? current.status;
                /*
                 * **关闭权在人**（2026-12-09 用户：「在验收没有被全部通过时，bot 不能关闭需求，
                 * 只有 user 可以自己关闭，因为需求是为用户服务的」）。
                 * 关闭未完成的条目 = 取消 —— 那也归人，不归 bot（bot 要取消用 unit_drop，留 reason）。
                 */
                if (nextStatus === 'closed' && current.status !== 'closed') {
                    /*
                     * **关闭权在人**（2026-12-09 用户裁，2026-12-10 再简化）：
                     * 人不再逐条勾 —— 「验收」就是人在界面上点一次（`units.accept` / 卡片上的「验收」）。
                     * 所以 bot 这条路上**没有任何合法的关闭**：把 botDone 勾上、在正文里说一句即可。
                     * 人想放弃一条就自己关（关掉未完成 = 取消）；bot 要收回需求用 unit_drop（留 reason）。
                     */
                    throw new Error(
                        `${id} 关不掉：关闭权在人 —— 把这一批的 todo 勾完（走 unit_batch），` +
                            '然后在正文里跟人说一句「#N 等你验收」；人点一次「完成」就成了',
                    );
                }
                /*
                 * 人的意见已经归到批次上（2026-12-13 用户裁）：条目上不再有 reviewNotes 这一维，
                 * 回应批注走 `unit_batch({ action: "reply", noteId, reply })`。
                 */
                const next = host.store.saveUnit({
                    taskId: host.taskId,
                    id,
                    requirement: requirement ?? current.requirement,
                    status: nextStatus,
                });
                const board = boardOf(host);
                // 回给模型的每一句都带上「号 + 标题」：它接下来对人复述时就不用去猜 slug 是什么
                return {
                    ok: true,
                    id,
                    number: next.number,
                    requirement: unitLabel(next.requirement),
                    status: next.status,
                    ready: board.ready,
                };
            },
        }),

        unit_drop: tool({
            description:
                '取消一条 unit：**从账本里真删掉**（账本只有一级，不牵连别的条目）。' +
                '**什么时候用**：这条需求不做了 / 记错了 / 与别条重复。' +
                '**别拿它干什么**：不是「这条做完了」（做完走收批），也不是「从这批移走」' +
                '（那是 `unit_batch({ action: "kick" })`，条目回池、不删）。必须给 reason。',
            inputSchema: z.object({
                id: z.string(),
                reason: z.string().min(1).describe('为什么取消（一句话，给未来的自己看）'),
            }),
            execute: async ({ id, reason }) => {
                const current = need(host, id);
                host.store.removeUnit(host.taskId, id);
                /*
                 * 档案表退役（2026-12-13）：但「这条为什么没了」必须有人答得出 ——
                 * 于是写进 journal（那是给人看的过程记录，已经有它自己的入口）。
                 */
                host.store.appendJournal(host.taskId, {
                    kind: 'decision',
                    text: `取消需求 #${String(current.number)}（${unitLabel(current.requirement)}）：${reason}`,
                });
                return {
                    ok: true,
                    dropped: id,
                    ready: boardOf(host).ready,
                };
            },
        }),

        unit_get: tool({
            description:
                '看一条 unit 的全文：需求正文、状态、它来自哪句人话、以及它在哪一批。' +
                '**什么时候用**：要复述/引用某条、或核对它到底是不是人说的那句。' +
                '**别拿它干什么**：批级内容（做法 / 勾 / 验收 / 人的意见）不在这条里 —— 看 `unit_batch`。',
            inputSchema: z.object({ id: z.string() }),
            execute: async ({ id }) => {
                const unit = need(host, id);
                const row = boardOf(host).rows.find((item) => item.id === id);
                // 它在哪一批：只报批号（批级内容用 unit_batch 看，不在这里挡一份）
                const batch = host.store.activeBatchOf(host.taskId);
                return {
                    id: unit.id,
                    number: unit.number,
                    requirement: unit.requirement,
                    // 意见归批次（2026-12-13）：条目上不再回批注，看批次卡的 notes
                    reviewNotes: [],
                    ...(batch?.requirements.includes(id) === true ? { batch: batch.id } : {}),
                    // 来源由宿主盖章（模型看不到 message id，不该由它填）
                    source: unit.source,
                    status: row?.status ?? unit.status,
                };
            },
        }),

    };
}
