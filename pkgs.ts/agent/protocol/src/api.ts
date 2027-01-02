/**
 * api.ts —— diy 的**完整 RPC 面**（浏览器侧的唯一 API）。
 *
 * 为什么放在 protocol：服务端（apps/diy）与客户端（chat-transport / entity-chat）
 * 必须拿同一棵树 —— 方法名、入参形状、哪些是流，只有一份定义。protocol 本来就是
 * 两端共用的协议层（纯 TS + zod，无 node / UI 依赖）。
 *
 * 输出大多用 `z.unknown()`：领域对象（Chat / Item / Snapshot…）的形状在 protocol 里
 * 已有 TS 类型，这里不重复定义一遍 zod（重复就会漂移）；调用方在边界处断言类型。
 * **入参**仍然逐字段校验 —— 那是网络边界，错误必须在这里拦。
 *
 * 挂载：服务端 `server.use({ prefix: 'diy', api: diyApi, handlers })`；
 * 客户端 `createTypedClient(binding, diyApi, { prefix: 'diy' })`。
 */

import { ctxField, defineContext, RpcSchema } from '@diy-agent/rpc';
import { z } from 'zod';

import { WORKITEM_PRIORITIES } from './priority';

const Any = z.unknown();
const Id = z.string().min(1);
const Data = z.record(z.string(), Any);

/**
 * 调用者身份 / 来源（2027-01-01，Work #274 u5）：**走 RPC 的 wire 上下文（header）**，
 * 不再由调用方在每个方法的入参里显式传 `actor`。
 *
 * 来源：
 *   · `human`——人（浏览器界面 / 人用 CLI 发起），`id` 是人名（如 `我`）；
 *   · `bot`——某个 agent（`id` = botId），由 run_code / agent 工具运行时自动带；
 *   · `client`——本机客户端 / 脚本（未声明具体身份时的兜底来源，`id` 可写脚本名）；
 *   · `system`——系统内部（自动挡 / 监督器）。
 *
 * 鉴权口径不变：人参与挡只收 `human`。
 */
export const DIY_ACTOR_KINDS = ['human', 'bot', 'system', 'client'] as const;
export type DiyActorKind = (typeof DIY_ACTOR_KINDS)[number];
export interface DiyActor {
    readonly kind: DiyActorKind;
    readonly id?: string;
}

export const diyActorSchema = z.object({
    kind: z.enum(DIY_ACTOR_KINDS).describe('调用者种类：human = 人；bot = agent；system = 监督器/系统；client = 本机客户端/脚本'),
    id: z.string().optional().describe('身份标识（human 名字 / botId / 系统组件名 / 客户端名，可选）'),
});

/** 调用面（Wire #274 u5 / #336 u1）：ui = 浏览器界面；api = 程序 / run_code；cli = 命令行。 */
export const DIY_VIAS = ['ui', 'api', 'cli'] as const;
export type DiyVia = (typeof DIY_VIAS)[number];
export const diyViaSchema = z.enum(DIY_VIAS);

/** diy RPC 的调用上下文（wire 字段）：header 里带，服务端按 zod 解析成 ctx。 */
export interface DiyCallContext {
    readonly requestId?: string;
    readonly botId?: string;
    readonly chatId?: string;
    readonly actor?: DiyActor;
    readonly via?: DiyVia;
}

export const diyContext = defineContext<DiyCallContext>({
    requestId: ctxField(z.string().optional()),
    botId: ctxField(z.string().optional()),
    chatId: ctxField(z.string().optional()),
    actor: ctxField(diyActorSchema.optional()),
    via: ctxField(diyViaSchema.optional()),
});

/** diy 全部 procedure 共用的 factory（带 ctx 类型：handler 的 `opts.ctx.actor` 来自这里）。 */
const diy = RpcSchema.of(diyContext);

/**
 * 一条附件 ref 的**入参**形状（与 `@diy-agent/attachment` 的 `AttachmentRef` 对齐）。
 *
 * 为什么不直接 `z.unknown()`：附件是网络边界上少有的「形状错了会静默丢图」的输入 ——
 * `relPath` 拼成 `relpath`、`kind` 漏掉，都要在这里就炸，而不是等到模型答非所问。
 * 真源仍在那份 TS 类型 + `parseAttachmentRef`；这里只挡一眼看得出的非法。
 */
const AttachmentRefInput = z.object({
    type: z.enum(['stored', 'linked']),
    id: Id,
    kind: z.enum(['image', 'file', 'archive', 'dir']),
    mime: z.string().min(1),
    bytes: z.number().int().nonnegative(),
    displayName: z.string().min(1),
    source: z.enum(['paste', 'drop', 'pick', 'path', 'url', 'tool', 'relay']),
    createdAt: z.number().int().nonnegative(),
    sha256: z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .optional(),
    image: z.object({ width: z.number().int().positive(), height: z.number().int().positive() }).optional(),
    origin: z
        .object({
            url: z.string().optional(),
            toolCallId: z.string().optional(),
            chatId: z.string().optional(),
            originalPath: z.string().optional(),
        })
        .optional(),
    listing: z
        .object({
            count: z.number().int().nonnegative(),
            bytes: z.number().int().nonnegative().optional(),
            sample: z.array(z.string()),
            truncated: z.boolean().optional(),
        })
        .optional(),
    relPath: z.string().min(1).optional(),
    path: z.string().min(1).optional(),
});

/** 一条消息最多带几个附件（挡「把整个相册拖进来」那种） */
export const MAX_ATTACHMENTS_PER_MESSAGE = 8;

const Attachments = z.array(AttachmentRefInput).max(MAX_ATTACHMENTS_PER_MESSAGE).optional();

/**
 * `chat.send` 的**来源**（2027-01-01，Wire #336 u1）：不再由入参手传，由 RPC 上下文派生 ——
 * 形状对齐 `EventSource`（`types.ts`），只放真·发言者两种：human / bot。
 * system / client / job / plugin 不是「谁往房间里说了句话」的来源，派生时直接拒。
 */
export type MessageSource =
    | { kind: 'human'; id: string; label?: string; via?: DiyVia }
    | { kind: 'bot'; botId: string; label?: string };

/**
 * 任务（2026-12-11，u248）：**域自己回答「建 / 改 / 删」**，不再走 `chats.*`。
 *
 * 以前三个动作挤在 `chats.create/update/remove` 里，入参还得带 `type: 'task' | 'project'`——
 * 一个泛型「建房」接口同时管两种域对象，正是「房」这层壳的语言。现在各归各的：
 * 建任务必须给 `projectId`（任务必须有归属），建项目给名字与目录。
 */
export const worksApi = diy.group({
    children: {
        /**
         * Work 列表（批 11 / u43）：Work 不再有自己的聊天房，`chat.list` 不再投影它们；
         * 侧栏 / Work 页的 Work 行从这条取（含 owner dir bot / 覆盖字段）。
         */
        list: diy.unary({
            input: { projectId: Id.optional().describe('只看这个项目下的 Work（缺省 = 全部）') },
            output: Any,
        }),
        /**
         * **需求收纳台账**（2027-01-01，Work #274 u1）：按约定自动汇总
         * 需求（WorkItem）↔ 任务（Work）↔ worktree / 分支 / PR 的对应关系（不新建表）。
         *
         * 约定：worktree `<Work 号>-<主题>`（`<repo>.worktrees/`）、分支 `feat/<号>-<主题>`、
         * PR 标题带 `(Work #号)`（也认 head 分支名里的 `<号>-`）。外部读取失败只进 `notes`，不抛。
         */
        ledger: diy.unary({
            input: {
                projectId: Id.optional().describe('只看这个项目下的 Work（缺省 = 全部项目）'),
                includeClosed: z.boolean().optional().describe('true = 连已归档（closed）的 Work 一起列（缺省 false）'),
            },
            output: Any,
        }),
        create: diy.unary({
            input: {
                projectId: Id.describe('归属项目（任务必须有归属）'),
                title: z.string().min(1).describe('任务标题（= 一个完整需求单元）'),
                dir: z.string().min(1).optional().describe('工作目录（缺省继承项目）'),
                type: z
                    .string()
                    .min(1)
                    .optional()
                    .describe('工作类型 id（项目工作规范 types 里的一条）：给了就等价建后 setWorkType（挂该 type 的 flow，游标置首步）'),
                workItems: z
                    .array(
                        z.object({
                            workitem: z.string().min(1).describe('WorkItem 全文'),
                            priority: z.enum(WORKITEM_PRIORITIES).describe('优先级 P0（最高）→ P3（必填；人可稍后改）'),
                        }),
                    )
                    .min(1)
                    .describe('WorkItem 清单（必填，至少 1 条，每条必须带 priority）：建 Work 时一起建成 open'),
            },
            output: Any,
        }),
        /**
         * 给 Work 派执行者（worker；Work #281：执行者并回 Work，1:1）并投首条说明叫醒它。
         * 新派活 = assign worker（建 worker bot + Session，写进 Work 执行者列，不建子 Work 账本）。
         * 幂等键 requestId（同 Work + 同 requestId 再派返回已存在执行者）；autoStart≠false 时把 prompt 投进 worker Session。
         * 返回 { work: worker Session 投影（id=sessionId·type=worker）, worker, created, messageId }。
         */
        spawn: diy.unary({
            input: {
                workId: Id.describe('Work（任务）id：把执行者派到这张 Work 上'),
                title: z.string().optional().describe('worker 首条说明标题（可省，缺省取 Work 标题）'),
                workItems: z
                    .array(z.string().min(1))
                    .optional()
                    .describe('交付 WorkItem 清单（只写进首条说明，不建子账本）'),
                plan: z.string().optional().describe('派活约束 / 验收场景（写进首条任务说明）'),
                requestId: z.string().min(1).optional().describe('幂等派活键（同 Work + requestId 只建一个执行者；不给 = 不幂等）'),
                prompt: z.string().optional().describe('给 worker 的首条任务说明（缺省自动拼）'),
                autoStart: z.boolean().optional().describe('自动开工（缺省 true：投首条消息叫醒 worker）'),
                fileScope: z
                    .array(z.string().min(1))
                    .optional()
                    .describe(
                        '本次任务预计改的文件 / 目录范围（如 pkgs.ts/agent/entity-runtime/src/system-context.ts 或 pkgs.ts/agent/tools/）：派活时与活跃 worktree 已改文件做 overlap 预检，命中 → 返回到结果 overlap.warnings 并拼进 worker 首条说明',
                    ),
            },
            output: Any,
        }),
        update: diy.unary({
            input: {
                id: Id.describe('任务 id'),
                title: z.string().optional().describe('新标题'),
                status: z.enum(['open', 'closed']).optional().describe('打开 / 关闭'),
                intent: z
                    .enum(['active', 'parked'])
                    .optional()
                    .describe('Work 意图（Work #347 u1）：active = 在办（默认，watch 巡检）| parked = 已搁置（watch 不扫）'),
                flowId: z
                    .string()
                    .nullable()
                    .optional()
                    .describe('工作流：该项目工作规范里的一条 flow id = 工作流态；null = 普通态'),
                type: z
                    .string()
                    .nullable()
                    .optional()
                    .describe('工作类型 id（项目规范 types 里的一条）：换 type 直接切 flow（游标重置到首步）；null = 无 flow'),
                approvalMode: z
                    .enum(['auto', 'human'])
                    .nullable()
                    .optional()
                    .describe(
                        '审批挡覆写：auto 自动挡（bot 可调 works.accept 验收/结案，不用等人；不自动关）| human 人接管（只等人验收）| null = 跟随 project bot / 全局默认',
                    ),
                data: Data.optional().describe('其余要写的键（与现有合并；pin 等走这里）'),
            },
            output: Any,
        }),
        /** 返回 { id, deleted: string[] }（任务只删自己） */
        remove: diy.unary({ input: { id: Id.describe('任务 id') }, output: Any }),
        /**
         * 工作目录（taskDir = 白板 / 数据交换；Work #352 u8）：路径 + 顶层条目（kind/size/count）+ brief.md 全文。
         * 界面 Work 卡「工作目录」入口用（只读；不做编辑）。
         */
        workDir: diy.unary({ input: { id: Id.describe('Work id') }, output: Any }),
        /**
         * 工作目录里看单个文件内容（只读预览；Work #354 u5）：相对路径、≤256KB、二进制 / 非文本不预览。
         * 路径穿越 / 出目录直接拒。
         */
        workDirFile: diy.unary({
            input: {
                id: Id.describe('Work id'),
                path: z.string().min(1).describe('相对工作目录的文件路径（如 notes/x.md 或 brief.md）'),
            },
            output: Any,
        }),
        /**
         * **Work 级验收**（2026-12-28 u74）：可验收判据与自动挡同一套 ——
         * 至少一条 WorkItem 且全部 done/closed + flow 走完（无 flow 或 current=null）+ 无在办执行者
         * （在办 = Work open 且 执行者会话 activity running/queued 或 review_state=pending，2026-12-30 v3）。
         * 通过 → 一次性把该 Work 的 done 条目标 closed，再 close 归档（status=closed / closedAt / 清 pin）。
         * 审批挡沿用 `assertAcceptActor`：human 挡只允许人（bot 不能调），auto 挡允许 bot。
         */
        accept: diy.unary({
            input: {
                id: Id.describe('Work id'),
                note: z
                    .string()
                    .optional()
                    .describe('结案描述（一段话：做了什么 / 证据 / 遗留）—— 落 work_events（kind=settled）与 journal'),
            },
            output: Any,
        }),
        /**
         * **Work 级打回**：该 Work 的 done WorkItem 全都退回 open（Work 保持 open），
         * 原因写 journal + 房间公告。审批挡同 accept（human 挡只允许人；assertAcceptActor）。
         */
        reject: diy.unary({
            input: {
                id: Id.describe('Work id'),
                reason: z.string().optional().describe('为什么打回（可选，写进 journal）'),
            },
            output: Any,
        }),
        /**
         * 执行者（2026-12-30 执行者建模 v3 / Work #305：executor = worker_bot_id ?? owner_bot_id；
         * 生命周期状态机已删 —— 只留底层换人（assign）/ 查（list + activity）/ 交付写（write））。
         */
        worker: diy.group({
            desc: 'Work 的执行者（派生读模型）：assign（换人底层 RPC）/ list（+ activity）/ write（fencing）',
            children: {
                assign: diy.unary({
                    input: {
                        workId: Id.describe('Work id'),
                        parentBotId: Id.optional().describe(
                            '派活者 bot id（缺省 = ctx.actor 的 bot id，再缺省 = Work 的 owner bot）',
                        ),
                        requestId: z.string().min(1).optional().describe('幂等键'),
                        reason: z.string().optional().describe('换执行者原因（落 executor_changed.data.reason）'),
                    },
                    output: Any,
                }),
                list: diy.unary({
                    input: {
                        workId: Id.optional().describe('只看这个 Work 的执行者'),
                        workIds: z
                            .array(Id)
                            .min(1)
                            .max(500)
                            .optional()
                            .describe('只看这几个 Work 的执行者（批量）'),
                        workerBotId: Id.optional(),
                        parentBotId: Id.optional(),
                        activity: z
                            .boolean()
                            .optional()
                            .describe('false = 不算 activity 投影（只要执行者行）'),
                    },
                    output: Any,
                }),
                write: diy.unary({
                    input: {
                        workId: Id.describe('Work id'),
                        workitemId: Id.describe('WorkItem id'),
                        workerBotId: Id.describe('worker bot id'),
                        token: z.number().int().describe('fencing token（必须是当前执行者的 token）'),
                        deliverable: z.string().optional().describe('交付正文（不给 = 不改）'),
                        receipt: z.string().optional().describe('回执（做了什么 + 证据；不给 = 不改）'),
                    },
                    output: Any,
                }),
            },
        }),
        /** 动态步骤（work_steps；Work #283 试验）：do|wait + type/data；横向流程保证 */
        steps: diy.group({
            desc: '动态步骤 work_steps：列 / 增 / 改 / notify / receipt / complete / cancel',
            children: {
                list: diy.unary({
                    input: { workId: Id.describe('Work id') },
                    output: Any,
                }),
                add: diy.unary({
                    input: {
                        workId: Id.describe('Work id'),
                        id: z.string().min(1).describe('可读 slug（Work 内唯一；如 review / debate-r2）'),
                        title: z.string().min(1).describe('人话：做什么 / 等什么'),
                        type: z.enum(['do', 'wait']).describe('type：do=本地动作/闸门；wait=等回执'),
                        data: Data.optional().describe('type 私有字段（do{verify?,acceptBy?} / wait{to,expect?,retry?}）'),
                        after: z.array(z.string().min(1)).optional().describe('前置 step id 数组'),
                        dueAt: z.number().int().nullable().optional().describe('截止时刻（毫秒；null = 无期限）'),
                    },
                    output: Any,
                }),
                update: diy.unary({
                    input: {
                        workId: Id.describe('Work id'),
                        id: z.string().min(1).describe('step id'),
                        title: z.string().min(1).optional(),
                        data: Data.optional(),
                        after: z.array(z.string().min(1)).optional(),
                        dueAt: z.number().int().nullable().optional(),
                    },
                    output: Any,
                }),
                notify: diy.unary({
                    input: {
                        workId: Id.describe('Work id'),
                        id: z.string().min(1).describe('step id'),
                        reason: z.enum(['sent', 'nudge', 'escalate']),
                        nextAt: z.number().int().nullable().optional(),
                        note: z.string().optional(),
                    },
                    output: Any,
                }),
                receipt: diy.unary({
                    input: {
                        workId: Id.describe('Work id'),
                        id: z.string().min(1).describe('step id'),
                        requestId: z
                            .string()
                            .min(1)
                            .optional()
                            .describe('回执带的 request_id（缺省 = 当前 `<workId>:<id>@r<rev>`）'),
                        replyTo: z.string().min(1).optional(),
                        artifactVersion: z.number().int().optional(),
                        note: z.string().optional(),
                    },
                    output: Any,
                }),
                complete: diy.unary({
                    input: {
                        workId: Id.describe('Work id'),
                        id: z.string().min(1).describe('step id'),
                        evidence: z.string().optional(),
                    },
                    output: Any,
                }),
                cancel: diy.unary({
                    input: {
                        workId: Id.describe('Work id'),
                        id: z.string().min(1).describe('step id'),
                        reason: z.string().optional(),
                    },
                    output: Any,
                }),
            },
        }),
        /**
         * 某个 Work 的全部事件（worker 节点 / 评审回执 / 工作流阶段；按 seq 正序）。
         * ⚠ 每条 `seq` 是 work_events 整表自增的**全局 #seq**（不是本 Work 的条数/序号）。
         */
        events: diy.unary({
            input: { id: Id.describe('Work id') },
            output: Any,
        }),
        /** worker 回报（review-request 请审 / blocked 阻塞 / merged 合入回执；幂等 eventId） */
        report: diy.unary({
            input: {
                workId: Id.describe('Work id'),
                kind: z.enum(['review-request', 'blocked', 'merged']).describe('回执种类：请审 / 阻塞 / 合入回执'),
                replyTo: z.string().min(1).optional().describe('回复指的是哪条事件'),
                artifactVersion: z
                    .number()
                    .int()
                    .min(1)
                    .optional()
                    .describe('实际复核的产物版本（merged 必带，或由 replyTo 指向授权指令继承）'),
                eventId: z.string().min(1).optional().describe('幂等键；缺省按 (Work, 种类, attempt, replyTo, 版本) 派生'),
                data: z.record(z.string(), z.unknown()).optional().describe('结构化附加信息（原因 / 证据等）'),
            },
            output: Any,
        }),
        /** 父复核通过（review_state → approved；不自动合入、不改 WorkItem 状态、不替人验收） */
        reviewApprove: diy.unary({
            input: {
                workId: Id.describe('Work id'),
                artifactVersion: z.number().int().min(1).optional().describe('复核的产物版本（缺省取最新请审版本）'),
                replyTo: z.string().min(1).optional().describe('回复的请审事件 id'),
                eventId: z.string().min(1).optional().describe('幂等键'),
                note: z.string().optional().describe('复核备注'),
            },
            output: Any,
        }),
        /** 父打回（reason 必填）→ review_state → rejected + 给 worker 房投唤醒消息 */
        reviewReject: diy.unary({
            input: {
                workId: Id.describe('Work id'),
                reason: z.string().min(1).describe('打回原因（必填）'),
                artifactVersion: z.number().int().min(1).optional().describe('打回的产物版本（缺省取最新请审版本）'),
                replyTo: z.string().min(1).optional().describe('回复的请审事件 id'),
                eventId: z.string().min(1).optional().describe('幂等键'),
            },
            output: Any,
        }),
        /** 父授权合入（同 attempt + 版本只允许一次；重复调用幂等）+ 通知 worker */
        reviewAuthorizeMerge: diy.unary({
            input: {
                workId: Id.describe('Work id'),
                artifactVersion: z.number().int().min(1).optional().describe('授权合入的产物版本（缺省取最新请审版本）'),
                replyTo: z.string().min(1).optional().describe('回复的请审事件 id'),
                eventId: z.string().min(1).optional().describe('幂等键'),
                note: z.string().optional().describe('授权备注'),
            },
            output: Any,
        }),
        /** 父回收（需已有 worker 侧回执；幂等）+ 留痕（quiet 不唤醒）；review_state 无结论 → abandoned */
        reviewReclaim: diy.unary({
            input: {
                workId: Id.describe('Work id'),
                artifactVersion: z.number().int().min(1).optional().describe('回收对应的产物版本（缺省取最新）'),
                replyTo: z.string().min(1).optional().describe('回收对应的回执事件 id'),
                eventId: z.string().min(1).optional().describe('幂等键'),
                note: z.string().optional().describe('回收备注'),
            },
            output: Any,
        }),
        /** 父的评审 inbox（worker 回执 + 父指令；按 seq 正序；sinceSeq 增量；seq 是全局 #seq） */
        reviewInbox: diy.unary({
            input: {
                workId: Id.describe('Work id'),
                sinceSeq: z
                    .number()
                    .int()
                    .min(0)
                    .optional()
                    .describe('只取 seq 大于它的回执（seq = work_events 整表自增的全局 #seq，不是本 Work 条数）'),
                limit: z.number().int().min(1).max(200).optional(),
            },
            output: Any,
        }),
        /** 等新回执（长轮询；不占模型轮次） */
        reviewWait: diy.unary({
            input: {
                workId: Id.describe('Work id'),
                sinceSeq: z.number().int().min(0).optional().describe('从哪条之后开始等'),
                timeoutMs: z.number().int().min(0).max(600_000).optional().describe('最多等多久（缺省 30s）'),
            },
            output: Any,
        }),
        /** 父的待办评审视图：Work 的评审态 + 最新回执 + nextActions + 一句话下一步 */
        reviewPending: diy.unary({
            input: { workId: Id.describe('Work id') },
            output: Any,
        }),
    },
});

