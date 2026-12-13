/**
 * api.ts —— diy2 的**完整 RPC 面**（浏览器侧的唯一 API）。
 *
 * 为什么放在 protocol：服务端（apps/diy2）与客户端（chat-transport / entity-chat）
 * 必须拿同一棵树 —— 方法名、入参形状、哪些是流，只有一份定义。protocol 本来就是
 * 两端共用的协议层（纯 TS + zod，无 node / UI 依赖）。
 *
 * 输出大多用 `z.unknown()`：领域对象（Chat / Item / Snapshot…）的形状在 protocol 里
 * 已有 TS 类型，这里不重复定义一遍 zod（重复就会漂移）；调用方在边界处断言类型。
 * **入参**仍然逐字段校验 —— 那是网络边界，错误必须在这里拦。
 *
 * 挂载：服务端 `server.use({ prefix: 'diy2', api: diy2Api, handlers })`；
 * 客户端 `createTypedClient(binding, diy2Api, { prefix: 'diy2' })`。
 */

import { RpcSchema } from '@diy-agent/rpc';
import { z } from 'zod';

const Any = z.unknown();
const Id = z.string().min(1);
const Data = z.record(z.string(), Any);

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
            roomId: z.string().optional(),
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
 * 任务（2026-12-11，u248）：**域自己回答「建 / 改 / 删」**，不再走 `rooms.*`。
 *
 * 以前三个动作挤在 `rooms.create/update/remove` 里，入参还得带 `type: 'task' | 'project'`——
 * 一个泛型「建房」接口同时管两种域对象，正是「房」这层壳的语言。现在各归各的：
 * 建任务必须给 `projectId`（任务必须有归属），建项目给名字与目录。
 */
export const tasksApi = RpcSchema.group({
    children: {
        create: RpcSchema.unary({
            input: {
                projectId: Id.describe('归属项目（任务必须有归属）'),
                title: z.string().min(1).describe('任务标题'),
                modelKey: z.string().min(1).optional().describe('这个任务用的模型（缺省继承）'),
                dir: z.string().min(1).optional().describe('工作目录（缺省继承项目）'),
                body: z.string().optional().describe('任务正文'),
            },
            output: Any,
        }),
        update: RpcSchema.unary({
            input: {
                id: Id.describe('任务 id'),
                title: z.string().optional().describe('新标题'),
                status: z.enum(['open', 'closed']).optional().describe('打开 / 关闭'),
                modelKey: z.string().min(1).optional().describe('换模型'),
                data: Data.optional().describe('其余要写的键（与现有合并；pin / body 等走这里）'),
            },
            output: Any,
        }),
        /** 返回 { id, deleted: string[] }（任务只删自己） */
        remove: RpcSchema.unary({ input: { id: Id.describe('任务 id') }, output: Any }),
    },
});

/** 项目（2026-12-11，u248）：同上，域自己的增删改 */
export const projectsApi = RpcSchema.group({
    children: {
        create: RpcSchema.unary({
            input: {
                name: z.string().min(1).describe('项目名'),
                modelKey: z.string().min(1).optional().describe('这个项目用的模型（缺省继承）'),
                dir: z.string().min(1).optional().describe('项目目录'),
            },
            output: Any,
        }),
        update: RpcSchema.unary({
            input: {
                id: Id.describe('项目 id'),
                name: z.string().optional().describe('新项目名'),
                modelKey: z.string().min(1).optional().describe('换模型'),
                data: Data.optional().describe('其余要写的键（与现有合并）'),
            },
            output: Any,
        }),
        /** 返回 { id, deleted: string[] }（**连带子任务**） */
        remove: RpcSchema.unary({ input: { id: Id.describe('项目 id') }, output: Any }),
    },
});

/**
 * 角色（原 bots）：**全局表**，每行 = 某个工作对象类型上的固定席位。
 *
 * 改一个角色 ⇒ 该类型的所有房间同时变（成员是派生的，没有「加入/退出房间」这回事）。
 * `modelKey` / `reasoningEffort` 传 null 表示「清空 → 继续继承」。
 */
/**
 * 新版工作流（2026-12-04）：一个 run = 一个任务单元 + 模板定义的阶段序列。
 * 与旧的 `workflow` 组并存 —— 旧 run 只读留档，新 run 走这里。
 */