/** 项目（2026-12-11，u248）：同上，域自己的增删改 */
export const projectsApi = diy.group({
    children: {
        create: diy.unary({
            input: {
                name: z.string().min(1).describe('项目名'),
                modelKey: z.string().min(1).optional().describe('这个项目用的模型（缺省继承）'),
                dir: z.string().min(1).describe('项目目录（必填：project bot 必须绑定目录）'),
                workSpecId: z.string().optional().describe('工作规范 id（批 24 v3；缺省 = 系统默认演示规范）'),
            },
            output: Any,
        }),
        update: diy.unary({
            input: {
                id: Id.describe('项目 id'),
                name: z.string().optional().describe('新项目名'),
                modelKey: z.string().min(1).optional().describe('换模型'),
                workSpecId: z
                    .string()
                    .optional()
                    .describe('换工作规范（批 24 v3；其下任务里有 flow 不属于新规范 → 拒绝并列出受影响任务）'),
                approvalMode: z
                    .enum(['auto', 'human'])
                    .nullable()
                    .optional()
                    .describe(
                        'project bot 审批挡（2026-12-30）：auto 自动挡（bot 可调 works.accept 验收/结案，不用等人）| human 人接管 | null = 跟随全局默认',
                    ),
                data: Data.optional().describe('其余要写的键（与现有合并）'),
            },
            output: Any,
        }),
        /** 返回 { id, deleted: string[] }（**连带子任务**） */
        remove: diy.unary({ input: { id: Id.describe('项目 id') }, output: Any }),
        /**
         * 弹系统目录选择器（2026-12-28 u70：新增 dir bot 改为选目录直接建）：
         * 由宿主进程（Electron/server / diy web / lab 同一个进程）弹原生对话框，返回 { dir: string | null, reason? }。
         */
        pickDirectory: diy.unary({
            input: { prompt: z.string().optional().describe('对话框提示语（可省）') },
            output: Any,
        }),
    },
});

/**
 * 项目文档挂载（2026-12-22 批 10）：把目录挂成上下文的文档树（`vars.docs`）。
 *
 * 真源 = `<项目目录>/.diy/mounts.yaml`（`mounts: [path...]`）；默认只挂项目 `docs`（不写进配置）。
 */
export const docsApi = diy.group({
    children: {
        list: diy.unary({
            input: { projectId: Id.describe('项目 id') },
            output: Any,
        }),
        add: diy.unary({
            input: {
                projectId: Id.describe('项目 id'),
                path: z.string().min(1).describe('要挂的目录（相对项目目录 / 绝对路径 / ~ 开头）'),
            },
            output: Any,
        }),
        remove: diy.unary({
            input: {
                projectId: Id.describe('项目 id'),
                path: z.string().min(1).describe('要移除的挂载目录（配置里写的原样；默认 docs 删不掉）'),
            },
            output: Any,
        }),
    },
});

/**
 * 角色（原 bots）：**全局表**，每行 = 某个工作对象类型上的固定席位。
 *
 * 改一个角色 ⇒ 该类型的所有房间同时变（成员是派生的，没有「加入/退出房间」这回事）。
 * `modelKey` / `reasoningEffort` 传 null 表示「清空 → 继续继承」。
 */
/**
 * 房间里的 bot（2026-12-09）。
 *
 * 名字从 `botProfiles` 改过来：`bot_profiles`（出生模板）已删，这里只剩「bot 在房间里的
 * 状态」——名字跟着概念一起换，免得后来人以为还有模板表。
 *
 * 原来的 `list` / `create` / `update` / `remove` / `config` 随模板一起消失：
 * 一个任务 / 项目 / 阶段**自动**有它自己的 bot（`ensureBot`），不需要人建。
 */
export const chatApi = diy.group({
    children: {
        /** 列表 + 侧栏投影（hasDraft / pendingAsks / lastActivityAt / unread / broken / failed） */
        list: diy.unary({ input: {}, output: Any }),
        /**
         * 单取一个房间的一行（与 `list` 同形状）。
         * 列表里没有的可路由会话也能取：worker Session（`/chat/<sessionId>` 直达）由租约投影；找不到 = null。
         */
        get: diy.unary({
            input: { id: Id.describe('房间 id（含 worker sessionId）') },
            output: Any,
        }),
        /*
         * `create` / `update` / `remove` **已移到 `works.*` / `projects.*`**（2026-12-11，u248）：
         * 它们做的是域写入（建任务 / 建项目 / 改名 / 删容器连带子任务），不是「房间」的动作。
         * 留在这里只会让「房」看起来有生命周期。
         */
        // 「把已有 bot 拉进房间」没了：成员 = 类型角色表（2026-11-24 裁）。
        // 要往某类房间里加人 ⇒ 去角色页给那个类型建一个角色，该类所有房间同时生效。
        /**
         * 上报「这个房间我看到 seq 了」（未读水位，2026-11-26）。
         *
         * 客户端在**房间打开且页面可见**时上报（`seq` 不传 = 推到这个房间当前最后一条）；
         * 服务端只前进不后退（迟到的旧上报不能把水位拉回去，否则那个房间永远有未读）。
         *
         * `seq` 留成可选是故意的：UI 表达的是“我在看这个房间”，它没有理由知道全局 seq。
         */
        markRead: diy.unary({
            input: {
                id: Id.describe('房间 id'),
                seq: z
                    .number()
                    .int()
                    .nonnegative()
                    .optional()
                    .describe('看到第几条 seq（缺省 = 这个房间当前最后一条）'),
            },
            output: Any,
        }),
        /**
         * 这一摊停没停（2026-12-10，u239 / u57）。
         *
         * 状态落在 **bot 行**上（`bots.state`）：领域就是 bot，房间状态与 bot 状态是同一个人。
         * `paused` / `stopped` 的含义是「重启也别自动续跑」—— 判据在 `BotRuntime.recover()`。
         */
        /*
         * `status` / `setStatus` 已删（2026-12-11，u248）：全仓零调用。
         * 「这一摊停没停」现在由域自己回答（工作流房从 `flow_runs` 派生，见 `chatStatusOf`）。
         */
        /**
         * 打开房间要的三份：items / deliveries / asks（answered 一起回）。
         *
         * `limit`：只要最近多少条（缺省由服务端定，见 `HISTORY_LIMIT`）；`0` / 负数 = 全量 ——
         * 老客户端不传就是服务端缺省，所以这是**向后兼容**的加法（2026-11-26）。
         */
        history: diy.unary({
            input: {
                id: Id.describe('房间 id'),
                limit: z.number().int().optional().describe('只要最近多少条（缺省 = 服务端常量；0 / 负数 = 全量）'),
            },
            output: Any,
        }),
        /**
         * 等房间出现新条目（长轮询）。
         *
         * 给 agent 自己的循环用：全是 unary 的 RPC 面下，`run_code` 想「盯」一件事
         * 只能 `sleep` 轮询 —— 短了浪费轮次、长了错过时机。这条把「等」变成一次调用。
         * 有新条目立即返回；等到 `timeoutMs` 没动静就 `timedOut: true`（**不算错误**）。
         */
        wait: diy.unary({
            input: {
                id: Id.describe('房间 id'),
                /** 只要 seq 大于它的条目；缺省 0 = 从第一条起（调用方通常传上一轮的 `seq`） */
                sinceSeq: z.number().int().min(0).optional().describe('只要 seq 大于它的条目（缺省 0 = 从第一条起）'),
                /**
                 * 最多等多久（毫秒）；缺省 10s，封顶 120s（再长就该转后台作业）。
                 *
                 * 缺省值要**明显小于** `run_code` 的 30s 预算：两者叠着用时（代码里 `await` 它），
                 * 等得比外层预算长就变成「一用就撞超时」—— 而且 `vm` 杀不掉 await 之后的等待。
                 */
                timeoutMs: z
                    .number()
                    .int()
                    .min(0)
                    .max(120_000)
                    .optional()
                    .describe('最多等多久（毫秒，缺省 10s，封顶 120s；等到没动静返回 timedOut 但不算错）'),
            },
            output: Any,
        }),
        /**
         * 发一条消息到 `chatId` 房间（受理即返；事件从 /rpc 的 chat 流进来）。
         *
         * **来源由 RPC 上下文派生**（2027-01-01，Wire #336 u1）：`ctx.actor` = human / bot，`ctx.via` = ui / api / cli。
         * 没身份（client）/ system 一律拒掉，绝不悄悄变成「人说的」。
         * · human → 走人类命令解析（`/skill:` / 附件）；
         * · bot   → 以来源 bot 身份投递（`kind:'bot'` 不 steer + `origin` 记来源房间），不解析命令、不收附件。
         *   bot 的 `api` 环境由运行时把 actor 预装进 RPC 上下文（模型看不到也改不了）。
         *
         * `text` 允许为空**仅当带了附件**（只贴一张图、一个字不打是最常见的用法）——
         * 这条判据在服务端（handler）和后端 chat.say 两处都验：zod 只能看到「空串」，
         * 看不出「有没有附件能顶上」。
         */
        send: diy.unary({
            input: {
                chatId: Id.describe('目标房间 id'),
                text: z.string().describe('消息正文（可空，仅当带附件）'),
                attachments: Attachments.describe(
                    '附件引用数组（图片 / 文件 / 目录；最多 8 个，先用 attachment.put 拿到 ref）；只有 human 发可带',
                ),
            },
            output: Any,
        }),
        cancel: diy.unary({
            input: {
                id: Id.describe('房间 id'),
                botId: z.string().optional().describe('中止哪个 bot 的轮次（缺省 = 这个房间的主应答席）'),
            },
            output: Any,
        }),
        sessions: diy.unary({ input: { id: Id.describe('房间 id') }, output: Any }),
        /**
         * 找回被压缩掉的旧对话：按关键词 / 轮号 / seq 检索这个 bot 的会话消息（**含已折叠的退休行**）。
         *
         * 压缩只是把旧条目打上 `retired_at`（不删行，原文一直在 `agent_session_messages`）——
         * 以前没有任何入口能读它们，压缩后只能翻 git / journal 猜状态。回片段（snippet），
         * 按 seq 升序；缺省最近 20 条，最多 100。
         */
        sessionHistory: diy.unary({
            input: {
                id: Id.describe('房间 id'),
                botId: z.string().optional().describe('查哪个 bot 的会话（缺省 = 这个房间的 bot）'),
                q: z.string().optional().describe('关键词（对 message 做 LIKE，大小写不敏感）'),
                turnFrom: z.number().int().optional().describe('轮号下限（含）'),
                turnTo: z.number().int().optional().describe('轮号上限（含）'),
                seqFrom: z.number().int().optional().describe('会话行 seq 下限（含）'),
                seqTo: z.number().int().optional().describe('会话行 seq 上限（含）'),
                limit: z.number().int().min(1).max(100).optional().describe('最多几条（缺省 20，封顶 100）'),
                includeRetired: z
                    .boolean()
                    .optional()
                    .describe('含已折叠的退休行（缺省 true；false = 只看当前上下文）'),
            },
            output: Any,
        }),
        /**
         * 会话消息原文（2026-12-20 u37）：直读 `agent_session_messages` 的原始 message ——
         * 模型真正读到的那一条条消息（含 vars 增量 / notify / chat / 工具 / reasoning）。
         * 与 `sessionHistory`（关键词搜片段）分工：这个是「按轮看全量原文」，给「原始消息」页签。
         */
        sessionMessages: diy.unary({
            input: {
                id: Id.describe('房间 id'),
                botId: z.string().optional().describe('哪个 bot 的会话（缺省 = 这个房间的 bot）'),
                turns: z.number().int().min(1).max(20).optional().describe('最近几轮（缺省 3，封顶 20）'),
                turnFrom: z.number().int().optional().describe('起始轮号（含）'),
                turnTo: z.number().int().optional().describe('结束轮号（含）'),
                includeRetired: z.boolean().optional().describe('含已折叠（retired）的旧行（缺省 false）'),
            },
            output: Any,
        }),
        /**
         * 预估「下一次请求」：当前状态下的 system / tools / messages + 下一步变量增量，
         * 以及相对上一次实际请求的 diff（只读、无副作用、不发送）。预览 tab 与 bot 校验共用。
         */
        nextRequest: diy.unary({
            input: {
                id: Id.describe('房间 id'),
                draft: z.string().optional().describe('输入框里尚未发送的草稿文本（拼进下一次请求预估）'),
            },
            output: Any,
        }),
        /**
         * 发起一次压缩（Work #348 口径对齐）：**点下就压**，两种策略同一套 compactor——
         *
         * 三种方式（Work #350：`strategy`）：
         * · recall（找回记忆，缺省）：纯折叠（不调 LLM）→ 落结论卡 + 自查指令 → 叫醒 bot；
         * · summary（摘要）：一次 LLM 摘要 → 落结论卡，不注入自查；
         * · reset（清零）：彻底截断上下文（不摘要、不发自查指令、不叫醒 bot）。
         * `keepTurns` = 面板上的「保留最近几轮」。
         */
        compact: diy.unary({
            input: {
                id: Id.describe('房间 id'),
                botId: Id.describe('压哪个 bot 的会话'),
                keepTurns: z
                    .number()
                    .int()
                    .min(0)
                    .optional()
                    .describe('保留最近几轮（缺省 = 配置的 keepTurns）'),
                strategy: z
                    .enum(['recall', 'summary', 'reset'])
                    .optional()
                    .describe('压缩方式：recall（找回记忆，缺省）/ summary（摘要）/ reset（清零，忽略 keepTurns）'),
            },
            output: Any,
        }),
        /**
         * 压缩成本预估（只读，不产生任何副作用）：面板在点压缩前显示「这次大概花多少」。
         *
         * 返回 `CompactEstimate`：两个场景的对比预测（`noCompress` 不压缩下一请求 / `compress`
         * 当前压缩选项整体），各带 tokens 与缓存全命中 ~ 缓存全过期两档（含峰谷倍率）。
         * 口径与真压缩同源。
         */
        compactEstimate: diy.unary({
            input: {
                id: Id.describe('房间 id'),
                botId: Id.describe('压哪个 bot 的会话'),
                keepTurns: z
                    .number()
                    .int()
                    .min(0)
                    .optional()
                    .describe('保留最近几轮（缺省 = 配置的 keepTurns）'),
                strategy: z
                    .enum(['recall', 'summary'])
                    .optional()
                    .describe('当前选项的压缩方式：recall（找回记忆：折叠 + 自查多步）/ summary（摘要：一次摘要调用）'),
            },
            output: Any,
        }),
        /**
         * 每个席位一行状态（`BotRow`）：在跑 / 等你回答 / 上一轮出错 / 空闲。
         *
         * 一行 = **房间 × bot**（一个房间一个 bot）。二级浮层与三级全量表读同一份 ——
         * 不在前端各算一遍，否则「弹层说有 3 个、表格说有 4 个」必然出现。
         */
        botRows: diy.unary({ input: {}, output: Any }),
        /**
         * 全部 bot 的**身份**（id / 名字 / 颜色 / 人格 / 模型）。
         *
         * 2026-12-09：以前这些字段从「角色表 + 出生模板」派生，模板删掉后后端现算
         * （`bot-identities.ts`，名字从依附对象来），所以必须由服务端给 —— 前端算不出来。
         */
        bots: diy.unary({ input: {}, output: Any }),
        /** 给某个 bot 设模型（这一行就是它的全部配置，没有模板可继承） */
        setModel: diy.unary({
            input: {
                botId: Id,
                /** 不传 = 不动（只改 effort 时用）；null / 空串 = 清掉；字符串 = 设为该模型 */
                modelKey: z.string().nullable().optional(),
                /** 推理强度；不传 = 不动（界面上的两枚 chip 会分别只改自己那一个） */
                reasoningEffort: z.string().nullable().optional(),
            },
            output: Any,
        }),
        /**
         * 批量重试：给选中的 (房间, bot) 各发一条「继续」（已在跑的跳过）。
         *
         * 这是**派活**不是重启进程 —— bot 没有 start/stop 状态机，它只是房间成员。
         */
        retry: diy.unary({
            input: {
                targets: z
                    .array(z.object({ botId: Id }))
                    .min(1)
                    .describe('要「继续」的 bot 列表；已在跑的跳过'),
            },
            output: Any,
        }),
        /**
         * 发一张「已合入待重启」的 ask 卡（Work #331 u2 / D1+D3 统一）。
         *
         * 合入新代码后，跑着的进程还是旧代码；它走普通的 pending ask（同一张卡、
         * 同一套超时升级扫描）—— 答不上来就按 5 分钟 / 15 分钟 / 之后每 30 分钟提醒。
         */
        pendingRestart: diy.unary({
            input: {
                id: Id.describe('房间 id（ask 卡落在哪个房间）'),
                commit: z.string().optional().describe('合入的 commit / 版本（写进题干供核对）'),
                note: z.string().optional().describe('补充说明（PR 链接 / Work 号等）'),
                owner: Id.optional().describe('提问归属的成员 bot id（缺省 = 房间的 bot）'),
            },
            output: Any,
        }),
    },
});

export const asksApi = diy.group({
    children: {
        list: diy.unary({ input: { id: Id.describe('房间 id') }, output: Any }),
        answer: diy.unary({
            input: {
                id: Id.describe('房间 id'),
                askId: Id.describe('提问 id（asks.list 里拿）'),
                answer: Any.describe('答案（选项值 / 表单字段值）'),
            },
            output: Any,
        }),
        cancel: diy.unary({
            input: { id: Id.describe('房间 id'), askId: Id.describe('要撤的提问 id') },
            output: Any,
        }),
    },
});

export const draftsApi = diy.group({
    children: {
        list: diy.unary({ input: { owner: Id.describe('草稿归属（通常是房间 id）') }, output: Any }),
        put: diy.unary({
            input: {
                owner: Id.describe('草稿归属（通常是房间 id）'),
                field: Id.describe('哪个输入框（如 chat）'),
                value: Any.describe('输入框内容'),
            },
            output: Any,
        }),
        remove: diy.unary({
            input: { owner: Id.describe('草稿归属'), field: Id.describe('哪个输入框') },
            output: Any,
        }),
    },
});

export const journalApi = diy.group({
    children: {
        list: diy.unary({
            input: {
                id: Id.describe('房间 id'),
                limit: z.number().int().positive().optional().describe('只取最近多少条'),
            },
            output: Any,
        }),
    },
});

/**
 * 任务的WorkItem账本树（要做成哪些东西）。**只读**：writer 只有 agent 的 `workitem_*` 工具，
 * 界面是旁观窗口。
 */
export const workItemsApi = diy.group({
    children: {
        list: diy.unary({ input: { id: Id.describe('任务房间 id') }, output: Any }),
        /**
         * 一次取多个 Work 的账本（批量版 `list`）：项目页左栏要一次列全项目的 Work，
         * 逐 Work 各发一条 RPC 在 135 个 Work 的项目上就是 135 条（#263）。
         */
        boards: diy.unary({
            input: {
                ids: z.array(Id).min(1).max(500).describe('多个任务房间 id'),
            },
            output: Any,
        }),
        /**
         * 一条WorkItem的全貌：WorkItem本身 + 它的步骤 + 挂在它上面的决策与其它日志。
         *
         * 为什么单开一个方法而不是 list 一次给全：步骤与决策只在**点开某条WorkItem**时要，
         * 「目标」页首屏只需要WorkItem层（12 个任务 125 条，一次全给等于每 5 秒轮询几百条详情）。
         */
        get: diy.unary({
            input: { id: Id.describe('任务房间 id'), workItemId: Id.describe('WorkItem id') },
            output: Any,
        }),
        /**
         * 模型实际读到的这个 Work 在 `vars.works` 里的条目（YAML）。
         *
         * 为什么要开这个口子：界面能画树、能画图，但「模型到底读到了什么」此前只能靠 demo 推断。
         * 文本由 `worksContextText()` 生成、`toYaml()` 落字 —— 与上下文注入同一份代码，
         * 所以这里显示的不是「另一种表达」，就是原文。
         */
        text: diy.unary({ input: { id: Id.describe('任务房间 id') }, output: Any }),
        /**
         * 库里那几行**原样**：`work_items` + 任务行（`work_works` 一行）
         * + 任务行（`work_works` 一行；界面「任务」tab 显示的就是它）。
         *
         * 与 `text` 分开：`text` 是装配产物（模型读的 YAML），这个是存储本身 ——
         * 人要看「到底存了什么」时不该只能看到为界面 / 模型拼出来的那份。
         */
        storage: diy.unary({ input: { id: Id.describe('任务房间 id') }, output: Any }),
        /**
         * 产物清单（2026-11-28）：lab 地址 / 阶段文档 / PR / 截图。
         *
         * 为什么挂在账本下面而不是「消息里翻」：产物要能按名字找、要知道它还活着没 ——
         * 实测人反复问「链接呢」就是因为它们只活在聊天流水里。`workitem` 给了就只要挂在它名下的
         * 加房间级的（整个任务共用的那些）。
         */
        artifacts: diy.unary({
            input: {
                id: Id.describe('任务房间 id'),
                workItemId: z.string().optional().describe('只看挂在某条WorkItem下的（不给 = 全房间的）'),
            },
            output: Any,
        }),
        /**
         * 人写一条修改要求（「不满意，哪里不行」）—— 条目回 `open`，修改要求挂在上面等人复查。
         *
         * 与 `todos` 分开：todo 只有 bot 写，修改要求只有人写；bot 只能盖「我改完了」，收必须是人。
         */
        /**
         * 人改WorkItem正文（2026-12-10 用户裁：「WorkItem变为可以人工修改」）。
         *
         * 只动 `workitem` 一格：todo 勾 / 状态 / 计划一概不碰 —— 人改口径不该顺手把进度也改了。
         */
        setWorkItem: diy.unary({
            input: {
                id: Id.describe('任务房间 id'),
                workItemId: Id.describe('WorkItem id'),
                workitem: z.string().describe('新的WorkItem正文（多行原样存；空串会被拒）'),
            },
            output: Any,
        }),
        /**
         * 人设 / 清一条WorkItem的优先级（2026-12-30 Work #278；2026-12-31 Work #311：新入库需求必带优先级，
         * bot 自判、人可随时改）。
         *
         * 只动 `priority` 一格：枚举 P0（最高）/ P1 / P2 / P3；`null` = 清成未设。
         * Work 级优先级 = 它的 WorkItems 的最大优先级投影（不落列，实时算）。
         */
        setPriority: diy.unary({
            input: {
                id: Id.describe('任务房间 id'),
                workItemId: Id.describe('WorkItem id'),
                priority: z
                    .enum(WORKITEM_PRIORITIES)
                    .nullable()
                    .describe('优先级（P0 最高 → P3）；null = 清除（未设）'),
                silent: z
                    .boolean()
                    .optional()
                    .describe('true = 不向房间发公告（批量补级 / 脚本用）'),
            },
            output: Any,
        }),
        /**
         * 同项目内跨 Work 移动一条 WorkItem（2026-12-31 Work #311）：把零碎需求归并到合适的 Work 单元。
         * 目标 Work 重新分配 id / 号 / seq；正文 / 状态 / 优先级 / 交付 / 回执与挂在它名下的产物一起带走；
         * 目标已归档 / 跨项目 / 来源或目标不存在 → 拒。两边各记 journal。
         */
        move: diy.unary({
            input: {
                id: Id.describe('来源 Work（任务）id'),
                workItemId: Id.describe('要移动的 WorkItem id'),
                toWorkId: Id.describe('目标 Work（任务）id（同项目下的另一个 Work；目标已归档拒绝）'),
            },
            output: Any,
        }),
        /**
         * 人自己关闭 / 重开一条（2026-12-09 用户裁：「关闭权在人」）。
         *
         * 为什么人这一侧不走 `workitem_upsert` 的那道查验收的闸：验收没通过而人还是要关，
         * 语义就是**取消**（用户原话：「关闭没有完成的任务本质应该就是取消了」）——
         * 所以不另设 cancelled 状态，人点关闭即收口，留 `workitem.closed` 事件可查是谁关的。
         */
        close: diy.unary({
            input: {
                id: Id.describe('任务房间 id'),
                workItemId: Id.describe('WorkItem id'),
                closed: z.boolean().default(true).describe('true = 关闭；false = 重开'),
            },
            output: Any,
        }),
        /**
         * 人删掉一条WorkItem（2026-12-23 用户：WorkItem板加删除按钮）。
         *
         * 真删（从所在批移走 + 删行）；与 `close` 只打 closed 标记留底不同 ——
         * 用来删误记 / 不做 / 重复的条目。
         */
        remove: diy.unary({
            input: { id: Id.describe('任务房间 id'), workItemId: Id.describe('WorkItem id') },
            output: Any,
        }),
    },
});

/**
 * **worker 租约 API**（批 11 / u42；设计 docs/plans/2026-12-27-worker-lease.md）：
 * 把「谁在替谁做哪条 WorkItem」做成显式租约（worker bot + fencing token）。
 * 写 deliverable / receipt 走 `write`（带 fencing token：旧 worker 被回收 / 重派后写不进去）。
 */
/**
 * 启动恢复：**上次进程退出时还有活在跑的东西**，让人决定要不要接着推。
 *
 * 为什么要有这一组（2026-12-08，用户原话：「更好的方案是显示一个清单，让用户判断
 * 是否恢复启动前的运行中的对话」）：
 *
 * 启动自动续跑的风险不在技术上，在**判断上** —— 那个房间的工作目录可能已经不在了、
 * 那次 run 的前提可能已经变了，而 `recover()` / `recoverActive()` 一进就真发指令
 * （会动分支、会花配额）。所以「谁该恢复」这件事该由人看一眼再点，而不是默认全推。
 *
 * 与自动续跑的关系：`--resume auto`（真生产缺省）仍然是自动的 —— 这一组是**另一条路**，
 * 由 `--resume off` + 界面上勾选来替代它。两条路都用 `BotRuntime.recover()` 与
 * `FlowHost.recoverActive()`，不存在第二份实现。
 */