export const flowApi = RpcSchema.group({
    children: {
        start: RpcSchema.unary({
            input: {
                /**
                 * 归属容器 id（任务或项目）。
                 *
                 * 2026-12-06 从 `taskId` 改名（u149）：它本来就装「归属容器」，
                 * 项目发起的 run 也塞在这里 —— 叫 taskId 一直在骗人，
                 * 并且让 `flow_runs.task_id` 那个冗余列有了存在的错觉。
                 */
                ownerId: Id,
                /**
                 * 工作目录（可选）。给了就落 `room.data.dir`，`cwdOf` 第一优先级读它。
                 *
                 * 为什么需要：`task_id` 删掉后，工作流房定目录不能再反查任务 workspace
                 * （项目发起的 run 没有任务可查）。不给时 `cwdOf` 会按
                 * config.workDir → 项目 dir → 任务 workspace 依次兜底。
                 */
                dir: z.string().optional(),
                title: z.string().min(1),
                /** 用户发出去的原始文本（`/workflow/dev-review 输出pwd` 或按钮合成的文本）——
                 *  必须先落任务对话再处理，所以它随 start 一起进来 */
                speech: z.string().optional(),
                /** 用哪份 **spec** 起步（可编辑的流程定义；改它不影响在跑的 run，推送才生效） */
                specId: z.string().optional(),
                doc: z.string().optional(),
                acceptance: z.array(z.string()).optional(),
            },
            output: Any,
        }),
        list: RpcSchema.unary({ input: { taskId: Id }, output: Any }),
        status: RpcSchema.unary({ input: { runId: Id }, output: Any }),
        advance: RpcSchema.unary({ input: { runId: Id }, output: Any }),
        /*
         * ── 可编辑的流程定义 spec（2026-12-06 u150/u151）──
         *
         * spec 改了**不影响任何已在跑的 run**（run 用启动快照推进）——
         * 用户原话：「快照的目的是给调测 flow 留出空间，不要改一下、改错了，影响现有流程」。
         * 让别的 run 用上新定义是另一个动作（u152 的「推送」），不是保存就生效。
         */
        specList: RpcSchema.unary({ input: {}, output: Any }),
        specGet: RpcSchema.unary({ input: { specId: z.string().min(1) }, output: Any }),
        specSave: RpcSchema.unary({
            input: {
                specId: z.string().regex(/^[a-z][a-z0-9_-]{0,23}$/, 'id 只能小写字母开头，限 a-z 0-9 _ -（≤24 字）'),
                name: z.string().min(1),
                /** 阶段序列；合法性由服务端 validateStages 统一判（空 / 重复 id / bot 无 instruction…） */
                stages: z.array(z.unknown()),
            },
            output: Any,
        }),
        specDrop: RpcSchema.unary({ input: { specId: z.string().min(1) }, output: Any }),
        /**
         * 把一份 spec **推给**这条 run：替换它的阶段快照并按新定义重新定位当前阶段。
         *
         * 为什么单独一个动作：改 spec 只改库、不影响在跑的 run（快照隔离是调测空间）；
         * 「推」才是让某条 run 换定义的那一下。用户 2026-12-06 定。
         *
         * 当前阶段在新定义里被删 → 退回它的前一个阶段并**重跑**（无条件，不看是否 passed）。
         */
        specPush: RpcSchema.unary({
            input: { runId: z.string().min(1), specId: z.string().min(1) },
            output: Any,
        }),
        back: RpcSchema.unary({
            input: { runId: Id, stageId: z.string().min(1), reason: z.string().optional() },
            output: Any,
        }),
        cancel: RpcSchema.unary({ input: { runId: Id }, output: Any }),
        pause: RpcSchema.unary({ input: { runId: Id }, output: Any }),
        retry: RpcSchema.unary({ input: { runId: Id }, output: Any }),
        setGear: RpcSchema.unary({ input: { runId: Id, gear: z.enum(['auto', 'manual']) }, output: Any }),
        setDoc: RpcSchema.unary({ input: { runId: Id, doc: z.string() }, output: Any }),
        /**
         * 改这次运行的短标题（2026-12-06 用户：「可以像任务标题一样双击修改」）。
         *
         * 真源是 `flow_runs.title`；`room.data.title` 是它的投影，因此**不能**走 `rooms.update`
         * （那条路只改 room.data，下一次 `syncRoom` 就盖回去了）。
         */
        rename: RpcSchema.unary({ input: { runId: Id, title: z.string().min(1) }, output: Any }),
        toggleAcceptance: RpcSchema.unary({
            input: { runId: Id, itemId: z.string().min(1), field: z.enum(['botDone', 'humanDone']) },
            output: Any,
        }),
        addAcceptance: RpcSchema.unary({ input: { runId: Id, text: z.string().min(1) }, output: Any }),
        removeAcceptance: RpcSchema.unary({ input: { runId: Id, itemId: z.string().min(1) }, output: Any }),
        exportDoc: RpcSchema.unary({ input: { runId: Id }, output: Any }),
    },
});

/**
 * 房间里的 bot（2026-12-09）。
 *
 * 名字从 `botProfiles` 改过来：`bot_profiles`（出生模板）已删，这里只剩「bot 在房间里的
 * 状态」——名字跟着概念一起换，免得后来人以为还有模板表。
 *
 * 原来的 `list` / `create` / `update` / `remove` / `config` 随模板一起消失：
 * 一个任务 / 项目 / 阶段**自动**有它自己的 bot（`ensureBot`），不需要人建。
 */