/**
 * 压缩的运行配置（系统设置 → 压缩 页；Work #350 / #357）：7 字段 —— `strategy` / `keepTurns` / `ceilingRatio` /
 * `cacheTtlFallbackMs` / `outputReserveTokens` / `headroomTokens` / `cacheHitDropAuto`。
 * 字段与缺省见 `@diy-agent/compaction` 的 `CompactSettings` / `DEFAULT_COMPACT_SETTINGS`；
 * 单项 `null` = 该项复位缺省，不传 = 不改。
 */
export const compactApi = diy.group({
    children: {
        get: diy.unary({ input: {}, output: Any }),
        save: diy.unary({
            input: {
                strategy: z
                    .enum(['recall', 'summary'])
                    .nullable()
                    .optional()
                    .describe('自动压缩方式：recall（找回记忆，缺省）/ summary（摘要）；null = 恢复缺省'),
                keepTurns: z
                    .number()
                    .int()
                    .min(0)
                    .nullable()
                    .optional()
                    .describe('压缩后保留的最近轮数（0 = 压到头）；null = 恢复缺省 0；不传 = 不改'),
                ceilingRatio: z
                    .number()
                    .positive()
                    .max(1)
                    .nullable()
                    .optional()
                    .describe(
                        '水位触发比例：线 = min(W×它, W−输出预留−余量)，used ≥ 线 才压（缺省 0.90）；null = 恢复缺省；不传 = 不改',
                    ),
                cacheTtlFallbackMs: z
                    .number()
                    .nullable()
                    .optional()
                    .describe('缓存 TTL 兜底（ms，缺省 24h；1 分钟 ~ 7 天）；null = 恢复缺省'),
                outputReserveTokens: z
                    .number()
                    .int()
                    .min(0)
                    .nullable()
                    .optional()
                    .describe('水位线的输出预留（token，缺省 64000：给这一次请求的输出留的额度）；null = 恢复缺省'),
                headroomTokens: z
                    .number()
                    .int()
                    .min(0)
                    .nullable()
                    .optional()
                    .describe('水位线的估算余量（token，缺省 16000）；null = 恢复缺省'),
                cacheHitDropAuto: z
                    .boolean()
                    .nullable()
                    .optional()
                    .describe(
                        '命中率降幅是否自动触发压缩（缺省 false = 只提示不自动压）；null = 恢复缺省；不传 = 不改',
                    ),
            },
            output: Any,
        }),
    },
});
/**
 * 定时唤醒（timer）：默认走「规则探针」——到点先查 DB 算房间指纹，无变化不唤醒（0 LLM 成本）；
 * 有变化才往房间投一条系统消息叫醒 bot。TTL 心跳（缓存保活）先不做（只留开关位）。
 */
export const timersApi = diy.group({
    desc: '定时唤醒：默认规则探针（查 DB，无变化不唤醒）+ TTL 心跳开关位（不做）',
    children: {
        set: diy.unary({
            input: {
                chatId: Id.describe('要定时唤醒的房间 id'),
                delayMs: z.number().int().positive().describe('距第一次到点的毫秒（必填；正数）'),
                everyMs: z
                    .number()
                    .int()
                    .positive()
                    .optional()
                    .describe('重复周期（毫秒）；不传 = 一次性（到点探一次就结束）'),
                label: z.string().optional().describe('短标签（唤醒文案里显示，可选）'),
                probe: z
                    .enum(['room-changes', 'none'])
                    .optional()
                    .describe('缺省 room-changes（规则探针：无变化不唤醒）；none = 每次到点都唤醒'),
            },
            output: Any,
        }),
        list: diy.unary({
            input: { chatId: Id.optional().describe('只看这个房间的定时器（不传 = 全部）') },
            output: Any,
        }),
        cancel: diy.unary({
            input: { id: Id.describe('要取消的定时器 id') },
            output: Any,
        }),
    },
});

/**
 * flow 模板 / 批次类型（全局配置 `<home>/flow/`）。
 * 每个写方法都回整张配置（界面一次刷新到位）。
 */
export const flowsApi = diy.group({
    desc: '工作流 + 工作规范（全局配置 <home>/flow/）：列 / 存删规范 / 存 flow / 归档 / 恢复默认 / 源码 / 审批挡设置',
    children: {
        list: diy.unary({ input: {}, output: Any }),
        saveSpec: diy.unary({
            input: {
                id: z.string().optional().describe('已有工作规范 id（不传 = 新建）'),
                name: z.string().min(1).describe('规范名称（如 默认规范 / 金融）'),
                flows: z.array(z.string().min(1)).min(1).describe('规范包含的工作流 id（有序）'),
                types: z
                    .array(
                        z.object({
                            id: z.string().min(1).describe('type id（小写字母 / 数字 / 连字符）'),
                            name: z.string().min(1).describe('类型显示名'),
                            flowId: z.string().min(1).describe('该类型对应的 flow id（多个 type 可指同一 flow）'),
                        }),
                    )
                    .optional()
                    .describe('工作类型（不给 = 沿用已有；空数组 = 清掉）'),
            },
            output: Any,
        }),
        removeSpec: diy.unary({
            input: { id: Id.describe('要删的工作规范 id（内置 / 仍被项目引用 → 拒）') },
            output: Any,
        }),
        resetSpec: diy.unary({ input: { id: Id.describe('要恢复默认的内置规范 id') }, output: Any }),
        saveFlow: diy.unary({
            input: {
                id: z.string().optional().describe('已有 flow id（不传 = 新建；内置示范模板可改）'),
                name: z.string().min(1).describe('模板名称'),
                desc: z
                    .string()
                    .optional()
                    .describe('总要点（可放总 index skill 的引用文本）；不给 = 沿用已有，空串 = 清掉'),
                steps: z.array(
                    z.object({
                        id: z.string().min(1),
                        title: z.string().min(1),
                        hint: z.string().optional(),
                    }),
                ),
            },
            output: Any,
        }),
        archiveFlow: diy.unary({ input: { id: Id.describe('要归档的 flow id') }, output: Any }),
        unarchiveFlow: diy.unary({ input: { id: Id.describe('要取消归档的 flow id') }, output: Any }),
        resetFlow: diy.unary({ input: { id: Id.describe('要恢复默认的内置 flow 模板 id') }, output: Any }),
        source: diy.unary({ input: {}, output: Any }),
        settings: diy.unary({ input: {}, output: Any }),
        saveSettings: diy.unary({
            input: {
                approvalMode: z.enum(['auto', 'human']).describe('全局审批挡默认：auto 自动挡（bot 可调 works.accept 关；不自动关）| human 人参与（只等人）'),
            },
            output: Any,
        }),
        /** 推进当前阶段（Work 级 flow：current → 下一阶段；末阶段 → 走完 null）；记一条执行事件（by 按 actor）；reason 可选写进事件 */
        advance: diy.unary({
            input: {
                id: Id.describe('Work（任务）id'),
                reason: z.string().optional().describe('推进原因（可选，一句话；写进 work_flow_events.reason）'),
            },
            output: Any,
        }),
        /** 跳过当前阶段（这步不做 → 下一阶段；记一条 skip 执行事件）；reason 可选写进事件 */
        skip: diy.unary({
            input: {
                id: Id.describe('Work（任务）id'),
                reason: z.string().optional().describe('跳过原因（可选，一句话；写进 work_flow_events.reason）'),
            },
            output: Any,
        }),
        /** 评估（待评估 → 指定阶段；记一条 assess 执行事件） */
        assess: diy.unary({
            input: {
                id: Id.describe('Work（任务）id'),
                to: Id.describe('选哪个阶段（flow 模板的 step id，如 dev）'),
            },
            output: Any,
        }),
        /** 打回到某个更早的阶段（只能往回；记一条 reject 执行事件，可带原因） */
        reject: diy.unary({
            input: {
                id: Id.describe('Work（任务）id'),
                to: Id.describe('打回到哪个阶段 id（flow 模板的 step id，如 dev）'),
                reason: z.string().optional().describe('为什么打回（可选，一句话）'),
            },
            output: Any,
        }),
        /** 查询执行事件（work_flow_events；只追加历史；按时间正序） */
        events: diy.unary({ input: { id: Id.describe('Work（任务）id') }, output: Any }),
    },
});

/**
 * 压缩结算账（`agent_context_compactions`）：每次压缩 = 关一个上下文段，落一行结算。
 *
 * 只读：面板「压缩记录」与审计用（谁因为什么触发、压掉多少、摘要花了多少）；
 * 写入口在会话日志（`recordCompact`），不在 RPC。
 */
export const compactionsApi = diy.group({
    children: {
        list: diy.unary({
            input: {
                chatId: z.string().optional().describe('只看这个房间'),
                botId: z.string().optional().describe('只看这个 bot'),
                contextId: z.string().optional().describe('只看这个上下文段（context_id）'),
                limit: z
                    .number()
                    .int()
                    .positive()
                    .max(2000)
                    .optional()
                    .describe('最多取最近多少条（缺省 200，上限 2000）'),
            },
            output: Any,
        }),
        /** 压缩后召回指标：压缩后 N 轮内是否调了 history.timeline / history.messages（只读） */
        recall: diy.unary({
            input: {
                chatId: z.string().optional().describe('只看这个房间'),
                botId: z.string().optional().describe('只看这个 bot'),
                limit: z
                    .number()
                    .int()
                    .positive()
                    .max(500)
                    .optional()
                    .describe('最多看最近多少条压缩（缺省 50，上限 500）'),
                withinTurns: z
                    .number()
                    .int()
                    .positive()
                    .max(20)
                    .optional()
                    .describe('压缩后看多少轮（缺省 3，上限 20）'),
            },
            output: Any,
        }),
        /** 只读诊断：origin/reason/source 分布、每 bot 频率、平均 dropped、摘要用量 + 建议（不改配置） */
        diagnose: diy.unary({
            input: {
                chatId: z.string().optional().describe('只看这个房间'),
                botId: z.string().optional().describe('只看这个 bot'),
                limit: z
                    .number()
                    .int()
                    .positive()
                    .max(2000)
                    .optional()
                    .describe('最多取最近多少条来算统计（缺省 500，上限 2000）'),
            },
            output: Any,
        }),
    },
});

export const recoveryApi = diy.group({
    children: {
        /**
         * 可恢复清单：每个「还有活在排队」的房间 + 每条还 `running` 的工作流。
         *
         * 只读（不构造 actor、不发指令）—— 判据全在库里，所以拿生产库副本起来也安全。
         */
        list: diy.unary({ input: {}, output: Any }),
        /**
         * 恢复选中的那几条。
         *
         * `chats` / `runs` 分开传：房间里恢复的是「未投递消息」，工作流里恢复的是
         * 「把 run 接着推下去」—— 两件事的后果不同（后者会真发指令让 bot 干活），
         * 合成一个 id 列表就没法只挑其中一类。
         */
        run: diy.unary({
            input: {
                chats: z.array(Id).optional().describe('要续跑未投递消息的房间 id'),
            },
            output: Any,
        }),
    },
});

/**
 * 模型目录：真源是 `<数据根>/model/`（`config.yaml` + `sources/*.json` → `@diy-agent/model-catalog`）。
 *
 * 为什么由服务端答、而不是界面自带一张表：界面那份 `PROVIDERS`（端点 / 价目 / 上下文窗口）
 * 会与真配置各自演进，「界面上能选、服务端发不出去」就是这么来的。key 值永不出服务端 ——
 * 账号只有名字与「填没填」。
 */
/** 一个模型的覆盖字段（`model.yaml` 的 `<group>.<provider>.models.<id>`） */
const ModelPatchInput = z.object({
    name: z.string().optional(),
    contextWindow: z.number().optional(),
    cost: z
        .object({
            input: z.number(),
            output: z.number(),
            cacheRead: z.number().optional(),
            cacheWrite: z.number().optional(),
        })
        .optional(),
});

/** opencode-go 套餐限额的一个窗口（rolling = 5 小时 / weekly / monthly） */
const GoLimitMeterSchema = z.object({
    status: z.enum(['ok', 'rate-limited']),
    percent: z.number().min(0).max(100).describe('已用百分比'),
    resetsAt: z.string().describe('重置时刻（ISO 8601）'),
});

/**
 * 用量花费（看板与 `diy usage` 命令共用同一份数）。
 *
 * 只读 `turn_settlements.cost`（金额在写库时按当时价算好了），**不重新计价** ——
 * 否则看板与结算行会变成两份口径。`groupBy` 的四维：天（本地时区）/ 模型 / 房间 / bot。
 * 「模型」桶按 `account_id + provider + model` 聚合（B1；账号身份用稳定 account_id）。
 */
export const usageApi = diy.group({
    children: {
        summary: diy.unary({
            input: {
                from: z.number().int().nonnegative().optional().describe('起始时间戳（毫秒，含）'),
                to: z.number().int().nonnegative().optional().describe('结束时间戳（毫秒，含）'),
                groupBy: z
                    .enum(['day', 'model', 'chat', 'bot'])
                    .default('day')
                    .describe('按什么维度聚合（model = account_id + provider + model）'),
                chatId: z.string().optional().describe('只看这一个房间（按 bot 聚合时用它收窄到某个 run）'),
            },
            output: Any,
        }),
    },
});

export const modelsApi = diy.group({
    children: {
        list: diy.unary({ input: {}, output: Any }),
        /**
         * opencode-go 套餐限额 meter（`GET /inference/go/v1/usage`，只读、零 token 成本）。
         *
         * 后端按账号缓存 60s；401/403 / 网络错按账号降级到 `error`（不抛）—— 界面照旧能
         * 显示上一次成功的 meter（`meters` 与 `error` 可同时存在）。
         */
        goUsage: diy.unary({
            input: { refresh: z.boolean().optional().describe('true = 跳过服务端缓存立刻重查') },
            output: z.object({
                provider: z.literal('opencode-go'),
                at: z.number().describe('这份快照算出来的时刻（epoch ms）'),
                nextAt: z.number().describe('服务端缓存到期时刻（epoch ms）'),
                accounts: z.array(
                    z.object({
                        account: z.string(),
                        meters: z
                            .object({
                                rolling: GoLimitMeterSchema,
                                weekly: GoLimitMeterSchema,
                                monthly: GoLimitMeterSchema,
                            })
                            .optional(),
                        checkedAt: z.number(),
                        error: z.string().optional(),
                    }),
                ),
            }),
        }),
        /**
         * 配置页的整页快照（含目录里**还没接**的 provider）。
         *
         * 与 `list` 不合成一条：`list` 只要「现在能选什么」，回包小、每次都要拉；
         * 这里要「目录里还有什么、哪些被关掉了」，只在打开配置页 / 写完时拉。
         */
        config: diy.unary({ input: {}, output: Any }),
        /** 手动拉一次 models.dev 目录快照；回包是带 refresh 结果的整页配置 */
        refreshSnapshot: diy.unary({ input: {}, output: Any }),
        // 写方法的回包一律是**重算后的整页快照**（`saveAccount` 多一个 `{ saved }`）：
        // 界面不必自己拼第二份状态，也就不会出现「服务端改了、界面还是老的」。
        saveProvider: diy.unary({
            input: {
                providerId: Id.describe('provider 路由名'),
                kind: z.enum(['std', 'custom']).optional().describe('std / custom（缺省按现有段）'),
                /** 只对 custom 有效（std 的 spec 来自目录快照，不走手填） */
                spec: z
                    .object({ id: z.string().optional(), npm: z.string().optional(), api: z.string().optional() })
                    .optional()
                    .describe('自定义 provider 的端点定义（只对 custom 有效）'),
                models: z
                    .record(z.string(), ModelPatchInput)
                    .optional()
                    .describe('模型覆盖（key = 模型 id，值 = 改名 / 上下文 / 价格）'),
                /** `null` = 删掉这个键；空数组也当删（空白名单 = 全关，没人想要这个） */
                filter: z
                    .object({
                        include: z.array(z.string()).nullable().optional(),
                        exclude: z.array(z.string()).nullable().optional(),
                    })
                    .optional()
                    .describe('模型白 / 黑名单（null = 删掉这个键）'),
            },
            output: Any,
        }),
        removeProvider: diy.unary({ input: { providerId: Id.describe('要删的 provider 路由名') }, output: Any }),
        /** `value` 是唯一会流进来的 key；回包只有 `chars` */
        saveAccount: diy.unary({
            input: {
                providerId: Id.describe('provider 路由名'),
                name: z.string().min(1).describe('账号名（给人看的）'),
                value: z.string().min(1).describe('API key（永不回传给客户端）'),
                /** 配置里还没有这家时先建段（界面的「连接」） */
                kind: z.enum(['std', 'custom']).optional().describe('配置里还没这家时先建段'),
            },
            output: Any,
        }),
        renameAccount: diy.unary({
            input: {
                providerId: Id.describe('provider 路由名'),
                from: z.string().min(1).describe('现账号名'),
                to: z.string().min(1).describe('新账号名'),
            },
            output: Any,
        }),
        removeAccount: diy.unary({
            input: { providerId: Id.describe('provider 路由名'), name: z.string().min(1).describe('要删的账号名') },
            output: Any,
        }),
        /** `null` = 清掉 `defaultModel`（回落到「没设」，界面不猜一个） */
        saveDefaultModel: diy.unary({
            input: { modelKey: z.string().nullable().describe('默认模型 key（null = 清掉，回落「没设」）') },
            output: Any,
        }),
        /** `null` = 清掉 `visionModel`（回落到「当前模型 image-capable 才用」） */
        saveVisionModel: diy.unary({
            input: { modelKey: z.string().nullable().describe('视觉模型 key（null = 清掉）') },
            output: Any,
        }),
        /**
         * 新增 / 更新一个模型来源（写 config.yaml 的 `sources`）：URL 来源写 `url`（刷新缓存
         * `sources/<id>.json`，写入后顺手拉一次，失败进来源状态不抛）；本地来源写 `file`。
         * 内置来源（models.dev / custom）可只给 `enabled` 覆盖或禁用。回整页快照（含 sources 状态）。
         */
        saveSource: diy.unary({
            input: {
                id: Id.describe('来源 id（也是缓存文件名：字母数字 + . _ -）'),
                url: z.string().optional().describe('URL 来源地址（与 file 二选一）'),
                file: z.string().optional().describe('本地文件来源（相对 model/ 或绝对路径；与 url 二选一）'),
                enabled: z.boolean().optional().describe('false = 禁用该来源'),
            },
            output: Any,
        }),
        /** 删掉一个来源（导入来源连缓存文件一起清）；内置来源只能禁用、不能删 */
        removeSource: diy.unary({ input: { id: Id.describe('要删的来源 id') }, output: Any }),
        /** 读某个来源里一个 provider 的原始 JSON 规格（配置页树形展开看细节；按需单个读） */
        sourceProvider: diy.unary({
            input: {
                sourceId: Id.describe('来源 id'),
                providerId: Id.describe('provider id'),
            },
            output: Any,
        }),
    },
});

/**
 * 后台作业（run 表）：**「现在在跑什么」的唯一出口**。
 *
 * 在此之前这张表只能由 agent 通过 `job list` 工具问出来 —— 人看不见，只能等它说完。
 * 界面要的是同一份事实，所以开一个只读投影 + 一个停：口径仍然只有 `job-tool` 那一套
 * （`list` / `kill` 与工具同名同义，文案真源 `run-status.ts`）。
 */
export const jobsApi = diy.group({
    children: {
        /** 全部 run（活着的在前），带时长 / 命令 / 归属 */
        list: diy.unary({ input: {}, output: Any }),
        /** 按进程组停止（只有运行中的才可停；返回是否真的发了信号） */
        kill: diy.unary({ input: { id: Id.describe('作业 run id') }, output: Any }),
        /**
         * 一条 run 的输出尾巴（与 `job output` 同一个 `tailOf`）。
         *
         * 界面「明细」里的那段输出用：列表行只够写「跑了多久、退出码几」，
         * 「它到底说了什么」必须能翻 —— 否则出事时人还得回头求 agent 去调工具。
         */
        tail: diy.unary({
            input: {
                id: Id.describe('作业 run id'),
                lines: z.number().int().positive().optional().describe('取多少行尾巴（缺省 40）'),
            },
            output: Any,
        }),
    },
});

/**
 * 附件：**字节进 / 字节出**的唯一两个口子。
 *
 * 为什么走 RPC 而不是静态路由：附件本体在 `<home>/blobs`（数据根），而服务端本来就监听在本机；
 * 一个 `GET /blobs/...` 等于把整个附件库开成无鉴权的静态目录。走 RPC 至少与其它数据同一条
 * 通道、同一套校验（`parseAttachmentRef`），将来加鉴权也只改一处。
 *
 * 为什么是 base64 而不是流：现有 RPC 全是 JSON（`binding.invoke(method, { input })`），
 * 没有二进制通道。剪贴板截图 1~3 MB → base64 后 1.4~4 MB，够用；大文件走 `path`
 * （`source: 'path'` 的引用型附件根本不经过这里）。
 */
export const attachmentApi = diy.group({
    children: {
        /** 粘贴 / 拖拽进来的字节 → 落 blobs → 返回 ref（mime 由服务端嗅探，不听声明） */
        put: diy.unary({
            input: {
                /** 原名（下载来的文件用得上；剪贴板图没有） */
                name: z.string().optional().describe('文件名（如 log.txt）'),
                /** 调用方声明的 mime（服务端以魔数为准，这里只是兜底） */
                mime: z.string().optional().describe('MIME 类型（服务端以魔数为准，这里只是兜底）'),
                /**
                 * base64 内容。**上限 12 MB 的 base64**（≈ 9 MB 原图）：
                 * 再大就该走 `adopt`（引用路径）而不是塞进一次 RPC。
                 */
                base64: z
                    .string()
                    .min(1)
                    .max(12 * 1024 * 1024)
                    .describe('文件内容（base64；上限 12 MB，更大的走 path 引用）'),
                source: z.enum(['paste', 'drop', 'pick', 'tool']).optional().describe('来源标记（缺省 tool）'),
            },
            output: Any,
        }),
        /** 按 ref 取回内容（界面显示缩略图 / 原图）：返回 base64 + mime */
        get: diy.unary({
            input: { ref: AttachmentRefInput.describe('附件 ref（attachment.put 的返回值原样传回）') },
            output: Any,
        }),
    },
});

/**
 * 每个方法「什么时候用」—— `apiHelp()` 的说明来源。
 *
 * 为什么不写在各处 `diy.unary({ desc })`：38 条并排才看得出「名字是不是撞车了」
 * 「哪几个其实该合并」，而改方法时翻 340 行找定义很容易漏。这张表就是给人看的同一份东西。
 *
 * 写用途不写动作：`chat.list` 不是「列出房间」，而是「侧栏要什么就一次拿全」。
 * 模型读 apiHelp 是为了判断「该不该用这个」，不是想知道它内部干了什么。
 */
export const METHOD_DESC: Readonly<Record<string, string>> = {
    // —— 观测（正文仓 / span，给 code tool 做分析）——
    'traces.turn': '某一轮每步发了什么：各段字节与 sha、system 的 preamble/help/vars、与上一步的段级变化',
    'traces.step': '某一步的原文（重组 body：system 全文 + 逐条消息 + tools）',
    'traces.turns': '这个房间最近几轮：轮次 id / 时间 / 步数 / system 字节（先选轮次再点开）',
    'traces.series': '一轮一行：system/tools/messages/总字节 + system 指纹（画曲线、判 system 跳变）',
    'traces.recent': '最近的 span（先内存环，缺这个房间就读盘）：问「哪条慢 / 失败 / 首包久」',
    // —— 历史检索与还原（RFC v2；bot 找历史的统一入口）——
    'history.overview':
        '先看这里：一轮 / 一个WorkItem / 一个批次一行的工作单元目录（人话 + 结果 + 关联数），不知道从哪查时先过一遍',
    'history.search':
        '定位历史：在对话 / 决策 / 执行 / 工作 / 产物 / 记忆里按关键词 + 过滤条件找，只回片段与 ref，分页用 nextCursor；' +
        '不带 filters.chatId/chatIds 的跨全库查询必须显式给 scope（否则报错，防全表扫 >30s）',
    'history.get': '按 ref 取原文（结构化切片 + nextOffset 续读）—— 摘录/回包都不算证据，结论要落到这里',
    'history.related': '从一条记录追关联：讨论它的对话 / 实现它的WorkItem与批次 / 产出的产物 / model supersedes',
    'history.messages':
        '拉回发给 LLM 的消息历史：按房间 + 最近 N 轮直接回可读消息文本（user / assistant 正文；include 加 reasoning / tools / deltas）',
    'history.timeline':
        '压缩/老历史找回的第一个调用口：两档预算（tier1 房间主时间线：user 发言 + agent 结论 + notice，工具/思考折成 steps-index 带 ref，缺省 30K token；tier2 向前更早的 user 发言，缺省 10K）',
    // —— 委派（批 25 / P0-2）——
    // —— flow-loop（批 25 / P0-3：上层监督 / 自动挡）——
    'flowLoop.status': 'flow-loop 监督器状态（最近扫描 findings / 最近自动挡动作 / 扫描计数 / 当前配置）',
    'flowLoop.settings': '读 flow-loop 配置（只读模式 / 自动挡独立开关 / 通知 / 阈值与间隔）',
    'flowLoop.saveSettings':
        '改 flow-loop 配置（落 flow/flow-loop.json；默认自动挡：非只读 + 自动挡开）；**保存即重建监督器并马上扫描一次**（非只读 + 自动挡时可能当场收批）',
    'flowLoop.scan': '手动跑一次 flow-loop 扫描（只读模式下只记录不动作）',
    // —— 只读查库 ——
    'db.query':
        '只读 SQL 查库（单条 SELECT/WITH/EXPLAIN/PRAGMA；行数/体积有上限；子进程执行，>2s 超时强杀；大表全文搜索走 *_fts 表，别对基表 search_text 做 LIKE）',
    // —— 房间 ——
    'chat.list': '侧栏要的一切：名字 / 未读 / 在跑 / 等回答 / 坏没坏 / 最后活动时间',
    'chat.get': '单取一个房间的一行（chat.list 同形状）；worker session 也能取（不进侧栏）',
    'chat.markRead': '告诉服务端「我看到第几条了」；只前进不后退',
    // —— 角色（原 bot）——
    'bots.rows': '每个席位一行状态：在跑 / 等回答 / 上一轮出错 / 空闲',
    'bots.setModel': '给某个 bot 设模型（这一行就是它的全部配置）',
    'botProfiles.setBotModel': '给单个 bot 实例设模型覆盖（null = 回到继承）',
    'botProfiles.create': '造一个角色（= 那类房间里多一个席位）',
    'botProfiles.update': '改角色的名字 / 颜色 / 人格 / 模型 / 默认应答',
    'botProfiles.remove': '删角色（每类至少留一个）',
    'botProfiles.retry': '给选中的 (房间, bot) 各发一条「继续」；已在跑的跳过',
    'chat.pendingRestart': '发一张「已合入待重启」的 ask 卡（与 ask 超时升级同一套机制）',
    'botProfiles.config.list': '每类角色共享的默认配置（模型 / 推理强度）',
    'botProfiles.config.set': '改某类角色的默认模型 / 推理强度（null = 清掉，回落没设）',
    // —— 对话 ——
    'chat.history': '打开房间的三件套：条目 / 投递 / 待答提问；limit 控返回条数',
    'chat.wait': '等房间新条目（长轮询，走通用等待核）。要在代码里「盯」任何变化用 wait.watch / 等静默用 wait.idle',
    'wait.watch':
        '等任何变化（带 cursor 长轮询）：scope/kind 过滤，事件即醒、只回 cursor + 变化指针；不传 sinceCursor = 取当前 cursor；超时/取消时 cursor 不推进（= 你传入的 sinceCursor）',
    'wait.idle': '等作用域静默：没有在跑的轮 / 排队投递 / 作业就返回（sinceCursor 当锚点防竞态；带最近轮结算摘要）',
    'wait.op': '等操作完成：受理 RPC 返回的 opId（或 job 的 runId）→ done / failed / cancelled + result / error',
    // —— 页面助手调用面（批 5；只给页面助手会话）——
    'page.snapshot': '读当前页面 a11y 大纲（同 read_page；run_code 里多步编排用）',
    'page.guide': '页面指路高亮（同 guide_page；text 单步 / steps + focus 多步 tour）',
    'page.act': '在页面执行动作（同 act_page：target 稳定寻址 click / input / select；scroll 按屏）',
    'page.capabilities': '列当前页面注册的业务能力（CapabilityRegistry；同 list_capabilities）',
    'page.callCapability': '调页面业务能力（同 call_capability；需确认的在页面里弹确认）',
    'page.eval':
        '在页面主世界执行一段 JS（Playwright evaluate 式；opt-in：页面助手标题栏「脚本」开关 + 页面确认 + 结果预算）',
    'chat.send': '发一条消息（受理即返，事件从 chat 流回来）；来源由 RPC 上下文（actor / via）派生；text 可空仅当带附件',
    'chat.cancel': '中止某轮（botId 指定谁）；队列里没被处理的一律标「已取消」',
    'chat.sessions': '房间内每个 bot 的会话摘要（轮次 / 用量 / 压缩状态）',
    'chat.sessionHistory':
        '旧入口（兼容薄壳 → history.search）：按关键词 / 轮号 / seq 检索会话消息原文（含已折叠的退休行），回片段',
    'chat.sessionMessages':
        '会话消息原文（按轮）：模型真正读到的每条 message（含 vars 增量 / notify / chat / tool / reasoning）',
    'chat.compact':
        '发起压缩：回 requestId + opId（受理即返，opId 拿去 api.wait.op 等完成）；strategy = recall / summary / reset，keepTurns 控保留几轮',
    'chat.compactEstimate': '压缩对比预测：不压缩下一请求 vs 当前压缩选项整体（各带 tokens 与缓存命中/过期两档）',
    // —— 提问 ——
    'asks.list': '这个房间待回答的提问 + 已答过的',
    'asks.answer': '回答问题（选项 / 表单值）',
    'asks.cancel': '撤掉一条提问',
    // —— 附件 ——
    'attachment.put': '把文件内容存进去，拿一个 ref（贴图 / 传日志用）',
    'attachment.get': '按 ref 取回内容',
    // —— 草稿 ——
    'drafts.list': '某个 owner 的输入框草稿',
    'drafts.put': '存草稿（打字时防丢）',
    'drafts.remove': '删草稿',
    // —— 账本 ——
    'journal.list': '这个房间的日志（决策 / 踩坑 / 评审 / 进度）',
    'workItems.list': '任务账本树（哪些做完、哪些现在能做）',
    'workItems.boards': '一次取多个 Work 的账本（批量版 workItems.list：项目页一次列全项目的 Work）',
    // —— worker 租约（批 11 / u42）——
    'workItems.get': '一条WorkItem的全貌：本身 + 步骤 + 挂在上面的决策与日志',
    'workItems.text': '这个 Work 在 vars.works 的条目纯文本（YAML；与上下文注入同一份）',
    'workItems.storage': '库里那几行原样（work_items / work_works），给人核对存储用',
    'workItems.setWorkItem': '人改WorkItem正文（只动 workitem 一格）',
    'workItems.setPriority':
        '人设 / 清一条WorkItem的优先级（P0-P3；null = 清除；Work 优先级 = WorkItems 最大优先级投影）',
    'workItems.move':
        '跨 Work 移动一条 WorkItem（零碎需求归并到合适的 Work 单元；目标 Work 重新分配 id/号/seq；两边记 journal）',
    'works.ledger': '需求收纳台账：需求（WorkItem）↔ 任务（Work）↔ worktree / 分支 / PR 的自动汇总清单（不新建表；read-only）',
    'works.workDir': 'Work 工作目录（taskDir = 白板 / 数据交换）：路径 + 顶层文件清单 + brief.md 全文（只读）',
    'works.workDirFile': '读工作目录里单个文件的内容（只读预览：≤256KB、二进制 / 非文本不预览、防路径穿越）',
    'works.accept': 'Work 级验收（操作者来自 RPC header，无需入参；人参与挡只收 human）：done WorkItem 全 closed + Work 归档（close）',
    'works.reject': 'Work 级打回（操作者来自 RPC header）：done WorkItem 回 open + 原因写 journal',
    'works.spawn': '给 Work 派 / 换执行者（worker，executor_changed）并投首条说明：assign worker + 幂等 requestId + 投首条消息（caller 取 RPC 上下文 actor）',
    'works.worker.assign': '换执行者底层 RPC：派 / 换 worker（建 worker bot + Session + 写 Work 执行者列 + executor_changed 事件；fencing token +1；caller 取 RPC 上下文 actor）',
    'works.worker.list': '查执行者（派生：worker_bot_id ?? owner_bot_id）+ activity：按 Work 投影的会话活动（running / queued / pendingAsks / unread / broken）',
    'works.worker.write': 'worker 写 deliverable / receipt（fencing 校验：worker_bot_id + token 必须是当前执行者，否则拒）',
    'works.steps.list': '某个 Work 的动态步骤（work_steps）',
    'works.steps.add': '新建一条动态步骤（type+data 严格校验；open / rev=1）',
    'works.steps.update': '改步骤（语义变更 rev++；waiting 退回 open；无变化不误伤）',
    'works.steps.notify': '记一次步骤通知（sent / nudge / escalate）',
    'works.steps.receipt': '记一条步骤回执（requestId 缺省=当前 rev；匹配当前 rev 才 done，否则 stale）',
    'works.steps.complete': '完成一条步骤（open/waiting → done）',
    'works.steps.cancel': '取消一条步骤（软取消，行留事件留痕）',
    'works.events':
        '某个 Work 的全部事件（worker 节点 / 评审回执 / 工作流阶段；按 seq 正序；seq 是整表自增的全局 #seq，不是本 Work 条数）',
    'works.report': 'worker 回报（review-request / blocked / merged）；幂等 eventId；可选通知父房间',
    'works.reviewApprove': '父复核通过：review_state→approved（只记决策，不自动合入、不改 WorkItem 状态、不替人验收）',
    'works.reviewReject': '父打回（reason 必填）：review_state→rejected + 给 worker 房投唤醒消息',
    'works.reviewAuthorizeMerge': '父授权合入（同 attempt + 版本只一次，幂等）+ 通知 worker',
    'works.reviewReclaim': '父回收（需已有 worker 回执；幂等）：留痕 quiet + review_state 无结论→abandoned',
    'works.reviewInbox': '父的评审 inbox（worker 回执 + 父指令；按 seq 正序；sinceSeq 增量；seq = 全局 #seq）',
    'works.reviewWait': '等新回执（长轮询）',
    'works.reviewPending': '父的待办评审视图：Work 评审态 + 最新回执 + nextActions + 一句话下一步', 
    'notices.list': '状态箱：统一 notice 列表（view=待处理/已确认/已解决；可按 channel / level 过滤 + q 搜索 + limit/offset 分页）+ 计数',
    'notices.ack': '人轴打标：已读确认（confirmed）/ 忽略（ignored + reason）；只打标不删行（历史可找回）',
    'notices.unack': '取消人轴标记（恢复为未确认；系统轴 resolved 不碰）',
    'workItems.close': '人自己关闭 / 重开一条（关掉未完成的条目 = 取消）',
    'workItems.remove': '人删掉一条WorkItem（真删）',
    'workItems.artifacts': '账本的产物清单（lab 地址 / 阶段文档 / PR / 截图）',
    // —— 作业 ——
    'jobs.list': '后台作业账本（在跑 / 已结束）',
    'jobs.tail': '取某个作业的输出尾部',
    'jobs.kill': '停掉某个作业（整组）',
    'recovery.list': '启动时可恢复的清单（还有活在排队的房间）',
    'recovery.run': '恢复选中的房间',
    // —— 其它 ——
    'compact.get': '压缩配置（strategy / keepTurns / ceilingRatio / cacheTtlFallbackMs / outputReserveTokens / headroomTokens / cacheHitDropAuto）',
    'compact.save': '改压缩配置（字段同 compact.get；单项 null = 该项复位缺省）',
    'timers.set': '设定时器（默认规则探针：查 DB 指纹，无变化不唤醒；everyMs = 重复）',
    'timers.list': '列定时器（可按 chatId 过滤；带 TTL 心跳开关当前值）',
    'timers.cancel': '取消一个定时器',
    'flows.list': '工作流 + 工作规范（specs / flows；规范 = 工作流集合 + 预留扩展字段）',
    'flows.saveSpec': '新建 / 修改工作规范（名称 / 所含工作流 / 工作类型 types），回整张配置',
    'flows.removeSpec': '删一个工作规范（内置默认规范 / 仍被项目引用 → 拒），回整张配置',
    'flows.resetSpec': '内置默认规范恢复默认，回整张配置',
    'flows.saveFlow': '新建 / 修改工作流模板（名称 / desc / 步骤），回整张配置',
    'flows.archiveFlow': '归档一条工作流（不再可选；旧 Work 仍可解析），回整张配置',
    'flows.unarchiveFlow': '取消归档一条工作流，回整张配置',
    'flows.resetFlow': '内置示范工作流恢复默认，回整张配置',
    'flows.source': '读取 <home>/flow/ 实际落盘文件原文（配置页源码视图）',
    'flows.settings': '读全局审批挡（approvalMode；默认 auto）',
    'flows.saveSettings': '写全局审批挡（auto 自动挡 / human 人接管；生效顺序 Work → project bot → 全局 → auto）',
    'flows.advance': '推进 Work 当前 flow 阶段（操作者来自 RPC header）：current → 下一阶段（末阶段 → 走完 null）；记一条执行事件（可带 reason）',
    'flows.skip': '跳过 Work 当前 flow 阶段（操作者来自 RPC header）：这步不做 → 下一阶段；记一条 skip 执行事件（可带 reason）',
    'flows.assess': '评估 Work 待评估 flow（操作者来自 RPC header）：__assess__ → 选一个阶段；记一条 assess 执行事件',
    'flows.reject':
        '打回 Work 当前 flow 阶段（操作者来自 RPC header）：退回到更早阶段（只能往回）；记一条 reject 执行事件（可带原因）',
    'flows.events': 'Work 的 flow 执行事件（work_flow_events，只追加历史）',
    'docs.list': '项目文档挂载根列表（path / 目录 / 文档数 / 是否默认）',
    'docs.add': '加一个文档挂载目录（写 .diy/mounts.yaml），回整张挂载列表',
    'docs.remove': '删一个自定义文档挂载目录（默认 docs 删不掉），回整张挂载列表',
    'models.list': '可选模型目录（按 provider 分组，带能力位）',
    'models.config': '配置页整页快照（含目录里还没接的 provider）',
    'models.saveProvider': '写 provider 段（端点 / 模型覆盖 / 白名单），回整页快照',
    'models.removeProvider': '删一个 provider 段，回整页快照',
    'models.saveAccount': '写一个账号的 key（value 只进不出），回整页快照',
    'models.renameAccount': '改账号名，回整页快照',
    'models.removeAccount': '删一个账号，回整页快照',
    'models.saveDefaultModel': '设 / 清默认模型（null = 清掉）',
    'models.saveVisionModel': '设 / 清全局视觉模型（null = 清掉）',
    'usage.summary': '用量花费聚合（按天 / 模型 / 房间 / bot；看板与 `diy usage` 同一份数）',
    'models.goUsage': 'opencode-go 套餐限额 meter（rolling/weekly/monthly；只读、按账号缓存 60s）',
    'compactions.list':
        '压缩结算记录：按房间 / bot / 上下文段查每次压缩（origin/reason/source、dropped、前后、摘要用量）',
    'compactions.diagnose':
        '压缩策略只读诊断：origin/reason/source 分布、每 bot 频率、平均 dropped、摘要用量 + 建议（不改配置）',
    'compactions.recall':
        '压缩后召回指标：压缩后 N 轮内是否调了 history.timeline / history.messages（召回率 / 折叠多寡分组）',
    'models.refreshSnapshot': '刷新全部 URL 模型来源（ETag 条件请求，回整页配置 + 各来源刷新结果）',
    'models.saveSource': '新增 / 更新一个模型来源（URL 或本地文件；写 config.yaml 的 sources），回整页快照',
    'models.removeSource': '删掉一个来源（导入来源连缓存一起清），回整页快照',
    'models.sourceProvider': '读一个来源里某个 provider 的原始 JSON 规格（配置页树形展开；单个按需读）',
    // dev 专用（生产实例不绑；见 devApi 的注释）
    'dev.state': '当前注入剧本（生效中 / 命中次数 / 最近一次触发）',
    'dev.apply': '换注入剧本（`status=500` / `epipe` / `mid-stream-reset@5`；空数组 = 关掉）',
    'dev.off': '关掉注入，继续纯转发',
    'dev.presets': '面板上能点的预设（一条 = 一次 apply）',
    'dev.simulateNotice': '模拟测试：造一条 notice（状态式带 condition / 一次性事件；可设 channel/kind/title/body/level；状态式可设 N 秒后条件消失）',
    'maintenance.list': '系统维护任务列表（状态 / 周期 / 下次运行 / 最近运行记录）',
    'maintenance.run': '手动运行一条维护任务（异步执行，立即返回启动后的快照 + opId → api.wait.op 等完成）',
    'maintenance.stop': '停止正在运行的维护任务（发取消信号）',
    'maintenance.config': '改维护任务的开关 / 周期 / 淘汰参数（写盘）',
    // —— 前端遥测 ——
    'telemetry.domIncident':
        '前端 DOM 干扰事件上报（归类 / 归因 / 证据）→ OTel 日志 + /metrics 计数（attribution 区分外部干扰与 app 错误）',
};