export const botsApi = RpcSchema.group({
    children: {
        /**
         * 每个席位一行状态（`BotRow`）：在跑 / 等你回答 / 上一轮出错 / 空闲。
         *
         * 一行 = **房间 × bot**（一个房间一个 bot）。二级浮层与三级全量表读同一份 ——
         * 不在前端各算一遍，否则「弹层说有 3 个、表格说有 4 个」必然出现。
         */
        rows: RpcSchema.unary({ input: {}, output: Any }),
        /**
         * 全部 bot 的**身份**（id / 名字 / 颜色 / 人格 / 模型）。
         *
         * 2026-12-09：以前这些字段从「角色表 + 出生模板」派生，模板删掉后后端现算
         * （`bot-identities.ts`，名字从依附对象来），所以必须由服务端给 —— 前端算不出来。
         */
        list: RpcSchema.unary({ input: {}, output: Any }),
        /** 给某个 bot 设模型（这一行就是它的全部配置，没有模板可继承） */
        setModel: RpcSchema.unary({
            input: {
                botId: Id,
                modelKey: z.string().nullable(),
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
        retry: RpcSchema.unary({
            input: {
                targets: z
                    .array(z.object({ roomId: Id, botId: Id }))
                    .min(1)
                    .describe('要「继续」的 (房间, bot) 列表；已在跑的跳过'),
            },
            output: Any,
        }),
    },
});

export const chatApi = RpcSchema.group({
    children: {
        /** 列表 + 侧栏投影（hasDraft / pendingAsks / lastActivityAt / unread / broken / failed） */
        list: RpcSchema.unary({ input: {}, output: Any }),
        /**
         * 以**指定 bot** 的身份往房间里发一条 —— 跨 bot 通信的唯一入口。
         *
         * `author` **没有默认值**：不给就报错。谁说的话必须由调用方显式写清楚，
         * 绝不能悄悄变成「人说的」（2026-11-29 用户裁）。
         */
        post: RpcSchema.unary({
            input: {
                id: Id.describe('房间 id'),
                text: z.string().min(1).describe('消息正文（纯文本，不可空）'),
                author: Id.describe('以哪个 bot 身份发 —— 跨 bot 通信必填，不会默认成人说的'),
            },
            output: Any,
        }),
        /*
         * `create` / `update` / `remove` **已移到 `tasks.*` / `projects.*`**（2026-12-11，u248）：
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
        markRead: RpcSchema.unary({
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
        history: RpcSchema.unary({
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
        wait: RpcSchema.unary({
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
         * 发一条消息（受理即返；事件从 /rpc 的 room 流进来）。
         *
         * `text` 允许为空**仅当带了附件**（只贴一张图、一个字不打是最常见的用法）——
         * 这条判据在服务端（handler）和后端 room.say 两处都验：zod 只能看到「空串」，
         * 看不出「有没有附件能顶上」。
         */
        chat: RpcSchema.unary({
            input: {
                id: Id.describe('房间 id'),
                text: z.string().describe('消息正文（可空，仅当带附件）'),
                attachments: Attachments.describe('附件 ref 数组（最多 8 个；先用 attachment.put 拿到 ref）'),
            },
            output: Any,
        }),
        cancel: RpcSchema.unary({
            input: {
                id: Id.describe('房间 id'),
                botId: z.string().optional().describe('中止哪个 bot 的轮次（缺省 = 这个房间的主应答席）'),
            },
            output: Any,
        }),
        sessions: RpcSchema.unary({ input: { id: Id.describe('房间 id') }, output: Any }),
        /**
         * 发起一次压缩：**只发消息、不跑压缩**（受理即返）。
         *
         * 房间落一条「要开始压缩了」的普通消息（含给 bot 的指令原文 + keepTurns），
         * 按 job 同一条投递路把 bot 叫醒；压缩本身是 bot 接下来那一轮里调 compress
         * 工具完成的（摘要它自己写）。`keepTurns` = 面板上的「保留最近几轮」。
         */
        compact: RpcSchema.unary({
            input: {
                id: Id.describe('房间 id'),
                botId: Id.describe('压哪个 bot 的会话'),
                keepTurns: z.number().int().min(0).optional().describe('保留最近几轮（缺省 = 全局常量）'),
                summarize: z
                    .boolean()
                    .optional()
                    .describe('是否生成摘要（缺省 true）；false = 只折叠，省掉总结那次 LLM 调用'),
            },
            output: Any,
        }),
        /**
         * 压缩成本预估（只读，不产生任何副作用）：面板在点压缩前显示「这次大概花多少」。
         *
         * 返回 `CompactEstimate`：折叠区 / 保留区的 tokens 与两笔摘要成本（命中缓存 / 全价），
         * 外加「下个请求 ≈ 保留区 + 摘要」。口径与真压缩同源（同一份估算 + 同一份价目）。
         */
        compactEstimate: RpcSchema.unary({
            input: {
                id: Id.describe('房间 id'),
                botId: Id.describe('压哪个 bot 的会话'),
                keepTurns: z.number().int().min(0).optional().describe('保留最近几轮（缺省 = 全局常量）'),
                summarize: z.boolean().optional().describe('是否生成摘要（缺省 true）'),
            },
            output: Any,
        }),
    },
});

export const asksApi = RpcSchema.group({
    children: {
        list: RpcSchema.unary({ input: { id: Id.describe('房间 id') }, output: Any }),
        answer: RpcSchema.unary({
            input: {
                id: Id.describe('房间 id'),
                askId: Id.describe('提问 id（asks.list 里拿）'),
                answer: Any.describe('答案（选项值 / 表单字段值）'),
            },
            output: Any,
        }),
        cancel: RpcSchema.unary({
            input: { id: Id.describe('房间 id'), askId: Id.describe('要撤的提问 id') },
            output: Any,
        }),
    },
});

export const draftsApi = RpcSchema.group({
    children: {
        list: RpcSchema.unary({ input: { owner: Id.describe('草稿归属（通常是房间 id）') }, output: Any }),
        put: RpcSchema.unary({
            input: {
                owner: Id.describe('草稿归属（通常是房间 id）'),
                field: Id.describe('哪个输入框（如 chat）'),
                value: Any.describe('输入框内容'),
            },
            output: Any,
        }),
        remove: RpcSchema.unary({
            input: { owner: Id.describe('草稿归属'), field: Id.describe('哪个输入框') },
            output: Any,
        }),
    },
});

export const journalApi = RpcSchema.group({
    children: {
        list: RpcSchema.unary({
            input: {
                id: Id.describe('房间 id'),
                limit: z.number().int().positive().optional().describe('只取最近多少条'),
            },
            output: Any,
        }),
    },
});

/**
 * 工作流（2026-12-01）：从目标启动一次运行、查实例与当前位置。
 *
 * 只有三个口：启动（从目标出发，宿主建 room 并发出第一句）、列表（导航子节点用）、
 * 当前状态（界面顶部顺序条用）。类结论/推进不在这里开口 —— 它由 `turn.end` 自动触发，
 * 人不需要也不应该手动推一步。
 */
export const workflowApi = RpcSchema.group({
    children: {
        /**
         * 起一次运行。输入是**一段话语**（`/workflow/<模板> 给这三个文档写摘要`）；
         * `goalId` 仍可传（兼容从目标启动），与目标解耦后不再是必填。
         */
        start: RpcSchema.unary({
            input: {
                taskId: Id,
                goalId: Id.optional(),
                speech: z.string().min(1).optional(),
                /** 短标题（工作流列表展示用）；不传 = 从 speech / 第一条工作项截 */
                title: z.string().min(1).optional(),
                /** 显式给的工作项（优先于 speech 拆行；2026-12-04 起多工作项的唯一入口） */
                units: z.array(z.string().min(1)).optional(),
                templateId: Id.optional(),
                originRoomId: Id.optional(),
            },
            output: Any,
        }),
        list: RpcSchema.unary({ input: { taskId: Id }, output: Any }),
        status: RpcSchema.unary({ input: { runId: Id }, output: Any }),
        /** 运行中暂停（不打断当前轮，本轮结束即停） */
        pause: RpcSchema.unary({ input: { runId: Id }, output: Any }),
        /** 暂停后继续：轮次归零 + 给当前步的 bot 重发提示词 */
        continue: RpcSchema.unary({ input: { runId: Id }, output: Any }),
        /** 停止：置 aborted，保留已有记录（与控制 view 的「停止」按钮对应） */
        stop: RpcSchema.unary({ input: { runId: Id }, output: Any }),
        /*
         * 旧模型（工作项 blocked / waiting / 逐条审批）的四个方法已删（2026-12-05）：
         * `resolveBlocked` / `accept` / `approveBatch` / `approve`。
         *
         * 新版 flow 里它们没有对应概念 —— 一个 run 只有一个单元、推进由
         * `flow.advance / back / retry / cancel` 表达，人阶段就是「等人点下一步」。
         * 留着壳子只会让下一个接线的人又把它们接回早就删掉的旧表（迁移 051）。
         */
        templates: RpcSchema.unary({ input: {}, output: Any }),
    },
});

/**
 * 任务的需求账本树（要做成哪些东西）。**只读**：writer 只有 agent 的 `unit_*` 工具，
 * 界面是旁观窗口。
 */
export const unitsApi = RpcSchema.group({
    children: {
        /**
         * **当前工作包**（2026-12-12 用户定：批次升级成独立实体，用法见
         * `.diy/knowledge/rule/units.md`）。
         *
         * 形状为什么这么小：一个任务**同时只有一批**（`status='active'`，唯一索引兜底），
         * 所以没有排队 / 优先级 / 多批并行这些面。批级的 plan / todos / accept / invariant /
         * git 只落在这里一份 —— unit 只回答「要什么」。
         */
        batch: RpcSchema.group({
            children: {
                /** 这个任务的批（含已关的，按开批时间正序）；界面日常只看 active 那条 */
                list: RpcSchema.unary({ input: { id: Id.describe('任务房间 id') }, output: Any }),
                /**
                 * 开批 / 改批：不传 `batchId` = 开新的一批（发下一个批号）；传了 = 改已有的。
                 * 同一任务已有别的 active 批会被拒（先收批/关掉它）。
                 */
                save: RpcSchema.unary({
                    input: {
                        id: Id.describe('任务房间 id'),
                        batchId: z.string().optional().describe('要改的批号；不给 = 开新的一批'),
                        title: z.string().optional().describe('这批的一句话'),
                        requirements: z
                            .array(Id)
                            .optional()
                            .describe('这批是哪几条 unit（有序 = 做的顺序；整列替换）'),
                        plan: z.string().optional().describe('这几条怎么做（整批一份）'),
                        todos: z
                            .array(
                                z.object({
                                    id: z.string().optional(),
                                    text: z.string().min(1),
                                    done: z.boolean().optional(),
                                    note: z.string().optional(),
                                }),
                            )
                            .optional()
                            .describe('整批统一的勾（整列替换）'),
                        accept: z.string().optional().describe('一次把这几条都验掉的那段操作'),
                        invariant: z.string().optional().describe('跨条硬约束'),
                        git: z
                            .object({
                                worktree: z.string().optional(),
                                branch: z.string().optional(),
                                pr: z.string().optional(),
                            })
                            .optional()
                            .describe('这批活落在哪个 git 现场（缺省的部分沿用旧值）'),
                    },
                    output: Any,
                }),
                /**
                 * 人写一条批注：**只挂在批次上、永远对整批**（2026-12-13 用户裁）。
                 * 未收掉的批注会挡住收批。
                 */
                annotate: RpcSchema.unary({
                    input: {
                        id: Id.describe('任务房间 id'),
                        text: z.string().min(1).describe('哪里不行（一句话，bot 下一轮读得到）'),
                        batchId: z.string().optional().describe('哪一批；不给 = 当前批'),
                    },
                    output: Any,
                }),
                /** 人收掉一条批注：`check → done`（bot 只能盖章，收掉必须是人） */
                resolveNote: RpcSchema.unary({
                    input: {
                        id: Id.describe('任务房间 id'),
                        noteId: Id.describe('批注 id（`n1` / `n2`…）'),
                        batchId: z.string().optional().describe('哪一批；不给 = 当前批'),
                    },
                    output: Any,
                }),
                /** 踢出：把一条从这批移走（那条回待选池，自己没被关） */
                remove: RpcSchema.unary({
                    input: {
                        id: Id.describe('任务房间 id'),
                        batchId: z.string().optional().describe('哪一批；不给 = 当前批'),
                        unit: Id.describe('要踢出的条目 id'),
                    },
                    output: Any,
                }),
                /** 放弃这批（条目回池、不关）：与「收批」是两件事 */
                close: RpcSchema.unary({
                    input: { id: Id.describe('任务房间 id'), batchId: z.string().optional() },
                    output: Any,
                }),
            },
        }),
        list: RpcSchema.unary({ input: { id: Id.describe('任务房间 id') }, output: Any }),
        /**
         * 一条需求的全貌：需求本身 + 它的步骤 + 挂在它上面的决策与其它日志。
         *
         * 为什么单开一个方法而不是 list 一次给全：步骤与决策只在**点开某条需求**时要，
         * 「目标」页首屏只需要需求层（12 个任务 125 条，一次全给等于每 5 秒轮询几百条详情）。
         */
        get: RpcSchema.unary({
            input: { id: Id.describe('任务房间 id'), unit: Id.describe('条目 id') },
            output: Any,
        }),
        /**
         * 模型实际读到的那段文本（`units` 节的 YAML）。
         *
         * 为什么要开这个口子：界面能画树、能画图，但「模型到底读到了什么」此前只能靠 demo 推断。
         * 文本由 `unitsContextValue()` 生成、`toYaml()` 落字 —— 与上下文注入同一份代码，
         * 所以这里显示的不是「另一种表达」，就是原文。
         */
        text: RpcSchema.unary({ input: { id: Id.describe('任务房间 id') }, output: Any }),
        /**
         * 库里那几行**原样**：`task_units` + `task_batches`（含已关闭的批）。
         *
         * 与 `text` 分开：`text` 是装配产物（模型读的 YAML），这个是存储本身 ——
         * 人要看「到底存了什么」时不该只能看到为界面 / 模型拼出来的那份。
         */
        storage: RpcSchema.unary({ input: { id: Id.describe('任务房间 id') }, output: Any }),
        /**
         * 产物清单（2026-11-28）：lab 地址 / 阶段文档 / PR / 截图。
         *
         * 为什么挂在账本下面而不是「消息里翻」：产物要能按名字找、要知道它还活着没 ——
         * 实测人反复问「链接呢」就是因为它们只活在聊天流水里。`unit` 给了就只要挂在它名下的
         * 加房间级的（整个任务共用的那些）。
         */
        artifacts: RpcSchema.unary({
            input: {
                id: Id.describe('任务房间 id'),
                unit: z.string().optional().describe('只看挂在某条需求下的（不给 = 全房间的）'),
            },
            output: Any,
        }),
        /**
         * 人写一条批注（「不满意，哪里不行」）—— 条目回 `open`，批注挂在上面等人复查。
         *
         * 与 `todos` 分开：todo 只有 bot 写，批注只有人写；bot 只能盖「我改完了」，收必须是人。
         */
        /**
         * 人改需求正文（2026-12-10 用户裁：「需求变为可以人工修改」）。
         *
         * 只动 `requirement` 一格：todo 勾 / 状态 / 计划一概不碰 —— 人改口径不该顺手把进度也改了。
         */
        setRequirement: RpcSchema.unary({
            input: {
                id: Id.describe('任务房间 id'),
                unit: Id.describe('条目 id'),
                requirement: z.string().describe('新的需求正文（多行原样存；空串会被拒）'),
            },
            output: Any,
        }),
        /**
         * **批量验收**：把这条的所有验收一次勾上（2026-12-09 用户裁「降人的门槛」）。
         *
         * 为什么要有它：逐条勾一张卡要 3~5 次点击，实测 877 条验收人勾过 0 条。
         * 勾满即视为「我看着都过了」—— 顺手把条目关掉（关闭权在人，这一点等于人亲手关）。
         */
        accept: RpcSchema.unary({
            input: { id: Id.describe('任务房间 id'), unit: Id.describe('条目 id') },
            output: Any,
        }),
        /**
         * **收批**（2026-12-12 用户定：批次是独立实体，收批按**批号**）：
         * 这批的 todo 已全勾 → requirements 里还 open 的一次全关掉，然后这批变 `closed`。
         *
         * 没勾完就报错（不替 bot 勾 todo：那是「谁干的活」的证据）。关闭权仍在人 ——
         * 触发它的仍是人这一下点击；它只是把「点 N 次完成」变成「点 1 次」。
         */
        acceptBatch: RpcSchema.unary({
            input: {
                id: Id.describe('任务房间 id'),
                batch: z.string().optional().describe('批号；不给 = 当前批'),
            },
            output: Any,
        }),
        /**
         * 人自己关闭 / 重开一条（2026-12-09 用户裁：「关闭权在人」）。
         *
         * 为什么人这一侧不走 `unit_update` 的那道查验收的闸：验收没通过而人还是要关，
         * 语义就是**取消**（用户原话：「关闭没有完成的任务本质应该就是取消了」）——
         * 所以不另设 cancelled 状态，人点关闭即收口，留 `unit.closed` 事件可查是谁关的。
         */
        close: RpcSchema.unary({
            input: {
                id: Id.describe('任务房间 id'),
                unit: Id.describe('条目 id'),
                closed: z.boolean().default(true).describe('true = 关闭；false = 重开'),
            },
            output: Any,
        }),
    },
});

export const linksApi = RpcSchema.group({
    children: {
        list: RpcSchema.unary({ input: { id: Id.describe('记录 id') }, output: Any }),
        add: RpcSchema.unary({
            input: {
                id: Id.describe('源记录 id'),
                to: Id.describe('目标记录 id'),
                kind: z.string().optional().describe('引用类型（如 artifact / doc）'),
            },
            output: Any,
        }),
        remove: RpcSchema.unary({
            input: { id: Id.describe('源记录 id'), to: Id.describe('目标记录 id'), kind: Id.describe('引用类型') },
            output: Any,
        }),
    },
});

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
 * 压缩策略的运行配置（2026-12-09 用户：自动压缩没法测）。
 *
 * 只放一个数：**自动压缩的触发线**（token）。缺省由窗口推算（窗口 − max(10%, 16k)），
 * 设一个小值（比如 2000）就能几轮内看见自动压缩真的跑起来 —— 这是给「验证」用的旋钮，
 * 不是日常要调的策略。
 */
export const compactApi = RpcSchema.group({
    children: {
        get: RpcSchema.unary({ input: {}, output: Any }),
        save: RpcSchema.unary({
            input: {
                triggerTokens: z
                    .number()
                    .int()
                    .positive()
                    .nullable()
                    .describe('自动压缩的触发线（token）；null = 恢复缺省（按窗口推算）'),
            },
            output: Any,
        }),
    },
});

export const recoveryApi = RpcSchema.group({
    children: {
        /**
         * 可恢复清单：每个「还有活在排队」的房间 + 每条还 `running` 的工作流。
         *
         * 只读（不构造 actor、不发指令）—— 判据全在库里，所以拿生产库副本起来也安全。
         */
        list: RpcSchema.unary({ input: {}, output: Any }),
        /**
         * 恢复选中的那几条。
         *
         * `rooms` / `runs` 分开传：房间里恢复的是「未投递消息」，工作流里恢复的是
         * 「把 run 接着推下去」—— 两件事的后果不同（后者会真发指令让 bot 干活），
         * 合成一个 id 列表就没法只挑其中一类。
         */
        run: RpcSchema.unary({
            input: {
                rooms: z.array(Id).optional().describe('要续跑未投递消息的房间 id'),
                runs: z.array(Id).optional().describe('要接着推的工作流 run id'),
            },
            output: Any,
        }),
    },
});

/**
 * 模型目录：真源是 `model.yaml`（`~/.diy/model.yaml` → `@diy-agent/model-catalog`）。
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

/**
 * 用量花费（看板与 `diy2 usage` 命令共用同一份数）。
 *
 * 只读 `turn_settlements.cost`（金额在写库时按当时价算好了），**不重新计价** ——
 * 否则看板与结算行会变成两份口径。`groupBy` 的四维：天（本地时区）/ 模型 / 房间 / bot。
 */
export const usageApi = RpcSchema.group({
    children: {
        summary: RpcSchema.unary({
            input: {
                from: z.number().int().nonnegative().optional().describe('起始时间戳（毫秒，含）'),
                to: z.number().int().nonnegative().optional().describe('结束时间戳（毫秒，含）'),
                groupBy: z.enum(['day', 'model', 'room', 'bot']).default('day').describe('按什么维度聚合'),
                roomId: z.string().optional().describe('只看这一个房间（按 bot 聚合时用它收窄到某个 run）'),
            },
            output: Any,
        }),
    },
});

export const modelsApi = RpcSchema.group({
    children: {
        list: RpcSchema.unary({ input: {}, output: Any }),
        /**
         * 配置页的整页快照（含目录里**还没接**的 provider）。
         *
         * 与 `list` 不合成一条：`list` 只要「现在能选什么」，回包小、每次都要拉；
         * 这里要「目录里还有什么、哪些被关掉了」，只在打开配置页 / 写完时拉。
         */
        config: RpcSchema.unary({ input: {}, output: Any }),
        /** 手动拉一次 models.dev 目录快照；回包是带 refresh 结果的整页配置 */
        refreshSnapshot: RpcSchema.unary({ input: {}, output: Any }),
        // 写方法的回包一律是**重算后的整页快照**（`saveAccount` 多一个 `{ saved }`）：
        // 界面不必自己拼第二份状态，也就不会出现「服务端改了、界面还是老的」。
        saveProvider: RpcSchema.unary({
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
        removeProvider: RpcSchema.unary({ input: { providerId: Id.describe('要删的 provider 路由名') }, output: Any }),
        /** `value` 是唯一会流进来的 key；回包只有 `chars` */
        saveAccount: RpcSchema.unary({
            input: {
                providerId: Id.describe('provider 路由名'),
                name: z.string().min(1).describe('账号名（给人看的）'),
                value: z.string().min(1).describe('API key（永不回传给客户端）'),
                /** 配置里还没有这家时先建段（界面的「连接」） */
                kind: z.enum(['std', 'custom']).optional().describe('配置里还没这家时先建段'),
            },
            output: Any,
        }),
        renameAccount: RpcSchema.unary({
            input: {
                providerId: Id.describe('provider 路由名'),
                from: z.string().min(1).describe('现账号名'),
                to: z.string().min(1).describe('新账号名'),
            },
            output: Any,
        }),
        removeAccount: RpcSchema.unary({
            input: { providerId: Id.describe('provider 路由名'), name: z.string().min(1).describe('要删的账号名') },
            output: Any,
        }),
        /** `null` = 清掉 `defaultModel`（回落到「没设」，界面不猜一个） */
        saveDefaultModel: RpcSchema.unary({
            input: { modelKey: z.string().nullable().describe('默认模型 key（null = 清掉，回落「没设」）') },
            output: Any,
        }),
        /** `null` = 清掉 `visionModel`（回落到「当前模型 image-capable 才用」） */
        saveVisionModel: RpcSchema.unary({
            input: { modelKey: z.string().nullable().describe('视觉模型 key（null = 清掉）') },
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
export const jobsApi = RpcSchema.group({
    children: {
        /** 全部 run（活着的在前），带时长 / 命令 / 归属 */
        list: RpcSchema.unary({ input: {}, output: Any }),
        /** 按进程组停止（只有运行中的才可停；返回是否真的发了信号） */
        kill: RpcSchema.unary({ input: { id: Id.describe('作业 run id') }, output: Any }),
        /**
         * 一条 run 的输出尾巴（与 `job output` 同一个 `tailOf`）。
         *
         * 界面「明细」里的那段输出用：列表行只够写「跑了多久、退出码几」，
         * 「它到底说了什么」必须能翻 —— 否则出事时人还得回头求 agent 去调工具。
         */
        tail: RpcSchema.unary({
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
export const attachmentApi = RpcSchema.group({
    children: {
        /** 粘贴 / 拖拽进来的字节 → 落 blobs → 返回 ref（mime 由服务端嗅探，不听声明） */
        put: RpcSchema.unary({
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
        get: RpcSchema.unary({
            input: { ref: AttachmentRefInput.describe('附件 ref（attachment.put 的返回值原样传回）') },
            output: Any,
        }),
    },
});

/**
 * 每个方法「什么时候用」—— `apiHelp()` 的说明来源。
 *
 * 为什么不写在各处 `RpcSchema.unary({ desc })`：38 条并排才看得出「名字是不是撞车了」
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
    // —— 房间 ——
    'chat.list': '侧栏要的一切：名字 / 未读 / 在跑 / 等回答 / 坏没坏 / 最后活动时间',
    'chat.post': '以指定 bot 身份往房间发一条（author 必传，跨 bot 通信）',
    'chat.markRead': '告诉服务端「我看到第几条了」；只前进不后退',
    // —— 角色（原 bot）——
    'bots.rows': '每个席位一行状态：在跑 / 等回答 / 上一轮出错 / 空闲',
    'bots.setModel': '给某个 bot 设模型（这一行就是它的全部配置）',
    'botProfiles.setBotModel': '给单个 bot 实例设模型覆盖（null = 回到继承）',
    'botProfiles.create': '造一个角色（= 那类房间里多一个席位）',
    'botProfiles.update': '改角色的名字 / 颜色 / 人格 / 模型 / 默认应答',
    'botProfiles.remove': '删角色（每类至少留一个）',
    'botProfiles.retry': '给选中的 (房间, bot) 各发一条「继续」；已在跑的跳过',
    'botProfiles.config.list': '每类角色共享的默认配置（模型 / 推理强度）',
    'botProfiles.config.set': '改某类角色的默认模型 / 推理强度（null = 清掉，回落没设）',
    // —— 对话 ——
    'chat.history': '打开房间的三件套：条目 / 投递 / 待答提问；limit 控返回条数',
    'chat.wait': '等新条目（长轮询）。想在代码里「盯」一件事就用它，别 sleep 轮询',
    'chat.chat': '发一条消息（受理即返，事件从 room 流回来）；text 可空仅当带附件',
    'chat.cancel': '中止某轮（botId 指定谁）；队列里没被处理的一律标「已取消」',
    'chat.sessions': '房间内每个 bot 的会话摘要（轮次 / 用量 / 压缩状态）',
    'chat.compact':
        '发起压缩：只发消息叫醒 bot（压缩由它那一轮自己调工具完成），keepTurns 控保留几轮、summarize 控是否写摘要',
    'chat.compactEstimate': '压缩成本预估：两笔摘要成本（有缓存/无缓存）+ 下个请求规模',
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
    'units.list': '任务账本树（哪些做完、哪些现在能做）',
    'units.get': '一条需求的全貌：本身 + 步骤 + 挂在上面的决策与日志',
    'units.text': '账本的纯文本渲染（进提示词用）',
    'units.storage': '库里那几行原样（task_units / task_batches），给人核对存储用',
    'units.setRequirement': '人改需求正文（只动 requirement 一格）',
    'units.batch.annotate': '人写一条批注（针对整批）：没收掉会挡住收批',
    'units.batch.resolveNote': '人收掉一条批注（复查通过）',
    'units.accept': '完成：人验收并收口（todo 只有一个 bot 的勾，人点一次就够）',
    'units.acceptBatch': '收批：todo 全勾的这一批，把里面还 open 的条目一次关掉（没勾完会被拒）',
    'units.batch.list': '这个任务的批（含已关）；日常只用 active 那条（一个任务同时只有一批）',
    'units.batch.save': '开批 / 改批：这批是哪几条、怎么做、统一的勾、验收场景、worktree 与 PR',
    'units.batch.remove': '踢出：把一条从这批移走（那条回待选池，自己没被关）',
    'units.batch.close': '放弃这批（条目回池、不关）——与「收批」是两件事',
    'units.close': '人自己关闭 / 重开一条（关掉未完成的条目 = 取消）',
    'units.artifacts': '账本的产物清单（lab 地址 / 阶段文档 / PR / 截图）',
    // —— 引用 ——
    'links.list': '一条记录的引用关系',
    'links.add': '加一条引用',
    'links.remove': '删一条引用',
    // —— 作业 ——
    'flow.start': '启动一次新版工作流（单单元 + 阶段序列）',
    'flow.list': '某个任务下的新版工作流运行',
    'flow.status': '一次运行的完整快照（阶段 / 需求文档 / 验收项 / 执行记录）',
    'flow.advance': '人点「下一步」：当前阶段通过，进下一段',
    'flow.back': '打回到之前的某个阶段（带原因）',
    'flow.cancel': '取消这次运行',
    'flow.pause': '暂停（这一轮跑完后不再推进）',
    'flow.resume': '从暂停继续',
    'flow.retry': '重试当前阶段（把失败的执行记录重开一次）',
    'flow.setDoc': '改需求文档正文（markdown）',
    'flow.rename': '改这次运行的短标题（侧栏 / 面包屑读它）',
    'flow.toggleAcceptance': '勾选验收项的 bot 完成 / 人验收',
    'flow.addAcceptance': '加一条验收项',
    'flow.removeAcceptance': '删一条验收项',
    'flow.exportDoc': '导出需求文档 + 验收清单（markdown）',
    'jobs.list': '后台作业账本（在跑 / 已结束）',
    'jobs.tail': '取某个作业的输出尾部',
    'jobs.kill': '停掉某个作业（整组）',
    'recovery.list': '启动时可恢复的清单（还有活在排队的房间 + 还 running 的工作流）',
    'recovery.run': '恢复选中的房间 / 工作流',
    // —— 其它 ——
    'compact.get': '压缩运行配置（自动压缩的触发线）',
    'compact.save': '改压缩运行配置（triggerTokens；null = 恢复缺省）',
    'models.list': '可选模型目录（按 provider 分组，带能力位）',
    'models.config': '配置页整页快照（含目录里还没接的 provider）',
    'models.saveProvider': '写 provider 段（端点 / 模型覆盖 / 白名单），回整页快照',
    'models.removeProvider': '删一个 provider 段，回整页快照',
    'models.saveAccount': '写一个账号的 key（value 只进不出），回整页快照',
    'models.renameAccount': '改账号名，回整页快照',
    'models.removeAccount': '删一个账号，回整页快照',
    'models.saveDefaultModel': '设 / 清默认模型（null = 清掉）',
    'models.saveVisionModel': '设 / 清全局视觉模型（null = 清掉）',
    'usage.summary': '用量花费聚合（按天 / 模型 / 房间 / bot；看板与 `diy2 usage` 同一份数）',
    'models.refreshSnapshot': '拉一次 models.dev 目录快照（ETag 条件请求，回整页配置）',
    // dev 专用（生产实例不绑；见 devApi 的注释）
    'dev.state': '当前注入剧本（生效中 / 命中次数 / 最近一次触发）',
    'dev.apply': '换注入剧本（`status=500` / `epipe` / `mid-stream-reset@5`；空数组 = 关掉）',
    'dev.off': '关掉注入，继续纯转发',
    'dev.presets': '面板上能点的预设（一条 = 一次 apply）',
    info: '这个实例是谁：端口 / 数据根 / 版本',
};

/**
 * dev 专用的故障注入（`diy2 dev` 才有；生产实例上这几个方法**不绑**）。
 *
 * 为什么要进协议层而不是各写一份：界面（设置页那块面板）与 CLI 说的是同一套动作，
 * 形状不一致就会出现「面板能点、命令不认」。但它们在**语义上只属于开发期** ——
 * 所以单独一个 group、名字带 `dev.`，生产入口不绑（调用会回 `Unknown method`），
 * 界面也只在 `import.meta.env.DEV` 下渲染那块面板。
 *
 * 真源仍是 `@diy-agent/test-llm` 的 `scenario.ts`（与自动测试共用一份故障语义，
 * 见 `apps/diy2/server/dev-chaos.ts` 的文件头）。
 */
export const devApi = RpcSchema.group({
    desc: 'dev 专用：模型请求的故障注入（造 429 / 断流 / 首包长尾，验重试与「重试中」）',
    children: {
        /** 当前剧本（生效中 / 命中次数 / 最近一次触发） */
        state: RpcSchema.unary({ input: {}, output: Any }),
        /** 换剧本：逗号写法与 CLI 同一套（`status=500` / `epipe` / `mid-stream-reset@5`） */
        apply: RpcSchema.unary({
            input: { faults: z.array(z.string()).describe('剧本行，空数组 = 关掉注入') },
            output: Any,
        }),
        /** 关掉注入（继续纯转发） */
        off: RpcSchema.unary({ input: {}, output: Any }),
        /** 面板上能点的预设（一条 = 一次 apply；文案与观察点由服务端给，界面不猜） */
        presets: RpcSchema.unary({ input: {}, output: Any }),
    },
});

/**
 * 受管外部服务（##63/#65）：Bugsink 这类「寿命比实例长」的后台进程。
 *
 * 为什么要有这组 RPC 而不只留 CLI：界面（设置页那张卡）要能启停与看日志，
 * 而它跑在浏览器里，拉不了命令行 —— 判据仍在 `apps/diy2/server/services.ts`（同一份）。
 *
 * 状态是**现算**的：`list` 每次都重新探端口与 pid，所以界面刷新 = 拿到真相，不靠推送。
 *
 * 回包形状用上面那份 `ServiceStatusSchema`，CLI（`diy2 service list`）取同一份 ——
 * 两边各写一份 zod 就会漂（##71 遗留）。
 */
/**
 * 受管服务的状态行（##71 遗留：CLI 与浏览器 RPC 共用这**一份** zod）。
 *
 * 为什么形状在协议包而不是能力包：两个消费方（`diy2.services.*` 与 `diy2 service list`）
 * 都从这里取；而且 `@diy-agent/protocol` 是纯契约（`types: []`、零 node），被 capability 包
 * 反过来 import 也不会把 node 代码拖进来 —— 反方向会把 `types: []` 的工程去啃
 * `node:child_process`，报一堆假的 TS2591。
 *
 * 字段清单与 `@diy-agent/service` 的 `ServiceStatus` 是否一致，由协议包的
 * `tests/service-schema.test.ts` 钉住（类型级，不必等界面少显示一列）。
 */
export const ServiceStateSchema = z.enum(['stopped', 'starting', 'running', 'failed', 'blocked']);

export const ServiceStatusSchema = z.object({
    name: z.string(),
    state: ServiceStateSchema,
    desc: z.string(),
    port: z.number().nullable(),
    pid: z.number().nullable(),
    owned: z.boolean(),
    since: z.string().nullable(),
    message: z.string().nullable(),
    logFile: z.string(),
    autoStart: z.boolean(),
    stopWithApp: z.boolean(),
    /** 人能点开的地址（登记没写就按端口推；没端口 = 空串） */
    url: z.string(),
    /** 「怎么用」原文（空串 = 登记没写，界面给兜底提示） */
    usage: z.string(),
    /** 服务自带的 DSN（空串 = 没有）；已由服务端自动注入前端 RUM，一般不用人填 */
    dsn: z.string(),
});

export const servicesApi = RpcSchema.group({
    desc: '受管外部服务：登记在看 / 启停 / 日志 / autoStart 开关（判据在 server/services.ts）',
    children: {
        list: RpcSchema.unary({ input: {}, output: z.object({ services: z.array(ServiceStatusSchema) }) }),
        start: RpcSchema.unary({
            input: { name: Id.describe('服务名（= <设备根>/services/<name>/ 的目录名）') },
            output: z.object({ service: ServiceStatusSchema }),
        }),
        stop: RpcSchema.unary({
            input: {
                name: Id.describe('服务名'),
                force: z.boolean().optional().describe('连「不是本应用起的」那个也停（默认拒绝）'),
            },
            output: z.object({ service: ServiceStatusSchema }),
        }),
        restart: RpcSchema.unary({
            input: {
                name: Id.describe('服务名'),
                force: z
                    .boolean()
                    .optional()
                    .describe('连「端口上别人的进程」一起强杀（默认拒绝；与 CLI 的 --force 同一套行为）'),
            },
            output: z.object({ service: ServiceStatusSchema }),
        }),
        logs: RpcSchema.unary({
            input: {
                name: Id.describe('服务名'),
                lines: z.number().int().positive().optional().describe('取最后几行（缺省 40）'),
            },
            /** 不返回 `service`：调它的人要的是日志正文；状态另有 `list` */
            output: z.object({ name: z.string(), logFile: z.string(), text: z.string() }),
        }),
        /** 改登记里的开关（写回 service.json；autoStart 下一次启动才生效，界面要说清） */
        config: RpcSchema.unary({
            input: {
                name: Id.describe('服务名'),
                autoStart: z.boolean().optional().describe('随实例启动自动拉起'),
                stopWithApp: z.boolean().optional().describe('实例退出时一起停'),
            },
            output: z.object({ service: ServiceStatusSchema }),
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
export const tracesApi = RpcSchema.group({
    desc: '读调用链与正文仓：某一轮发了什么 / 某步原文 / 按房间找轮次 / 字节曲线 / 最近的 span',
    children: {
        turn: RpcSchema.unary({
            input: {
                turnId: z.string().optional().describe('轮次 id（turn-xxxx）；与 roomId 二选一'),
                roomId: z.string().optional().describe('房间 id（只给房间时取它最近一轮）'),
                latest: z.boolean().optional().describe('配合 roomId：只取最近一轮（缺省 true）'),
                seq: z.number().optional().describe('只取这一步的 system 全文（其余步只给 sha/字节）'),
                sinceSeq: z.number().optional().describe('从第几步起（长轮次只看后半段）'),
                limit: z.number().optional().describe('最多几步（取最后 N 步）'),
            },
            output: Any,
        }),
        step: RpcSchema.unary({
            input: {
                turnId: z.string().describe('轮次 id'),
                seq: z.number().describe('第几次请求（1 起）'),
            },
            output: Any,
        }),
        turns: RpcSchema.unary({
            input: {
                roomId: z.string().describe('房间 id'),
                limit: z.number().optional().describe('最多几轮（缺省 20）'),
            },
            output: Any,
        }),
        series: RpcSchema.unary({
            input: {
                roomId: z.string().describe('房间 id'),
                limit: z.number().optional().describe('最多几轮（缺省 20）'),
            },
            output: Any,
        }),
        recent: RpcSchema.unary({
            input: {
                roomId: z.string().optional().describe('只看这个房间（缺省 = 内存环里全部）'),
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
 * diy 内置 / 全局 `~/.agents/skills` 三源，项目那层还随任务目录变）。同一个实例里
 * 不同房间的 cwd 不同，清单就不同 —— 前端不能自己拼。
 *
 * 只回清单（名字 / 一句说明 / 来源），正文不进这条路径：要正文的是模型那个 `skill` 工具。
 */
export const skillsApi = RpcSchema.group({
    desc: '技能清单（三源：项目 .agents/skills / diy 内置 / 全局 ~/.agents/skills）',
    children: {
        list: RpcSchema.unary({
            input: {
                roomId: Id.optional().describe('按这个房间的 cwd 取清单；不给 = 进程工作目录'),
            },
            output: Any,
        }),
    },
});

export const diy2Api = RpcSchema.group({
    desc: 'diy2 的全部浏览器 API（命令走 unary，房间事件走 /rpc 的 room 流）',
    children: {
        info: RpcSchema.unary({ input: {}, output: Any }),
        tasks: tasksApi,
        projects: projectsApi,
        bots: botsApi,
        chat: chatApi,
        asks: asksApi,
        drafts: draftsApi,
        journal: journalApi,
        models: modelsApi,
        compact: compactApi,
        usage: usageApi,
        units: unitsApi,
        workflow: workflowApi,
        skills: skillsApi,
        flow: flowApi,
        links: linksApi,
        jobs: jobsApi,
        recovery: recoveryApi,
        attachment: attachmentApi,
        dev: devApi,
        services: servicesApi,
        traces: tracesApi,
    },
});