/**
 * 每个域的**一句用途**（`vars.api` 域摘要的来源；由 `apiHelpOf({ groupDescOf })` 挂到清单项上）。
 *
 * 与 `METHOD_DESC` 邻居：域级只写「这个域管什么」，不重复方法说明；方法改名不影响它。
 * 键 = `diyApi` 的一级域（漏写/多写由 `api-domain-desc.test.ts` 钉住）。
 */
export const API_DOMAIN_DESC: Readonly<Record<string, string>> = {
    asks: '房间的待答提问：看 / 答 / 撤',
    attachment: '附件：传内容拿 ref / 按 ref 取回',
    chat: '房间对话与运维：发消息 / 历史 / 长轮询等新条目 / 中止 / 压缩 / 模型 / 下一次请求预估',
    compact: '压缩配置：读 / 改（strategy / keepTurns / ceilingRatio / cacheTtlFallbackMs）；压缩面板 UI RPC 在 compact.ui.*',
    timers: '定时唤醒：定时器 / 默认规则探针（查 DB，无变化不唤醒）· TTL 心跳先不做（只留开关）',
    flows: '工作流 + 工作规范（全局配置 <home>/flow/）：列 / 存删规范 / 存 flow / 归档 / 恢复默认 / 源码 / 审批挡设置',
    db: '只读查库：直接 SQL 检索 diy 的 SQLite（没有现成 RPC 时的检索口）',
    dev: '模拟测试：模型故障注入 / 通知与监控值模拟（造 notice）',
    drafts: '输入框草稿：列 / 存 / 删',
    jobs: '后台作业账本：列 / 输出尾巴 / 杀',
    journal: '房间日志：决策 / 踩坑 / 评审 / 进度',
    maintenance: '系统维护任务：列 / 运行 / 停止 / 开关与周期',
    models: '模型配置：目录 / provider / 账号 / 默认 / 视觉模型',
    projects: '项目：建 / 改 / 删',
    docs: '项目文档挂载：列 / 加 / 删（挂载根 → vars.docs 文档树）',
    flowLoop: 'flow-loop（上层监督 / 自动挡）：状态 / 配置（只读 + 自动挡开关）/ 手动扫描',
    recovery: '启动时可恢复的房间：清单 / 恢复',
    skills: '技能清单：列（名字 + 说明）',
    history:
        '历史检索与还原：最近会话消息（messages）/ 目录（overview）/ 定位（search）/ 取原文（get）/ 追关联（related）—— bot 找历史的统一入口',
    works: 'Work：列 / 建 / 改 / 删 / 验收 / 打回 / 执行者（worker）/ 评审回执 / 动态步骤（steps）/ 事件',
    notices: '状态箱：统一 notice 记录（watch / cost / system / sim），待处理 / 已确认 / 已解决 + 人轴 ack / unack',
    traces: '观测：最近 span / 每轮每步原文 / 段字节与 system 指纹',
    workItems: 'WorkItem账本：条目 / 产物 / 改正文 / 设优先级 / 关闭重开 / 删除',
    usage: '用量花费聚合（看板与 diy usage 同一份数）',
    telemetry: '前端遥测：DOM 干扰事件（归类 / 归因 / 证据）落 OTel 日志 + 指标',
    compactions: '压缩结算账：读（每次压缩一行，按房间 / bot / 上下文段）',
    wait: '通用等待：任何变化（watch）/ 作用域静默（idle）/ 受理操作的完成认领（op）',
    page: '页面助手调用面：读 / 指路 / 操作 / 能力 / opt-in eval（只给页面助手会话的 run_code）',
};

/**
 * 故障注入（2026-12-21 起 prod 也可用；注入器由 `createDiyApp` 缺省装配）。
 *
 * 为什么要进协议层而不是各写一份：界面（设置页那块面板 / 悬浮框）与 CLI 说的是同一套动作，
 * 形状不一致就会出现「面板能点、命令不认」。group 名仍叫 `dev.`（历史名），但已不再按环境门控。
 *
 * 真源仍是 `@diy-agent/test-llm` 的 `scenario.ts`（与自动测试共用一份故障语义，
 * 见 `apps/diy/server/dev-chaos.ts` 的文件头）。
 */
export const devApi = diy.group({
    desc: 'dev 专用：模型请求的故障注入（造 429 / 断流 / 首包长尾，验重试与「重试中」）',
    children: {
        /** 当前剧本（生效中 / 命中次数 / 最近一次触发） */
        state: diy.unary({ input: {}, output: Any }),
        /** 换剧本：逗号写法与 CLI 同一套（`status=500` / `epipe` / `mid-stream-reset@5`） */
        apply: diy.unary({
            input: { faults: z.array(z.string()).describe('剧本行，空数组 = 关掉注入') },
            output: Any,
        }),
        /** 关掉注入（继续纯转发） */
        off: diy.unary({ input: {}, output: Any }),
        /** 面板上能点的预设（一条 = 一次 apply；文案与观察点由服务端给，界面不猜） */
        presets: diy.unary({ input: {}, output: Any }),
        /** 模拟测试：造一条通知（状态式 / 一次性；level 静默/站内/OS；状态式可 N 秒后自动 resolved） */
        simulateNotice: diy.unary({
            input: {
                mode: z.enum(['stateful', 'once']).describe('stateful = 状态式（带 condition；可选 N 秒后条件消失）；once = 一次性事件'),
                channel: z.string().min(1).optional().describe('channel（watch / cost / system / sim …；缺省 sim/system）'),
                kind: z.string().min(1).optional().describe('kind（缺省 sim-condition / sim-event）'),
                title: z.string().min(1).describe('标题'),
                body: z.string().optional().describe('正文（一句话）'),
                level: z.enum(['silent', 'inbox', 'os']).optional().describe('level：静默 / 站内 / OS（缺省 inbox）'),
                evidence: Data.optional().describe('结构化证据（数值监控值等）'),
                resolveAfterSeconds: z
                    .number()
                    .int()
                    .min(0)
                    .max(3600)
                    .optional()
                    .describe('状态式：N 秒后条件消失自动 resolved（一次性事件忽略）'),
            },
            output: Any,
        }),
    },
});

/**
 * 观测数据（u84）：**给 code tool / 脚本读**的入口。
 *
 * 为什么要进 RPC 而不是只留 HTTP：`run_code` 里没有 `process`、也不知道实例端口 ——
 * 拼 `http://127.0.0.1:<port>/api/...` 根本做不到（2026-12-12 实测）；拿回来还得是**对象**，
 * 不该再让模型去解析 JSON 文本。
 *
 * 一律同步返回、不分页：一轮 50 步不带正文几十 KB，正文靠 `seq` 按需取。
 * 拿不到时给 `source: 'none'` + `note`，**不返空数组** —— 空数组会被当成「这一轮没请求」。
 */
export const tracesApi = diy.group({
    desc: '读调用链与正文仓：某一轮发了什么 / 某步原文 / 按房间找轮次 / 字节曲线 / 最近的 span',
    children: {
        turn: diy.unary({
            input: {
                turnId: z.string().optional().describe('轮次 id（turn-xxxx）；与 chatId 二选一'),
                chatId: z.string().optional().describe('房间 id（只给房间时取它最近一轮）'),
                latest: z.boolean().optional().describe('配合 chatId：只取最近一轮（缺省 true）'),
                seq: z.number().optional().describe('只取这一步的 system 全文（其余步只给 sha/字节）'),
                sinceSeq: z.number().optional().describe('从第几步起（长轮次只看后半段）'),
                limit: z.number().optional().describe('最多几步（取最后 N 步）'),
            },
            output: Any,
        }),
        step: diy.unary({
            input: {
                turnId: z.string().describe('轮次 id'),
                seq: z.number().describe('第几次请求（1 起）'),
            },
            output: Any,
        }),
        turns: diy.unary({
            input: {
                chatId: z.string().describe('房间 id'),
                limit: z.number().optional().describe('最多几轮（缺省 20）'),
            },
            output: Any,
        }),
        series: diy.unary({
            input: {
                chatId: z.string().describe('房间 id'),
                limit: z.number().optional().describe('最多几轮（缺省 20）'),
            },
            output: Any,
        }),
        recent: diy.unary({
            input: {
                chatId: z.string().optional().describe('只看这个房间（缺省 = 内存环里全部）'),
                turnId: z.string().optional().describe('只看这一轮'),
                limit: z.number().optional().describe('最多几条（缺省 20）'),
            },
            output: Any,
        }),
    },
});

/**
 * 技能（2026-12-12）：给输入框的 `+` 菜单与 `/skill:<名>` 补全用的清单。
 *
 * 为什么要按房间问、而不是一个全局清单：技能是**跟 cwd 走**的（项目 `.agents/skills` /
 * chain（cwd→home 逐级 .agents/skills）/ 全局 ~/.agents/skills / custom / diy 内置，项目那层还随任务目录变）。同一个实例里
 * 不同房间的 cwd 不同，清单就不同 —— 前端不能自己拼。
 *
 * 只回清单（名字 / 一句说明 / 来源），正文不进这条路径：要正文的是模型那个 `skill` 工具。
 */
export const skillsApi = diy.group({
    desc: '技能清单（chain：cwd→home 逐级 .agents/skills；外加全局 ~/.agents/skills / custom / diy 内置）',
    children: {
        list: diy.unary({
            input: {
                chatId: Id.optional().describe('按这个房间的 cwd 取清单；不给 = 进程工作目录'),
            },
            output: Any,
        }),
        read: diy.unary({
            desc: '读一条技能的正文（输入框 skill chip 悬停卡片跟消息历史一致：打开文件 / 看源码）',
            input: {
                chatId: Id.optional().describe('按这个房间的 cwd 找技能；不给 = 进程工作目录'),
                name: z.string().describe('技能名'),
            },
            output: Any,
        }),
    },
});

/**
 * 只读查库（2026-12-18 用户：「sqlite3 命令在用户机器上不一定有，需要提供一个 code api
 * 专门 read db，方便没现成 API 时自己 SQL 检索，甚至修复问题」）。
 *
 * 为什么进 RPC 而不是让模型拼 sqlite3：`run_code` 里没有 `process`、也不保证机器上有命令。
 * 护栏在 `apps/diy/server/db-read.ts`：独立只读连接（`readOnly: true`）+ 单条语句 +
 * 行数/体积上限；库内写操作会被 sqlite 自己拒。
 * 执行在独立子进程（`apps/diy/server/db-query-worker.ts`，默认 2s 超时强杀）—— 2026-12-21 事故：
 * 主线程同步跑大表 `search_text LIKE '%…%'` 全表扫，事件循环卡死十几分钟。
 */
export const dbApi = diy.group({
    desc: '只读查库：直接 SQL 检索 diy 的 SQLite（没有现成 RPC 时的检索口；独立子进程执行，>2s 超时强杀。大表全文搜索走对应的 *_fts 表（FTS trigram 索引），别对基表 search_text 做 LIKE 全表扫）',
    children: {
        query: diy.unary({
            input: {
                sql: z.string().describe('单条只读 SQL（SELECT / WITH / EXPLAIN / PRAGMA 开头；禁多条与写语句）'),
                params: z
                    .array(z.union([z.string(), z.number(), z.null()]))
                    .optional()
                    .describe('位置参数（? 占位，按顺序）'),
                limit: z.number().int().min(1).max(1000).optional().describe('最多返回多少行（缺省 200，上限 1000）'),
            },
            output: Any,
        }),
    },
});

/**
 * 系统维护任务（#136）：配置页「维护任务」这一页的读写口。
 *
 * 任务表由服务端注册（同一份列表 → 界面 / RPC / 定时调度共用）；这里只给形状。
 * 状态是现算的（`list` 读调度器内存 + 落盘的运行记录），界面刷新 = 拿到真相。
 */
export const MaintenanceRunStatusSchema = z.enum(['ok', 'error', 'cancelled']);
export const MaintenanceTriggerSchema = z.enum(['schedule', 'manual']);

export const MaintenanceRunRecordSchema = z.object({
    id: z.string(),
    trigger: MaintenanceTriggerSchema,
    startedAt: z.number().describe('开始时刻（epoch ms）'),
    endedAt: z.number().describe('结束时刻（epoch ms）'),
    durationMs: z.number(),
    status: MaintenanceRunStatusSchema,
    summary: z.string().describe('人读的一句话（成功摘要 / 错误信息）'),
    stats: z.record(z.string(), z.number()).optional().describe('结构化数字（处理条数等）'),
});

/** 任务可配的淘汰参数（定义 + 当前值；界面按 label/unit 渲染输入框） */
export const MaintenanceParamRowSchema = z.object({
    key: z.string().describe('参数键（config 时放回 params 的键）'),
    label: z.string().describe('人看的名字（如「保留天数」）'),
    unit: z.string().describe('单位（如「天」「GB」）'),
    default: z.number().describe('缺省值'),
    min: z.number().optional().describe('下限（含）'),
    max: z.number().optional().describe('上限（含）'),
    value: z.number().describe('当前生效值'),
});

/** 任务的「这是啥」折叠说明（summary / 操作对象 / 范例） */
export const MaintenanceTaskDocSchema = z.object({
    summary: z.string().describe('一段话：这条任务是干嘛的 / 边界（什么不摧）'),
    targets: z.array(z.string()).describe('操作对象：表.字段 / 文件路径模式 / 判据（每条一行）'),
    example: z.string().describe('具体范例（什么会被清 / 什么不动）'),
});

export const MaintenanceTaskRowSchema = z.object({
    id: z.string(),
    title: z.string(),
    desc: z.string(),
    enabled: z.boolean().describe('是否按周期自动运行'),
    intervalHours: z.number().describe('当前周期（小时）'),
    defaultIntervalHours: z.number(),
    running: z.boolean(),
    startedAt: z.number().nullable(),
    trigger: MaintenanceTriggerSchema.nullable(),
    progress: z.string().nullable().describe('运行中的进度一句话'),
    nextRunAt: z.number().nullable().describe('下次自动运行时刻（epoch ms）；未启用 = null'),
    params: z.array(MaintenanceParamRowSchema).describe('可配的淘汰参数（定义 + 当前值；没参数 = 空）'),
    doc: MaintenanceTaskDocSchema.nullable().describe('「这是啥」折叠说明（动哪些表 / 路径 + 范例）；没写 = null'),
    lastRun: MaintenanceRunRecordSchema.nullable(),
    recentRuns: z.array(MaintenanceRunRecordSchema).describe('最近 N 次运行记录（新的在前）'),
});

export const maintenanceApi = diy.group({
    desc: '系统维护任务：列 / 手动运行 / 停止 / 开关与周期（调度器在 server/maintenance.ts）',
    children: {
        list: diy.unary({
            input: {},
            output: z.object({ tasks: z.array(MaintenanceTaskRowSchema) }),
        }),
        run: diy.unary({
            input: { id: Id.describe('维护任务 id（如 retention-content-sweep）') },
            output: z.object({ task: MaintenanceTaskRowSchema }),
        }),
        stop: diy.unary({
            input: { id: Id.describe('维护任务 id') },
            output: z.object({ task: MaintenanceTaskRowSchema }),
        }),
        config: diy.unary({
            input: {
                id: Id.describe('维护任务 id'),
                enabled: z.boolean().optional().describe('是否按周期自动运行'),
                intervalHours: z.number().positive().optional().describe('周期（小时）'),
                params: z
                    .record(z.string(), z.number())
                    .optional()
                    .describe('淘汰参数覆盖（键见 list 行的 params；只给要改的那几个）'),
            },
            output: z.object({ task: MaintenanceTaskRowSchema }),
        }),
    },
});

/**
 * 历史检索与还原（RFC v2，批 8）—— bot 找历史的**统一入口**。
 *
 * 四个原语：`overview`（工作单元目录）→ `search`（定位，只回片段 + ref）→ `get`（按 ref 取原文，
 * `nextOffset` 续读）→ `related`（追关联）。每个响应都带 `coverage`（哪些源查了 / 索引是否回填完 /
 * 是否还有下一页）—— 无结果 ≠ 不存在。
 *
 * `ref` 对 bot 不透明（只存、只传，不解析拼装）；`cursor` 同样不透明（查询条件变了再用报 cursor-mismatch）。
 * 设计真源：`docs/plans/2026-12-19-history-lookup-design.md`。
 */
export const historyScopeEnum = z.enum(['conversation', 'decision', 'execution', 'work', 'artifact', 'memory']);
export const historySourceEnum = z.enum(['chat', 'session', 'journal', 'work', 'artifact']);
export const historyBudgetSchema = z.object({
    maxResults: z.number().int().min(1).max(50).optional().describe('最多几条（缺省 20，封顶 50）'),
    maxOutputChars: z.number().int().positive().optional().describe('输出字符预算（总片段 + 行信息的顶）'),
    maxSnippetChars: z.number().int().positive().optional().describe('每条片段最长字符数'),
});

export const historyApi = diy.group({
    desc: '历史检索与还原：最近会话消息（messages）/ 两档预算找回（timeline）/ 目录（overview）/ 定位（search）/ 取原文（get）/ 追关联（related）',
    children: {
        overview: diy.unary({
            input: {
                id: Id.optional().describe('房间 id（缺省 = 全部房间；只看一个房间时给）'),
                scope: z
                    .enum(['all', 'turn', 'work'])
                    .optional()
                    .describe('看什么：工作单元（WorkItem/批/任务）或轮次目录（缺省 all）'),
                from: z.number().optional().describe('时间下限（epoch ms）'),
                to: z.number().optional().describe('时间上限（epoch ms）'),
                topic: z.string().optional().describe('主题关键词（对标题 / 人话 / 结果做匹配）'),
                cursor: z.string().optional().describe('上一页的 nextCursor（不透明串，原样传回）'),
                limit: z.number().int().min(1).max(50).optional().describe('最多几条（缺省 20，封顶 50）'),
                budget: historyBudgetSchema.optional(),
            },
            output: Any,
        }),
        search: diy.unary({
            input: {
                q: z.string().optional().describe('关键词（空格分隔 = 都要命中；在抽取后的纯文本上搜，中文子串可搜）'),
                scope: z
                    .array(historyScopeEnum)
                    .optional()
                    .describe('只查这几类（缺省全部；没给 filters.chatId/chatIds 时必须显式给，防跨全库全表扫）'),
                filters: z
                    .object({
                        time: z
                            .object({ from: z.number().optional(), to: z.number().optional() })
                            .optional()
                            .describe('时间区间（epoch ms）'),
                        chatId: z.string().optional().describe('只查这个房间'),
                        chatIds: z.array(z.string()).optional().describe('只查这几个房间'),
                        agentId: z.string().optional().describe('只查这个 bot / agent'),
                        kinds: z.array(z.string()).optional().describe('条目种类（如 decision / review / pitfall）'),
                        source: z.array(historySourceEnum).optional().describe('只查这几个源'),
                        status: z.array(z.string()).optional().describe('状态（如 open / done / closed）'),
                        batchId: z.string().optional().describe('只查这个批次'),
                        workItemId: z.string().optional().describe('只查这条WorkItem'),
                        tool: z.string().optional().describe('只查这个工具名的调用 / 输出'),
                        seqFrom: z
                            .number()
                            .int()
                            .optional()
                            .describe('条目 seq 下限（含；按 seq 段定位，如 timeline 的 steps-index）'),
                        seqTo: z.number().int().optional().describe('条目 seq 上限（含）'),
                    })
                    .optional()
                    .describe('结构化过滤（与 q 可组合）'),
                order: z.enum(['time', 'relevance']).optional().describe('排序（缺省 time；relevance 先精确命中）'),
                cursor: z.string().optional().describe('上一页的 nextCursor（不透明串，原样传回）'),
                limit: z.number().int().min(1).max(50).optional().describe('最多几条（缺省 20，封顶 50）'),
                snippet: z
                    .object({ before: z.number().optional(), after: z.number().optional() })
                    .optional()
                    .describe('命中词前后保留多少字符的片段'),
                snippetChars: z.number().int().positive().optional().describe('片段长度上限（字符）'),
                budget: historyBudgetSchema.optional(),
            },
            output: Any,
        }),
        get: diy.unary({
            input: {
                ref: z.string().min(1).describe('Resource Ref（search/overview/related 返回的那个，原样传回）'),
                range: z
                    .object({
                        offset: z.number().int().nonnegative().optional(),
                        maxChars: z.number().int().positive().optional(),
                    })
                    .optional()
                    .describe('切片范围（缺省 offset 0 / maxChars 4000，封顶 16000）'),
                offset: z.number().int().nonnegative().optional().describe('range.offset 的简写'),
                maxChars: z.number().int().positive().optional().describe('range.maxChars 的简写'),
            },
            output: Any,
        }),
        related: diy.unary({
            input: {
                ref: z.string().min(1).describe('Resource Ref'),
                relations: z
                    .array(z.string())
                    .optional()
                    .describe(
                        '只看这几类关系（缺省全部：discussed_in / implemented_by / verified_by / belongs_to / produced / supersedes / summarized_from）',
                    ),
                limit: z.number().int().min(1).max(20).optional().describe('最多几条（缺省 10，封顶 20）'),
            },
            output: Any,
        }),
        /**
         * 发给 LLM 的消息历史（2026-12-19，u45）：直读 `agent_session_messages` ——
         * 就是模型每次请求真正看到的那些 message。缺省只回「对话正文」（人的话 + assistant 正文），
         * 要思考 / 工具调用与结果 / 每步 vars 增量再加 `include`。
         */
        messages: diy.unary({
            input: {
                id: Id.describe('房间 id（chatId）'),
                botId: z.string().optional().describe('bot id（缺省按房间解析）'),
                turns: z
                    .number()
                    .int()
                    .min(1)
                    .max(5)
                    .optional()
                    .describe('最近几轮（缺省 1，封顶 5）；给了 turnFrom / turnTo 就用区间'),
                turnFrom: z.number().int().optional().describe('起始轮号（含）'),
                turnTo: z.number().int().optional().describe('结束轮号（含）'),
                include: z
                    .array(z.enum(['reasoning', 'tools', 'deltas']))
                    .optional()
                    .describe('缺省只回对话正文；reasoning 思考 / tools 工具调用与结果 / deltas 每步 vars 增量'),
                maxChars: z.number().int().positive().optional().describe('单条消息文本上限（缺省 2000，封顶 8000）'),
                maxTotalChars: z.number().int().positive().optional().describe('整包字符预算（缺省 8000，封顶 20000）'),
                toolView: z
                    .enum(['folded', 'full'])
                    .optional()
                    .describe(
                        '工具结果视图（#334 u4）：folded = 与轮内折叠同款（只留头尾 + truncated:{offset,size,resume}）；full = 全结果（缺省）',
                    ),
            },
            output: Any,
        }),
        /**
         * 两档预算历史找回（2026-12-21，u13）：压缩后自查的第一步 —— 一次拿回
         * 「最近房间主时间线（缺省 30K token）+ 向前更早的 user 发言（缺省 10K）」，
         * 工具 / 思考折成 steps-index（带 ref）。预算可被 `<home>/history.json` 的
         * `{ timelineTokens, olderUserTokens }` 覆盖。
         */
        timeline: diy.unary({
            input: {
                id: Id.describe('房间 id（chatId）'),
                timelineTokens: z
                    .number()
                    .int()
                    .positive()
                    .optional()
                    .describe('tier1 预算（token 估算；缺省读 <home>/history.json，再缺省 30000）'),
                olderUserTokens: z
                    .number()
                    .int()
                    .positive()
                    .optional()
                    .describe('tier2 预算（缺省读 <home>/history.json，再缺省 10000）'),
                maxItemChars: z
                    .number()
                    .int()
                    .positive()
                    .optional()
                    .describe('单条文本上限（缺省 3000，封顶 8000；超了标 truncated，全文用 ref 取）'),
            },
            output: Any,
        }),
    },
});

/**
 * 前端遥测（2026-12-23）：浏览器侧发现的异常活动上报到服务端，落两处：
 *   · OTel 应用日志（结构化字段，走 `log.*`）
 *   · `/metrics` 计数（`diy_client_dom_incidents_total`，按 attribution 分外部干扰 / app 错误）
 *
 * 为什么不让浏览器直接打 OTel：浏览器里没有 OTel SDK，实际落盘 / 外送都在服务端；
 * 走已有的 `/rpc` 一条连接，无新增 HTTP 路由（传输面纪律见 knowledge chat/transport）。
 */
export const telemetryApi = diy.group({
    desc: '前端遥测：DOM 干扰事件（归类 / 归因 / 证据）落 OTel 日志 + 指标',
    children: {
        domIncident: diy.unary({
            input: {
                signature: z.string().min(1).describe('同类签名（错误消息归一后的串）'),
                attribution: z
                    .enum(['external_interference', 'unknown', 'app_error'])
                    .describe('external_interference = 确认外部干扰；unknown = 来源不明（按 app 问题排查）'),
                source: z.enum(['translate', 'extension', 'unknown']).describe('疑似来源'),
                severity: z.enum(['blocking', 'non-blocking']).describe('是否障碍性'),
                occurrences: z.number().int().positive().optional().describe('同类事件窗口内累计次数'),
                message: z.string().optional().describe('错误原文（截断）'),
                stack: z.string().optional().describe('错误调用栈 error.stack（截断）'),
                componentStack: z.string().optional().describe('React componentStack（截断）'),
                evidence: Data.optional().describe('取证摘要（节点 / 资源 / 痕迹，不含正文）'),
            },
            output: Any,
        }),
    },
});

/**
 * 通用等待（批 4，2026-12-23）：三件套 —— 任何变化（watch）/ 作用域静默（idle）/ 受理操作的完成认领（op）。
 *
 * 为什么不再只靠 `chat.wait`：它只会等房间新条目。等「压缩完 / 作业完 / 这轮静下来」只能
 * `sleep` + 猜判据（文本非空 / 列表变长），猜错一次就白等一轮。这里把「等」换成两条通用信号 + opId：
 *   · watch：带单调 cursor 的变更流（scope 里有任何变化就醒；谓词写在调用方代码里）
 *   · idle ：作用域静默（没有在跑的轮 / 排队投递 / 作业）
 *   · op   ：受理即返的 RPC 回 opId，`op` 由服务端定义什么时候算完
 * 共用一个变更核（apps/diy/server/wait-bus.ts）：同一份 cursor、同一套唤醒 / 清理。
 */
export const waitApi = diy.group({
    desc: '通用等待：任何变化（watch）/ 作用域静默（idle）/ opId 完成认领（op）',
    children: {
        /**
         * 等任何变化（带 cursor 的长轮询）。
         *
         * `sinceCursor` 不传 = **立即回当前 cursor**（拿它 → 去读一次 → 再带它续等，读-等之间不漏事件）。
         * 有匹配的变化立即返回（只带指针：cursor/scope/kind/at，不带 items 全文）；`timeoutMs` 到点
         * 没动静就 `timedOut: true`（不算错）。cursor 过期（重启 / 被环覆盖）回 `cursorExpired: true` —— 全量重读。
         * 超时 / 取消时返回的 `cursor` **不推进**（= 你传入的 `sinceCursor`）：被 scope/kind 过滤掉的
         * 其它事件不算你的进度 —— 换个 filter / 换个 scope 复用同一 cursor 不会漏掉那段事件。
         */
        watch: diy.unary({
            input: {
                scopes: z
                    .array(z.string())
                    .optional()
                    .describe(
                        '作用域：chat:<房间 id> / work:<Work id> / job:<runId> / global；`chat:*` 前缀通配；不传 = 全部',
                    ),
                kinds: z
                    .array(z.string())
                    .optional()
                    .describe(
                        '只等这些变化种类（如 item / delivery / running / ledger.changed / compact / activity）；不传 = 全部',
                    ),
                sinceCursor: z
                    .number()
                    .int()
                    .nonnegative()
                    .optional()
                    .describe('上次的 cursor；不传 = 立即回当前 cursor（不等待）'),
                timeoutMs: z
                    .number()
                    .int()
                    .min(0)
                    .max(120_000)
                    .optional()
                    .describe('最多等多久（毫秒；缺省 10s，封顶 120s；到点没变化 timedOut 但不算错）'),
            },
            output: Any,
        }),
        /**
         * 等作用域静默：没有在跑的轮 / 排队投递 / 在跑作业 → 返回。
         *
         * `sinceCursor` 是**锚点**：给了就必须先看到该 scope 有变化（cursor 之后）才判 idle ——
         * 防「刚 chat.send 就 waitIdle、轮还没起就判闲」的竞态。结果带最近一条轮结算摘要（结局 / 用量）。
         */
        idle: diy.unary({
            input: {
                scope: z
                    .string()
                    .optional()
                    .describe('作用域：chat:<房间 id> / work:<Work id> / job:<runId> / global（缺省 = global）'),
                quietMs: z
                    .number()
                    .int()
                    .min(0)
                    .max(10_000)
                    .optional()
                    .describe('连续静默多久才算闲（毫秒；缺省 200）'),
                timeoutMs: z
                    .number()
                    .int()
                    .min(0)
                    .max(120_000)
                    .optional()
                    .describe('最多等多久（毫秒；缺省 10s，封顶 120s）'),
                sinceCursor: z
                    .number()
                    .int()
                    .nonnegative()
                    .optional()
                    .describe('锚点：给了就要求先看到该 scope 有变化才判闲（防 send 后立刻判 idle 的竞态）'),
            },
            output: Any,
        }),
        /**
         * 等受理型操作（opId）完成：done / failed / cancelled（带 result / error）。
         *
         * opId = 受理即返的 RPC 返回的那个（chat.compact / maintenance.run …）；job 的 runId 也可直接用。
         * 已是终态 → 立即返回；未知 opId（重启前 / 已过期）→ 报错，调用方重读状态。
         */
        op: diy.unary({
            input: {
                opId: z.string().describe('opId（受理即返的 RPC 返回的 opId；job 的 runId 也可直接用）'),
                timeoutMs: z
                    .number()
                    .int()
                    .min(0)
                    .max(120_000)
                    .optional()
                    .describe('最多等多久（毫秒；缺省 10s，封顶 120s；到点没完成 timedOut 但不算错）'),
            },
            output: Any,
        }),
    },
});

/**
 * 页面 eval 的预算（页内 JS 执行，opt-in；与 runtime 的 page-bridge、UI 侧执行器共用一份）。
 *
 * 为什么放协议层：服务端（参数校验 / 桥超时）与页面侧（执行超时 / 结果截断）必须用同一组数 ——
 * 各写一份会在一次调参后变成「服务端以为 15s 超时、页面还在跑到 60s」这种说不清的错。
 */
export const PAGE_EVAL_LIMITS = {
    /** 脚本最大字符数（入参，超了直接拒） */
    maxCodeChars: 16_000,
    /** 缺省等待 / 执行预算（毫秒；含页面内确认） */
    defaultTimeoutMs: 15_000,
    /** 上限（毫秒） */
    maxTimeoutMs: 60_000,
    /** 回传 JSON 的字符预算（超出 → truncated + preview） */
    maxResultChars: 16_000,
} as const;

/** 稳定目标字段（页面寻址条件；与 UI 的 page-target.ts 同一套语义） */
const pageTargetFields = {
    agentId: z.string().optional().describe('应用声明的稳定锚（data-agent-id）—— 最优先'),
    role: z.string().optional().describe('可访问角色（button / link / textbox / tab / listitem …）'),
    name: z.string().optional().describe('可访问名（整词匹配）'),
    text: z.string().optional().describe('按可见文字找（整词匹配）'),
    ref: z.string().optional().describe('read_page 大纲里的 [ref=eN]（短命观察引用）'),
} as const;
const PageTargetSchema = z.object(pageTargetFields);
const PageTargetInputSchema = z.object({
    ...pageTargetFields,
    within: PageTargetSchema.optional().describe('语境限定：先按同一套条件解析它，再在子树里找（只支持一层）'),
});

/**
 * 页面助手调用面（批 5 / u20）：页面助手会话通过 `run_code` 用的 `api.page.*`。
 *
 * 与现有页面工具（read_page / guide_page / act_page / list_capabilities / call_capability）
 * 共用同一个页面桥（长轮询到前台可见标签页），返回形状一致；工具是**单步薄壳**，
 * 多步 / 循环 / 条件的编排走这里（一次模型往返）。
 *
 * `eval` 是 opt-in 的浏览器内代码执行（Playwright `page.evaluate` 形状）：开关在页面助手
 * 标题栏菜单项 / 收起的头像辅助图标（页面自报 `eval` 能力才发命令），只暴露给页面助手会话；
 * 每次先在页面弹确认，结果按字符预算截断并记审计日志。页面主世界没有隔离，别当成安全沙箱。
 */
export const pageApi = diy.group({
    desc: '页面助手调用面：读 / 指路 / 操作 / 能力 / opt-in eval（与页面工具同一个页面桥）',
    children: {
        snapshot: diy.unary({
            input: {},
            output: Any,
        }),
        guide: diy.unary({
            input: {
                text: z.string().min(1).optional().describe('单步：目标可见文字 / aria-label / placeholder'),
                note: z.string().optional().describe('单步气泡提示（缺省「点这里」）'),
                steps: z
                    .array(
                        z.object({
                            text: z.string().min(1).describe('该步目标文字'),
                            note: z.string().optional().describe('该步气泡提示'),
                            badge: z.string().optional().describe('自定义徽标（缺省 1、2、3…）'),
                        }),
                    )
                    .optional()
                    .describe('多步：按顺序走 tour'),
                focus: z.number().int().min(0).optional().describe('多步时从第几步开始（0 起）'),
            },
            output: Any,
        }),
        act: diy.unary({
            input: {
                action: z.enum(['click', 'input', 'select', 'scroll']).describe('动作'),
                target: PageTargetInputSchema.optional().describe('稳定目标（推荐）'),
                index: z.number().int().min(0).optional().describe('旧快照编号（兼容；更推荐 target）'),
                text: z.string().optional().describe('input：要输入的文字'),
                option: z.string().optional().describe('select：选项文字'),
                down: z.boolean().optional().describe('scroll：true 向下（缺省）/ false 向上'),
                pages: z.number().min(0.1).max(50).optional().describe('scroll：滚几屏'),
            },
            output: Any,
        }),
        capabilities: diy.unary({
            input: {},
            output: Any,
        }),
        callCapability: diy.unary({
            input: {
                name: z.string().min(1).describe('能力名（来自 capabilities）'),
                input: Any.optional().describe('按 inputSchema 传的输入'),
            },
            output: Any,
        }),
        eval: diy.unary({
            input: {
                code: z
                    .string()
                    .min(1)
                    .max(PAGE_EVAL_LIMITS.maxCodeChars)
                    .describe('一段 JS 代码体（主世界 async 函数体：可 await / return；不要写 import）'),
                timeoutMs: z
                    .number()
                    .int()
                    .min(1000)
                    .max(PAGE_EVAL_LIMITS.maxTimeoutMs)
                    .optional()
                    .describe('最多等多久（毫秒；含页面确认与执行，缺省 15s，上限 60s）'),
            },
            output: Any,
        }),
    },
});

/**
 * 委派（批 25 / P0-2）：上层 delegation 的 RPC 面 —— 幂等派活 / 绑定记录 / 回执 inbox。
 */
/**
 * flow-loop（批 25 / P0-3）：上层监督 / 恢复的 RPC 面 —— 状态 / 配置（只读模式 + 独立自动挡开关；默认自动挡开启）/ 手动扫描。
 *
 * 不提供 advance / skip / reject / assess——flow-loop 只发现问题、通知责任人，不替执行者决策。
 */
export const flowLoopApi = diy.group({
    desc: 'flow-loop（上层监督 / 自动挡）：状态 / 配置（只读 + 自动挡开关）/ 手动扫描',
    children: {
        status: diy.unary({ input: {}, output: Any }),
        settings: diy.unary({ input: {}, output: Any }),
        /**
         * 改配置（落 `flow/flow-loop.json`）。**保存后立即重建监督器并扫描一次** ——
         * 非只读 + autoAccept 时可能当场收批（无需再手动 `scan`）。
         */
        saveSettings: diy.unary({
            input: {
                readonly: z
                    .boolean()
                    .optional()
                    .describe('只读模式（默认 false）：设为 true 主动关闭 —— 只检测不通知不写账'),
                autoAccept: z
                    .boolean()
                    .optional()
                    .describe('自动挡独立开关（默认 true，bot 代驾）：资格全过时自动收批'),
                notify: z.boolean().optional().describe('通知责任人（默认 true；只读模式下不发）'),
                staleAfterMs: z
                    .number()
                    .int()
                    .min(60_000)
                    .max(86_400_000)
                    .optional()
                    .describe('停滞判定阈值（毫秒，缺省 30 分钟）'),
                scanIntervalMs: z
                    .number()
                    .int()
                    .min(0)
                    .max(86_400_000)
                    .optional()
                    .describe('定时兜底扫描间隔（毫秒；0 = 关，缺省 60 秒）'),
            },
            output: Any,
        }),
        scan: diy.unary({ input: {}, output: Any }),
    },
});

/**
 * 状态箱（Work #347 u2）：统一 notice 记录（channel=watch/cost/system/sim…；双轴 resolved + ack）。
 * view：待处理（未 resolved 且未 ack）/ 已确认（人轴 ack）/ 已解决（系统轴 resolved）；历史一直可找回。
 */
export const noticesApi = diy.group({
    desc: '状态箱：统一 notice 列表（待处理 / 已确认 / 已解决，按 channel 过滤）+ 人轴 ack / unack',
    children: {
        list: diy.unary({
            input: {
                view: z
                    .enum(['pending', 'acked', 'resolved', 'all'])
                    .optional()
                    .describe('pending（缺省）= 待处理；acked = 已确认/已忽略；resolved = 已解决；all = 全部'),
                channel: z.string().min(1).optional().describe('只看这个 channel（watch / cost / system / sim …）'),
                level: z.enum(['silent', 'inbox', 'os']).optional().describe('只看这个 level（静默 / 站内 / OS）'),
                q: z.string().optional().describe('搜索（标题 / 正文 / channel / kind / id / evidence）'),
                subjectId: z.string().min(1).optional().describe('只看这个主体（如房间 id；横幅与状态箱共用同一条 notice）'),
                limit: z.number().int().min(1).max(500).optional().describe('每页条数（缺省 20，上限 500）'),
                offset: z.number().int().min(0).optional().describe('偏移（分页加载更多用；缺省 0）'),
            },
            output: Any,
        }),
        ack: diy.unary({
            input: {
                id: z.string().min(1).describe('notice id（notices.list 返回的 id）'),
                kind: z.enum(['confirmed', 'ignored']).describe('confirmed = 已读确认；ignored = 忽略'),
                reason: z
                    .enum(['false-positive', 'known', 'deferred', 'not-mine'])
                    .optional()
                    .describe('忽略原因：误报 / 已知 / 暂缓 / 不是我的（kind=ignored 时用）'),
            },
            output: Any,
        }),
        unack: diy.unary({
            input: { id: z.string().min(1).describe('notice id（取消已确认 / 已忽略标记）') },
            output: Any,
        }),
    },
});

export const diyApi = diy.group({
    desc: 'diy 的全部浏览器 API（命令走 unary，房间事件走 /rpc 的 chat 流）',
    children: {
        works: worksApi,
        notices: noticesApi,
        flowLoop: flowLoopApi,
        projects: projectsApi,
        docs: docsApi,
        chat: chatApi,
        asks: asksApi,
        drafts: draftsApi,
        journal: journalApi,
        models: modelsApi,
        compact: compactApi,
        timers: timersApi,
        flows: flowsApi,
        usage: usageApi,
        compactions: compactionsApi,
        workItems: workItemsApi,
        skills: skillsApi,
        jobs: jobsApi,
        recovery: recoveryApi,
        attachment: attachmentApi,
        dev: devApi,
        telemetry: telemetryApi,
        maintenance: maintenanceApi,
        traces: tracesApi,
        history: historyApi,
        db: dbApi,
        wait: waitApi,
        page: pageApi,
    },
});
