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

import { RpcSchema } from '@diy-agent/rpc';
import { z } from 'zod';

const Any = z.unknown();
const Id = z.string().min(1);
const Data = z.record(z.string(), Any);

/**
 * 调用者身份（2026-12-25 过渡期显式参数）。
 *
 * 为什么现在要显式传：RPC 此前被当成「人通道」（`by: 'human'` 写死），bot 走 run_code 调 RPC
 * 就被误记成 human，human 挡也只是提示（挡不住 bot）。现在先让核心写方法**强制带 `actor`**，
 * 由调用方如实给出：
 *   · 前端 RPC：`{ kind: 'human' }`（`chat-transport-rpc` 统一填）；
 *   · bot 工具 / run_code：运行时自动填 `{ kind: 'bot', id: botId }`；
 *   · 系统 / 监督器：`{ kind: 'system', id: '...' }`。
 *
 * **这是过渡参数**：等 RPC 的 ctx / header 身份传递做好（执行环境预装固定身份、调用方不用传参）后，
 * 这个参数连同各方法的 `actor` 字段一起撤掉，鉴权改读 ctx.actor（判据不变：human 挡只收 human）。
 */
const ActorParam = z
    .object({
        kind: z.enum(['human', 'bot', 'system']).describe('调用者种类：human = 人；bot = agent；system = 监督器/系统'),
        id: z.string().optional().describe('身份标识（human 名字 / botId / 系统组件名，可选）'),
    })
    .describe('调用者身份（过渡期显式参数；ctx/header 身份做好后撤掉）');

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
 * `chat.send` 的**来源**（`source` 必传、没有缺省值）：谁说的必须明确写出来。
 *
 * 形状对齐 `EventSource`（`types.ts`），但只放真·发言者两种：human / bot。
 * system / job / plugin 不是「谁往房间里说了句话」的来源，传进来直接拒。
 */
const MessageSource = z.discriminatedUnion('kind', [
    z.object({
        kind: z.literal('human'),
        id: Id,
        label: z.string().optional(),
        via: z.enum(['ui', 'api', 'cli']).optional(),
    }),
    z.object({
        kind: z.literal('bot'),
        botId: Id,
        label: z.string().optional(),
    }),
]);


/**
 * 任务（2026-12-11，u248）：**域自己回答「建 / 改 / 删」**，不再走 `chats.*`。
 *
 * 以前三个动作挤在 `chats.create/update/remove` 里，入参还得带 `type: 'task' | 'project'`——
 * 一个泛型「建房」接口同时管两种域对象，正是「房」这层壳的语言。现在各归各的：
 * 建任务必须给 `projectId`（任务必须有归属），建项目给名字与目录。
 */
export const tasksApi = RpcSchema.group({
    children: {
        /**
         * Work 列表（批 11 / u43）：Work 不再有自己的聊天房，`chat.list` 不再投影它们；
         * 侧栏 / Work 页的 Work 行从这条取（含 owner dir bot / 覆盖字段）。
         */
        list: RpcSchema.unary({
            input: { projectId: Id.optional().describe('只看这个项目下的 Work（缺省 = 全部）') },
            output: Any,
        }),
        /**
         * 聚焦 / 取消聚焦一个 Work（批 11 / u43：dir bot 房 = 唯一工作对话）：
         * 把「所属项目的 dir bot 房」的当前聚焦 Work 设成它（`on: false` = 清除）。
         * 返回 { chatId: dir bot 房 id, workId: string | null }。
         */
        focus: RpcSchema.unary({
            input: {
                id: Id.describe('Work id（task id）'),
                on: z.boolean().optional().describe('true（缺省）= 聚焦；false = 清除聚焦'),
            },
            output: Any,
        }),
        create: RpcSchema.unary({
            input: {
                projectId: Id.describe('归属项目（任务必须有归属）'),
                title: z.string().min(1).describe('任务标题'),
                modelKey: z.string().min(1).optional().describe('这个任务用的模型（缺省继承）'),
                dir: z.string().min(1).optional().describe('工作目录（缺省继承项目）'),
            },
            output: Any,
        }),
        /**
         * 父任务派活（兼容薄壳；批 11 / u42 PR-B 起 = `delegation.delegate`）：
         * 新委派走 worker 租约（建 worker bot + Session，**不建子 task 账本 / 不建子批 / 不建 delegates 边**）。
         * 返回值 `task` 是 worker Session 的投影（`id` = sessionId，`type: 'worker'`），但无 task 行；
         * `parentWorkItemId` 必填（租约必须有 workitem_id；先在父任务 workitem_upsert 建一条 WorkItem）。
         */
        spawn: RpcSchema.unary({
            input: {
                parentId: Id.describe('父任务 id（派活的父任务）'),
                title: z.string().min(1).describe('子任务标题'),
                workItems: z.array(z.string().min(1)).min(1).describe('派给子任务的交付WorkItem（每条一条）'),
                batchTitle: z.string().min(1).optional().describe('派活批的一句话（缺省用子任务标题）'),
                plan: z.string().optional().describe('派活约束 / 验收场景（写进子任务批的 plan）'),
                requestId: z
                    .string()
                    .min(1)
                    .optional()
                    .describe('幂等派活键（批 25 / P0-2：同一父任务 + requestId 只建一个子；不给 = 不幂等）'),
                parentBatchId: Id.optional().describe('父批 id（委派绑定）'),
                parentWorkItemId: Id.optional().describe(
                    '父WorkItem id（PR-B 起新委派必填：worker 租约必须挂一条 WorkItem；缺了报错）',
                ),
                prompt: z.string().optional().describe('给子的首条任务说明（缺省自动拼）'),
                autoStart: z
                    .boolean()
                    .optional()
                    .describe('子自动开工（缺省 false：兼容旧语义只建不叫醒；true = 投首条消息叫醒）'),
            },
            output: Any,
        }),
        update: RpcSchema.unary({
            input: {
                id: Id.describe('任务 id'),
                title: z.string().optional().describe('新标题'),
                status: z.enum(['open', 'closed']).optional().describe('打开 / 关闭'),
                modelKey: z
                    .string()
                    .min(1)
                    .nullable()
                    .optional()
                    .describe('Work 级模型覆盖（null = 清掉、回继承 dir bot）'),
                reasoningEffort: z
                    .string()
                    .min(1)
                    .nullable()
                    .optional()
                    .describe('Work 级推理强度覆盖（null = 清掉）'),
                instructions: z
                    .string()
                    .nullable()
                    .optional()
                    .describe('Work 级指令覆盖（null / 空串 = 清掉；非空时优先于 dir bot instructions）'),
                flowId: z
                    .string()
                    .nullable()
                    .optional()
                    .describe('工作流（批 24）：该项目工作规范里的一条 flow id = 工作流态；null = 普通态'),
                approvalMode: z
                    .enum(['auto', 'human'])
                    .nullable()
                    .optional()
                    .describe('审批挡覆写（批 24 v3）：auto 自动挡（agent 自行决定）| human 人参与 | null = 跟随全局默认'),
                data: Data.optional().describe('其余要写的键（与现有合并；pin 等走这里）'),
            },
            output: Any,
        }),
        /** 返回 { id, deleted: string[] }（任务只删自己） */
        remove: RpcSchema.unary({ input: { id: Id.describe('任务 id') }, output: Any }),
        /**
         * 批量收口（2026-12-26）：把父任务名下「已完成」的 delegate 子任务一次关闭（供 hub / 人收尾用）。
         *
         * 判据与单条 `tasks.update status=closed` 同一条（无未结WorkItem + 批全收 + 有委派记录时已收口）；
         * 逐条返回结果：真关掉的 / 本来就关着的 / 跳过的并给原因（不静默只关一半）。
         */
        closeCompleted: RpcSchema.unary({
            input: {
                parentId: Id.describe('父任务 id：收口它名下已完成的 delegate 子任务'),
                ids: z
                    .array(Id)
                    .min(1)
                    .optional()
                    .describe('只处理这些任务（缺省 = 该父任务名下全部 delegate 子任务；非其名下的进 skipped）'),
            },
            output: Any,
        }),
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
                workSpecId: z
                    .string()
                    .optional()
                    .describe('工作规范 id（批 24 v3；缺省 = 系统默认演示规范）'),
            },
            output: Any,
        }),
        update: RpcSchema.unary({
            input: {
                id: Id.describe('项目 id'),
                name: z.string().optional().describe('新项目名'),
                modelKey: z.string().min(1).optional().describe('换模型'),
                workSpecId: z
                    .string()
                    .optional()
                    .describe('换工作规范（批 24 v3；其下任务里有 flow 不属于新规范 → 拒绝并列出受影响任务）'),
                data: Data.optional().describe('其余要写的键（与现有合并）'),
            },
            output: Any,
        }),
        /** 返回 { id, deleted: string[] }（**连带子任务**） */
        remove: RpcSchema.unary({ input: { id: Id.describe('项目 id') }, output: Any }),
    },
});

/**
 * 项目文档挂载（2026-12-22 批 10）：把目录挂成上下文的文档树（`vars.docs`）。
 *
 * 真源 = `<项目目录>/.diy/mounts.yaml`（`mounts: [path...]`）；默认只挂项目 `docs`（不写进配置）。
 */
export const docsApi = RpcSchema.group({
    children: {
        list: RpcSchema.unary({
            input: { projectId: Id.describe('项目 id') },
            output: Any,
        }),
        add: RpcSchema.unary({
            input: {
                projectId: Id.describe('项目 id'),
                path: z.string().min(1).describe('要挂的目录（相对项目目录 / 绝对路径 / ~ 开头）'),
            },
            output: Any,
        }),
        remove: RpcSchema.unary({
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
export const chatApi = RpcSchema.group({
    children: {
        /** 列表 + 侧栏投影（hasDraft / pendingAsks / lastActivityAt / unread / broken / failed） */
        list: RpcSchema.unary({ input: {}, output: Any }),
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
         * 发一条消息到 `chatId` 房间（受理即返；事件从 /rpc 的 chat 流进来）。
         *
         * `source` **必传、没有缺省值**：谁说的话必须由调用方明确写出来，绝不悄悄变成「人说的」。
         * · human → 走人类命令解析（`/skill:` / 附件）；
         * · bot   → 以来源 bot 身份投递（`kind:'bot'` 不 steer + `origin` 记来源房间），不解析命令、不收附件。
         *   bot 的 `api` 环境由封装自动注入 `source`，模型只填 `chatId` / `text`。
         *
         * `text` 允许为空**仅当带了附件**（只贴一张图、一个字不打是最常见的用法）——
         * 这条判据在服务端（handler）和后端 chat.say 两处都验：zod 只能看到「空串」，
         * 看不出「有没有附件能顶上」。
         */
        send: RpcSchema.unary({
            input: {
                chatId: Id.describe('目标房间 id'),
                text: z.string().describe('消息正文（可空，仅当带附件）'),
                attachments: Attachments.describe(
                    '附件引用数组（图片 / 文件 / 目录；最多 8 个，先用 attachment.put 拿到 ref）；只有 human 发可带',
                ),
                source: MessageSource.describe(
                    '谁发的（必传、没有缺省值）：human = { kind:"human", id:"human:我", via:"ui" }；bot 环境的 api 自动注入 { kind:"bot", botId, label }（模型不用填）',
                ),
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
         * 找回被压缩掉的旧对话：按关键词 / 轮号 / seq 检索这个 bot 的会话消息（**含已折叠的退休行**）。
         *
         * 压缩只是把旧条目打上 `retired_at`（不删行，原文一直在 `agent_session_messages`）——
         * 以前没有任何入口能读它们，压缩后只能翻 git / journal 猜状态。回片段（snippet），
         * 按 seq 升序；缺省最近 20 条，最多 100。
         */
        sessionHistory: RpcSchema.unary({
            input: {
                id: Id.describe('房间 id'),
                botId: z.string().optional().describe('查哪个 bot 的会话（缺省 = 这个房间的 bot）'),
                q: z.string().optional().describe('关键词（对 message 做 LIKE，大小写不敏感）'),
                turnFrom: z.number().int().optional().describe('轮号下限（含）'),
                turnTo: z.number().int().optional().describe('轮号上限（含）'),
                seqFrom: z.number().int().optional().describe('会话行 seq 下限（含）'),
                seqTo: z.number().int().optional().describe('会话行 seq 上限（含）'),
                limit: z.number().int().min(1).max(100).optional().describe('最多几条（缺省 20，封顶 100）'),
                includeRetired: z.boolean().optional().describe('含已折叠的退休行（缺省 true；false = 只看当前上下文）'),
            },
            output: Any,
        }),
        /**
         * 会话消息原文（2026-12-20 u37）：直读 `agent_session_messages` 的原始 message ——
         * 模型真正读到的那一条条消息（含 vars 增量 / notify / chat / 工具 / reasoning）。
         * 与 `sessionHistory`（关键词搜片段）分工：这个是「按轮看全量原文」，给「原始消息」页签。
         */
        sessionMessages: RpcSchema.unary({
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
        nextRequest: RpcSchema.unary({
            input: {
                id: Id.describe('房间 id'),
                draft: z.string().optional().describe('输入框里尚未发送的草稿文本（拼进下一次请求预估）'),
            },
            output: Any,
        }),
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
                keepTurns: z
                    .number()
                    .int()
                    .min(0)
                    .optional()
                    .describe('保留最近几轮（缺省 = 系统设置里的默认保留轮次）'),
                summarize: z
                    .boolean()
                    .optional()
                    .describe('是否生成摘要（缺省 true）；false = 只折叠，省掉总结那次 LLM 调用'),
                reset: z
                    .boolean()
                    .optional()
                    .describe('清零：彻底截断上下文（不摘要、不发自查指令、不叫醒 bot）；true 时忽略 keepTurns/summarize'),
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
        compactEstimate: RpcSchema.unary({
            input: {
                id: Id.describe('房间 id'),
                botId: Id.describe('压哪个 bot 的会话'),
                keepTurns: z
                    .number()
                    .int()
                    .min(0)
                    .optional()
                    .describe('保留最近几轮（缺省 = 系统设置里的默认保留轮次）'),
                summarize: z
                    .boolean()
                    .optional()
                    .describe('当前选项是否走摘要（决定 compress 预测算 1 次自查请求还是 2 次全上下文请求）'),
            },
            output: Any,
        }),
        /**
         * 每个席位一行状态（`BotRow`）：在跑 / 等你回答 / 上一轮出错 / 空闲。
         *
         * 一行 = **房间 × bot**（一个房间一个 bot）。二级浮层与三级全量表读同一份 ——
         * 不在前端各算一遍，否则「弹层说有 3 个、表格说有 4 个」必然出现。
         */
        botRows: RpcSchema.unary({ input: {}, output: Any }),
        /**
         * 全部 bot 的**身份**（id / 名字 / 颜色 / 人格 / 模型）。
         *
         * 2026-12-09：以前这些字段从「角色表 + 出生模板」派生，模板删掉后后端现算
         * （`bot-identities.ts`，名字从依附对象来），所以必须由服务端给 —— 前端算不出来。
         */
        bots: RpcSchema.unary({ input: {}, output: Any }),
        /** 给某个 bot 设模型（这一行就是它的全部配置，没有模板可继承） */
        setModel: RpcSchema.unary({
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
        retry: RpcSchema.unary({
            input: {
                targets: z
                    .array(z.object({ botId: Id }))
                    .min(1)
                    .describe('要「继续」的 bot 列表；已在跑的跳过'),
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
 * 任务的WorkItem账本树（要做成哪些东西）。**只读**：writer 只有 agent 的 `workitem_*` 工具，
 * 界面是旁观窗口。
 */
export const workItemsApi = RpcSchema.group({
    children: {
        list: RpcSchema.unary({ input: { id: Id.describe('任务房间 id') }, output: Any }),
        /**
         * 一条WorkItem的全貌：WorkItem本身 + 它的步骤 + 挂在它上面的决策与其它日志。
         *
         * 为什么单开一个方法而不是 list 一次给全：步骤与决策只在**点开某条WorkItem**时要，
         * 「目标」页首屏只需要WorkItem层（12 个任务 125 条，一次全给等于每 5 秒轮询几百条详情）。
         */
        get: RpcSchema.unary({
            input: { id: Id.describe('任务房间 id'), workItemId: Id.describe('WorkItem id') },
            output: Any,
        }),
        /**
         * 模型实际读到的那段文本（`workItems` 节的 YAML）。
         *
         * 为什么要开这个口子：界面能画树、能画图，但「模型到底读到了什么」此前只能靠 demo 推断。
         * 文本由 `workItemsContextValue()` 生成、`toYaml()` 落字 —— 与上下文注入同一份代码，
         * 所以这里显示的不是「另一种表达」，就是原文。
         */
        text: RpcSchema.unary({ input: { id: Id.describe('任务房间 id') }, output: Any }),
        /**
         * 库里那几行**原样**：`work_items` + `work_batches`（含已关闭的批）
         * + 任务行（`work_tasks` 一行；界面「任务」tab 显示的就是它）。
         *
         * 与 `text` 分开：`text` 是装配产物（模型读的 YAML），这个是存储本身 ——
         * 人要看「到底存了什么」时不该只能看到为界面 / 模型拼出来的那份。
         */
        storage: RpcSchema.unary({ input: { id: Id.describe('任务房间 id') }, output: Any }),
        /**
         * 产物清单（2026-11-28）：lab 地址 / 阶段文档 / PR / 截图。
         *
         * 为什么挂在账本下面而不是「消息里翻」：产物要能按名字找、要知道它还活着没 ——
         * 实测人反复问「链接呢」就是因为它们只活在聊天流水里。`workitem` 给了就只要挂在它名下的
         * 加房间级的（整个任务共用的那些）。
         */
        artifacts: RpcSchema.unary({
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
        setWorkItem: RpcSchema.unary({
            input: {
                id: Id.describe('任务房间 id'),
                workItemId: Id.describe('WorkItem id'),
                workitem: z.string().describe('新的WorkItem正文（多行原样存；空串会被拒）'),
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
            input: {
                id: Id.describe('任务房间 id'),
                workItemId: Id.describe('WorkItem id'),
                // 2026-12-25 过渡参数（见 ActorParam）：必填；ctx/header 身份做好后撤
                actor: ActorParam,
            },
            output: Any,
        }),
        /**
         * **收批**（2026-12-12 用户定：批次是独立实体，收批按**批号**）：
         * 这批的 todo 已全勾 → workItems 里还 open 的一次全关掉，然后这批变 `closed`。
         *
         * 没勾完就报错（不替 bot 勾 todo：那是「谁干的活」的证据）。关闭权仍在人 ——
         * 触发它的仍是人这一下点击；它只是把「点 N 次完成」变成「点 1 次」。
         */
        acceptBatch: RpcSchema.unary({
            input: {
                id: Id.describe('任务房间 id'),
                batch: z.string().describe('批号'),
                // 2026-12-25 过渡参数（见 ActorParam）：必填；ctx/header 身份做好后撤
                actor: ActorParam,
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
        close: RpcSchema.unary({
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
        remove: RpcSchema.unary({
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
export const workerLeasesApi = RpcSchema.group({
    desc: 'worker 租约：派活（acquire）/ 心跳 / 释放 / 回收 / 查 / fencing 写 deliverable·receipt',
    children: {
        acquire: RpcSchema.unary({
            input: {
                workId: Id.describe('Work（任务）id'),
                workitemId: Id.describe('被指派的 WorkItem id'),
                parentBotId: Id.optional().describe('派活者 bot id（缺省 = Work 的 owner bot）'),
            },
            output: Any,
        }),
        heartbeat: RpcSchema.unary({
            input: {
                leaseId: Id.describe('租约 id'),
                token: z.number().int().describe('fencing token'),
                callerBotId: Id.optional().describe('调用者 bot id（给了才判 worker 持有者限制）'),
            },
            output: Any,
        }),
        release: RpcSchema.unary({
            input: {
                leaseId: Id.describe('租约 id'),
                token: z.number().int().optional().describe('fencing token（worker 释放时必带）'),
                callerBotId: Id.optional().describe('调用者 bot id'),
            },
            output: Any,
        }),
        revoke: RpcSchema.unary({
            input: {
                leaseId: Id.describe('租约 id'),
                reason: z.string().optional().describe('回收原因（给人看）'),
                callerBotId: Id.optional().describe('调用者 bot id（worker 不能 revoke）'),
            },
            output: Any,
        }),
        list: RpcSchema.unary({
            input: {
                workId: Id.optional().describe('只看这个 Work 的租约'),
                workitemId: Id.optional().describe('只看这条 WorkItem 的租约'),
                workerBotId: Id.optional().describe('只看这个 worker bot 的租约'),
                parentBotId: Id.optional().describe('只看这个派活者的租约'),
                status: z.enum(['active', 'released', 'expired', 'revoked']).optional(),
            },
            output: Any,
        }),
        reclaimExpired: RpcSchema.unary({
            input: { workId: Id.optional().describe('只扫这个 Work（缺省全库）') },
            output: Any,
        }),
        write: RpcSchema.unary({
            input: {
                workId: Id.describe('Work（任务）id'),
                workitemId: Id.describe('WorkItem id'),
                workerBotId: Id.describe('worker bot id'),
                token: z.number().int().describe('fencing token（必须是当前 active 租约的 token）'),
                deliverable: z.string().optional().describe('交付正文（不给 = 不改）'),
                receipt: z.string().optional().describe('回执（做了什么 + 证据；不给 = 不改）'),
            },
            output: Any,
        }),
    },
});

/**
 * **批次 API**（2026-12-16 u22 用户裁）：批次的查询 / 操作，独立成域。
 *
 * 与 `workItems.*` 的关系：`workItems.*` 面向WorkItem（账本条目），`batches.*` 面向批次（容器）。
 * 查询 / 修改一次可操作同一批次的多个 item（`workItems` 整列 / `todos` 整列）。
 * 验收（`accept`）是人点的动作；bot 工具面只有 `batch`（无 accept）。
 */
export const batchesApi = RpcSchema.group({
    desc: '批次（WorkItem批）：查询 / 操作（状态按内容派生：未开始 / 进行中 / 待验收 / 已收）',
    children: {
        list: RpcSchema.unary({
            input: {
                id: Id.describe('任务房间 id'),
                status: z
                    .enum(['not_started', 'in_progress', 'awaiting_accept', 'closed'])
                    .optional()
                    .describe('按派生状态筛；不给 = 全部（含已收的历史）'),
            },
            output: Any,
        }),
        get: RpcSchema.unary({ input: { id: Id.describe('任务房间 id'), batch: Id.describe('批号') }, output: Any }),
        /** 开批 / 改批（给 `batch` 就是改）；一次可给整列 workItems / todos（多值） */
        upsert: RpcSchema.unary({
            input: {
                id: Id.describe('任务房间 id'),
                batch: z.string().optional().describe('要给 = 改这一批；不给 = 开新的一批'),
                title: z.string().optional().describe('这批的一句话'),
                workItems: z.array(Id).optional().describe('这一批是哪几条WorkItem（有序 = 做的顺序；整列替换）'),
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
                    .describe('bot 的内部待办（整列替换）'),
                git: z
                    .array(
                        z.object({
                            worktree: z.string().optional(),
                            branch: z.string().optional(),
                            pr: z.string().optional(),
                        }),
                    )
                    .optional()
                    .describe('这批活落在哪些 git 现场（每项 worktree / branch / pr，可多条；整列替换）'),
            },
            output: Any,
        }),
        /**
         * 验收：批里WorkItem全 done + 修改要求收完 + flow 走完 → 全部 closed + 批 closed。
         * 2026-12-25：带 `actor`（过渡参数，见 ActorParam）—— 人参与挡只收 actor.kind === 'human'。
         */
        accept: RpcSchema.unary({
            input: {
                id: Id.describe('任务房间 id'),
                batch: Id.describe('批号'),
                // 2026-12-25 过渡参数（见 ActorParam）：必填；ctx/header 身份做好后撤
                actor: ActorParam,
            },
            output: Any,
        }),
        /** 推进到下一阶段（批 24：批只记当前阶段 current；成功记一条 advance 执行事件）；actor 过渡参数见 ActorParam */
        advance: RpcSchema.unary({
            input: {
                id: Id.describe('任务房间 id'),
                batch: Id.describe('批号'),
                // 2026-12-25 过渡参数（见 ActorParam）：必填；ctx/header 身份做好后撤
                actor: ActorParam,
            },
            output: Any,
        }),
        /** 跳过当前阶段（这步不做 → 下一阶段；记一条 skip 执行事件）；actor 过渡参数见 ActorParam */
        skip: RpcSchema.unary({
            input: {
                id: Id.describe('任务房间 id'),
                batch: Id.describe('批号'),
                // 2026-12-25 过渡参数（见 ActorParam）：必填；ctx/header 身份做好后撤
                actor: ActorParam,
            },
            output: Any,
        }),
        /** 评估（待评估 → 指定阶段；记一条 assess 执行事件）；actor 过渡参数见 ActorParam */
        assess: RpcSchema.unary({
            input: {
                id: Id.describe('任务房间 id'),
                batch: Id.describe('批号'),
                to: Id.describe('选哪个阶段（flows 模板的 step id，如 dev）'),
                // 2026-12-25 过渡参数（见 ActorParam）：必填；ctx/header 身份做好后撤
                actor: ActorParam,
            },
            output: Any,
        }),
        /** 批量评估：把任务下全部待评估的未收批一起选到同一阶段（to 缺省 = 当前工作流第一步）；actor 过渡参数见 ActorParam */
        assessAll: RpcSchema.unary({
            input: {
                id: Id.describe('任务房间 id'),
                to: z.string().optional().describe('选哪个阶段（缺省 = 当前工作流的第一步）'),
                // 2026-12-25 过渡参数（见 ActorParam）：必填；ctx/header 身份做好后撤
                actor: ActorParam,
            },
            output: Any,
        }),
        /** 打回到某个更早的阶段（只能往回；记一条 reject 执行事件，可带原因）；actor 过渡参数见 ActorParam */
        reject: RpcSchema.unary({
            input: {
                id: Id.describe('任务房间 id'),
                batch: Id.describe('批号'),
                to: Id.describe('打回到哪个阶段 id（flows 模板的 step id，如 dev）'),
                reason: z.string().optional().describe('为什么打回（可选，一句话）'),
                // 2026-12-25 过渡参数（见 ActorParam）：必填；ctx/header 身份做好后撤
                actor: ActorParam,
            },
            output: Any,
        }),
        /** 查询执行事件（work_flow_events；只追加历史，可按批筛；按时间正序） */
        events: RpcSchema.unary({
            input: {
                id: Id.describe('任务房间 id'),
                batch: z.string().optional().describe('只看这一批'),
            },
            output: Any,
        }),
        /** 取消这批（未关闭的批都能取消；成员留在批上不挪走） */
        close: RpcSchema.unary({ input: { id: Id.describe('任务房间 id'), batch: Id.describe('批号') }, output: Any }),
        /** 恢复取消的批（重新打开，变为未关闭；成员原样还在批上） */
        restore: RpcSchema.unary({ input: { id: Id.describe('任务房间 id'), batch: Id.describe('批号') }, output: Any }),
        /** 人写一条修改要求（对整批）；未收掉的修改要求会挡住验收 */
        annotate: RpcSchema.unary({
            input: {
                id: Id.describe('任务房间 id'),
                batch: Id.describe('批号'),
                text: z.string().min(1).describe('哪里不行（一句话）'),
            },
            output: Any,
        }),
        /** 人收掉一条修改要求：`check → done` */
        resolveNote: RpcSchema.unary({
            input: {
                id: Id.describe('任务房间 id'),
                batch: Id.describe('批号'),
                noteId: Id.describe('修改要求 id'),
            },
            output: Any,
        }),
        /** 人删掉一条修改要求（作废：写错了 / 不需要了）—— 删掉后不再挡验收 */
        removeNote: RpcSchema.unary({
            input: {
                id: Id.describe('任务房间 id'),
                batch: Id.describe('批号'),
                noteId: Id.describe('修改要求 id'),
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
 * 压缩的运行配置（系统设置 → 压缩 页）。两个旋钮：
 *   · `triggerTokens` —— 自动压缩的触发线（token）；null = 按窗口推算（2026-12-09 用户）；
 *   · `keepTurns` —— 压缩后保留的最近轮数（默认 0 = 压到头、一条不留）；
 *     **自动与手工都按它压**（2026-12-16 用户：可调保留轮次 + 两条路同一算法）。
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
                    .optional()
                    .describe('自动压缩的触发线（token）；null = 恢复缺省（按窗口推算）；不传 = 不改'),
                keepTurns: z
                    .number()
                    .int()
                    .min(0)
                    .nullable()
                    .optional()
                    .describe('压缩后保留的最近轮数（0 = 压到头）；null = 恢复缺省 0；不传 = 不改'),
            },
            output: Any,
        }),
    },
});

/**
 * flow 模板 / 批次类型（全局配置 `<home>/flow/`）。
 * 每个写方法都回整张配置（界面一次刷新到位）。
 */
export const flowsApi = RpcSchema.group({
    desc: '工作流 + 工作规范（全局配置 <home>/flow/）：列 / 存删规范 / 存 flow / 归档 / 恢复默认 / 源码 / 审批挡设置',
    children: {
        list: RpcSchema.unary({ input: {}, output: Any }),
        saveSpec: RpcSchema.unary({
            input: {
                id: z.string().optional().describe('已有工作规范 id（不传 = 新建）'),
                name: z.string().min(1).describe('规范名称（如 默认规范 / 金融）'),
                flows: z.array(z.string().min(1)).min(1).describe('规范包含的工作流 id（有序）'),
            },
            output: Any,
        }),
        removeSpec: RpcSchema.unary({
            input: { id: Id.describe('要删的工作规范 id（内置 / 仍被项目引用 → 拒）') },
            output: Any,
        }),
        resetSpec: RpcSchema.unary({ input: { id: Id.describe('要恢复默认的内置规范 id') }, output: Any }),
        saveFlow: RpcSchema.unary({
            input: {
                id: z.string().optional().describe('已有 flow id（不传 = 新建；内置示范模板可改）'),
                name: z.string().min(1).describe('模板名称'),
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
        archiveFlow: RpcSchema.unary({ input: { id: Id.describe('要归档的 flow id') }, output: Any }),
        unarchiveFlow: RpcSchema.unary({ input: { id: Id.describe('要取消归档的 flow id') }, output: Any }),
        resetFlow: RpcSchema.unary({ input: { id: Id.describe('要恢复默认的内置 flow 模板 id') }, output: Any }),
        source: RpcSchema.unary({ input: {}, output: Any }),
        settings: RpcSchema.unary({ input: {}, output: Any }),
        saveSettings: RpcSchema.unary({
            input: { approvalMode: z.enum(['auto', 'human']).describe('全局审批挡默认：auto 自动挡（默认）| human 人参与') },
            output: Any,
        }),
    },
});

/**
 * 压缩结算账（`agent_context_compactions`）：每次压缩 = 关一个上下文段，落一行结算。
 *
 * 只读：面板「压缩记录」与审计用（谁因为什么触发、压掉多少、摘要花了多少）；
 * 写入口在会话日志（`recordCompact`），不在 RPC。
 */
export const compactionsApi = RpcSchema.group({
    children: {
        list: RpcSchema.unary({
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
        recall: RpcSchema.unary({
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
        diagnose: RpcSchema.unary({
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
         * `chats` / `runs` 分开传：房间里恢复的是「未投递消息」，工作流里恢复的是
         * 「把 run 接着推下去」—— 两件事的后果不同（后者会真发指令让 bot 干活），
         * 合成一个 id 列表就没法只挑其中一类。
         */
        run: RpcSchema.unary({
            input: {
                chats: z.array(Id).optional().describe('要续跑未投递消息的房间 id'),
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
 */
export const usageApi = RpcSchema.group({
    children: {
        summary: RpcSchema.unary({
            input: {
                from: z.number().int().nonnegative().optional().describe('起始时间戳（毫秒，含）'),
                to: z.number().int().nonnegative().optional().describe('结束时间戳（毫秒，含）'),
                groupBy: z.enum(['day', 'model', 'chat', 'bot']).default('day').describe('按什么维度聚合'),
                chatId: z.string().optional().describe('只看这一个房间（按 bot 聚合时用它收窄到某个 run）'),
            },
            output: Any,
        }),
    },
});

export const modelsApi = RpcSchema.group({
    children: {
        list: RpcSchema.unary({ input: {}, output: Any }),
        /**
         * opencode-go 套餐限额 meter（`GET /inference/go/v1/usage`，只读、零 token 成本）。
         *
         * 后端按账号缓存 60s；401/403 / 网络错按账号降级到 `error`（不抛）—— 界面照旧能
         * 显示上一次成功的 meter（`meters` 与 `error` 可同时存在）。
         */
        goUsage: RpcSchema.unary({
            input: { refresh: z.boolean().optional().describe('true = 跳过服务端缓存立刻重查') },
            output: z.object({
                provider: z.literal('opencode-go'),
                at: z.number().describe('这份快照算出来的时刻（epoch ms）'),
                nextAt: z.number().describe('服务端缓存到期时刻（epoch ms）'),
                accounts: z.array(
                    z.object({
                        account: z.string(),
                        meters: z
                            .object({ rolling: GoLimitMeterSchema, weekly: GoLimitMeterSchema, monthly: GoLimitMeterSchema })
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
    // —— 历史检索与还原（RFC v2；bot 找历史的统一入口）——
    'history.overview': '先看这里：一轮 / 一个WorkItem / 一个批次一行的工作单元目录（人话 + 结果 + 关联数），不知道从哪查时先过一遍',
    'history.search': '定位历史：在对话 / 决策 / 执行 / 工作 / 产物 / 记忆里按关键词 + 过滤条件找，只回片段与 ref，分页用 nextCursor',
    'history.get': '按 ref 取原文（结构化切片 + nextOffset 续读）—— 摘录/回包都不算证据，结论要落到这里',
    'history.related': '从一条记录追关联：讨论它的对话 / 实现它的WorkItem与批次 / 产出的产物 / model supersedes',
    'history.messages': '拉回发给 LLM 的消息历史：按房间 + 最近 N 轮直接回可读消息文本（user / assistant 正文；include 加 reasoning / tools / deltas）',
    'history.timeline': '压缩/老历史找回的第一个调用口：两档预算（tier1 房间主时间线：user 发言 + agent 结论 + notice，工具/思考折成 steps-index 带 ref，缺省 30K token；tier2 向前更早的 user 发言，缺省 10K）',
    // —— 委派（批 25 / P0-2）——
    'delegation.delegate': '父任务委派一个子（批 11 / u42 PR-B：新委派 = acquire worker 租约 —— 建 worker bot + Session，不建子 task 账本 / 不建子批 / 不建 delegates 边）。幂等键 parentTaskId + requestId；parentWorkItemId 必填（先 workitem_upsert 建 WorkItem）；autoStart≠false 时把首条说明投进 worker Session 叫醒它。返回 task 是 worker Session 投影（id=sessionId·type=worker·无 task 行）；回执走 delegation.report（childTaskId=sessionId）；你之后看 delegation.pending / inbox 等回执',
    'delegation.list': '查委派记录（按父 / 子任务筛；含状态 / attempt / 绑定关系）',
    'delegation.inbox': '父任务的回执 inbox（请审 / 阻塞 / 结算 / 合入；按 delegationId 或 sinceSeq 筛；也含父指令事件）',
    'delegation.wait': '等父任务的 inbox 新回执（只等 inbox，不扫子账本、不占模型轮次）',
    'delegation.events': '某条委派的全部事件（回执 + 父指令，按 seq 正序；审计 / 查指令用）',
    'delegation.pending': '父任务先看这里：每条委派 + 最新回执 + 待处理回执 + nextActions（approve/reject/authorizeMerge/reclaim）+ 一句话下一步。纯读，不改状态；不替代 list/inbox/events',
    'delegation.report': '子任务主动回报（也可用 post_message 发给 parent 自动落回执）：review-request 请审（可带 artifactVersion）/ blocked 阻塞 / merged 合入回执；幂等 eventId。效果：父 inbox / pending 多一条回执并收到通知',
    'delegation.approve': '父复核通过（记一条 review-approved：只记决策，不自动合入、不改父WorkItem状态、不替人验收）。效果：pending 的 nextActions 变成 authorizeMerge / reject',
    'delegation.reject': '父打回（reason 必填）：委派回 active + 给子房投一条唤醒消息（普通消息，子起一轮按 reason 改）。效果：pending 变「已打回，等子返工」；子重新请审后恢复动作',
    'delegation.authorizeMerge': '父授权合入（同 attempt + artifactVersion 只允许一次，重复调幂等）+ 唤醒子。效果：pending 变「已授权，等子回 merged」',
    'delegation.reclaim': '父回收委派（需已有子侧回执；幂等）：只给子房留一条 quiet 系统条目（不唤醒子）+ 委派收口。效果：pending 变「已回收」；不改父WorkItem状态',
    // —— flow-loop（批 25 / P0-3：只读监督）——
    'flowLoop.status': 'flow-loop 监督器状态（最近扫描 findings / 最近自动挡动作 / 扫描计数 / 当前配置）',
    'flowLoop.settings': '读 flow-loop 配置（只读模式 / 自动挡独立开关 / 通知 / 阈值与间隔）',
    'flowLoop.saveSettings': '改 flow-loop 配置（落 flow/flow-loop.json；默认只读 + 自动挡关）；**保存即重建监督器并马上扫描一次**（非只读 + 自动挡时可能当场收批）',
    'flowLoop.scan': '手动跑一次 flow-loop 扫描（只读模式下只记录不动作）',
    // —— 只读查库 ——
    'db.query': '只读 SQL 查库（单条 SELECT/WITH/EXPLAIN/PRAGMA；行数/体积有上限；子进程执行，>2s 超时强杀；大表全文搜索走 *_fts 表，别对基表 search_text 做 LIKE）',
    // —— 房间 ——
    'chat.list': '侧栏要的一切：名字 / 未读 / 在跑 / 等回答 / 坏没坏 / 最后活动时间',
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
    'chat.wait': '等房间新条目（长轮询，走通用等待核）。要在代码里「盯」任何变化用 wait.watch / 等静默用 wait.idle',
    'wait.watch': '等任何变化（带 cursor 长轮询）：scope/kind 过滤，事件即醒、只回 cursor + 变化指针；不传 sinceCursor = 取当前 cursor；超时/取消时 cursor 不推进（= 你传入的 sinceCursor）',
    'wait.idle': '等作用域静默：没有在跑的轮 / 排队投递 / 作业就返回（sinceCursor 当锚点防竞态；带最近轮结算摘要）',
    'wait.op': '等操作完成：受理 RPC 返回的 opId（或 job 的 runId）→ done / failed / cancelled + result / error',
    // —— 页面助手调用面（批 5；只给页面助手会话）——
    'page.snapshot': '读当前页面 a11y 大纲（同 read_page；run_code 里多步编排用）',
    'page.guide': '页面指路高亮（同 guide_page；text 单步 / steps + focus 多步 tour）',
    'page.act': '在页面执行动作（同 act_page：target 稳定寻址 click / input / select；scroll 按屏）',
    'page.capabilities': '列当前页面注册的业务能力（CapabilityRegistry；同 list_capabilities）',
    'page.callCapability': '调页面业务能力（同 call_capability；需确认的在页面里弹确认）',
    'page.eval': '在页面主世界执行一段 JS（Playwright evaluate 式；opt-in：页面助手标题栏「脚本」开关 + 页面确认 + 结果预算）',
    'chat.send': '发一条消息（受理即返，事件从 chat 流回来）；source 必传（人 / bot 身份）；text 可空仅当带附件',
    'chat.cancel': '中止某轮（botId 指定谁）；队列里没被处理的一律标「已取消」',
    'chat.sessions': '房间内每个 bot 的会话摘要（轮次 / 用量 / 压缩状态）',
    'chat.sessionHistory': '旧入口（兼容薄壳 → history.search）：按关键词 / 轮号 / seq 检索会话消息原文（含已折叠的退休行），回片段',
    'chat.sessionMessages': '会话消息原文（按轮）：模型真正读到的每条 message（含 vars 增量 / notify / chat / tool / reasoning）',
    'chat.compact':
        '发起压缩：回 requestId + opId（受理即返 / 先压后叫醒，opId 拿去 api.wait.op 等完成），keepTurns 控保留几轮、summarize 控是否写摘要',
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
    // —— worker 租约（批 11 / u42）——
    'workerLeases.acquire': 'owner 派活：建 worker bot（origin=worker · parent_bot_id）+ Session（1:1 WorkItem）+ 租约；fencing token 每 WorkItem 单调 +1；同 WorkItem 已有 active 租约会被拒',
    'workerLeases.heartbeat': '租约续期（worker 只能续自己的 + token 要匹配；人 / owner 不限）',
    'workerLeases.release': '释放租约（worker 干完 / owner 代收）：active → released + 清 work_items.assignee_bot_id',
    'workerLeases.revoke': '回收租约（owner / 人）：active → revoked + 清 assignee；同 WorkItem 可再 acquire（新 token）',
    'workerLeases.list': '查租约（读前先懒判过期；按 work / workitem / worker / parent / status 筛）',
    'workerLeases.reclaimExpired': '显式跑一遍过期懒判（active 且 expires_at < now → expired + 清 assignee）',
    'workerLeases.write': 'worker 写 deliverable / receipt（fencing 校验：worker_bot_id + token 必须是当前 active 租约，否则拒）',
    'batches.list': '这个任务的批次（含已收）；可按状态筛',
    'batches.get': '一个批次的全文（WorkItem / 做法 / 待办 / 修改要求）',
    'batches.upsert': '开批 / 改批（整列替换 workItems / todos；新批的 flow 从首阶段开始）',
    'batches.accept': '验收收批（actor 必填）：WorkItem全 done + 修改要求收完 + flow 走完（current=null）才过 → WorkItem全 closed + 批 closed。人参与挡只收 actor.kind=human（bot 调被拒）；自动挡 bot 可收',
    'batches.advance': '推进当前阶段（actor 必填，human/bot/system 均可）：current → 下一阶段（末阶段 → 走完 null）；记一条执行事件（by 按 actor.kind）',
    'batches.skip': '跳过当前阶段（actor 必填）：这步不做 → 下一阶段；记一条 skip 执行事件（by 按 actor.kind）',
    'batches.assess': '评估待评估批（actor 必填）：待评估（__assess__ / 换流 / 模板改版）→ 选一个阶段；记一条 assess 执行事件',
    'batches.assessAll': '批量评估（actor 必填）：任务下全部待评估批一起选到同一阶段（to 缺省 = 当前流第一步）',
    'batches.reject': '打回当前阶段（actor 必填）：current 退回到更早阶段（只能往回）；记一条 reject 执行事件（可带原因）',
    'batches.events': '批的执行事件（work_flow_events，只追加历史：advance/skip/reject/switch/assess）',
    'batches.close': '取消这批（未关闭的批都能取消；成员不动）',
    'batches.restore': '恢复取消的批（重新打开）',
    'batches.annotate': '人写一条修改要求（对整批）：没收掉会挡住验收',
    'batches.resolveNote': '人收掉一条修改要求（复查通过）',
    'batches.removeNote': '人删掉一条修改要求（作废：写错了 / 不需要了）：删掉后不再挡验收',
    'workItems.get': '一条WorkItem的全貌：本身 + 步骤 + 挂在上面的决策与日志',
    'workItems.text': '账本的纯文本渲染（进提示词用）',
    'workItems.storage': '库里那几行原样（work_items / work_batches / work_tasks），给人核对存储用',
    'workItems.setWorkItem': '人改WorkItem正文（只动 workitem 一格）',
    'workItems.accept': '验收并收口单条WorkItem（actor 必填；人参与挡只收 human）→ 该条 status=closed',
    'workItems.acceptBatch': '收整批（actor 必填）：WorkItem全 done + 修改要求收完 + flow 走完才过 → WorkItem closed + 批 closed（有 open WorkItem / 未收修改要求会被拒）',
    'workItems.close': '人自己关闭 / 重开一条（关掉未完成的条目 = 取消）',
    'workItems.remove': '人删掉一条WorkItem（真删，并从所在批移走）',
    'workItems.artifacts': '账本的产物清单（lab 地址 / 阶段文档 / PR / 截图）',
    // —— 引用 ——
    'links.list': '一条记录的引用关系',
    'links.add': '加一条引用',
    'links.remove': '删一条引用',
    // —— 作业 ——
    'jobs.list': '后台作业账本（在跑 / 已结束）',
    'jobs.tail': '取某个作业的输出尾部',
    'jobs.kill': '停掉某个作业（整组）',
    'recovery.list': '启动时可恢复的清单（还有活在排队的房间）',
    'recovery.run': '恢复选中的房间',
    // —— 其它 ——
    'compact.get': '压缩运行配置（自动压缩触发线 + 默认保留轮次）',
    'compact.save': '改压缩运行配置（triggerTokens / keepTurns；null = 恢复缺省）',
    'flows.list': '工作流 + 工作规范（specs / flows；规范 = 工作流集合 + 预留扩展字段）',
    'flows.saveSpec': '新建 / 修改工作规范（名称 / 所含工作流），回整张配置',
    'flows.removeSpec': '删一个工作规范（内置默认规范 / 仍被项目引用 → 拒），回整张配置',
    'flows.resetSpec': '内置默认规范恢复默认，回整张配置',
    'flows.saveFlow': '新建 / 修改工作流模板（名称 / 步骤），回整张配置',
    'flows.archiveFlow': '归档一条工作流（不再可选；旧批仍可解析），回整张配置',
    'flows.unarchiveFlow': '取消归档一条工作流，回整张配置',
    'flows.resetFlow': '内置示范工作流恢复默认，回整张配置',
    'flows.source': '读取 <home>/flow/ 实际落盘文件原文（配置页源码视图）',
    'flows.settings': '读全局审批挡（approvalMode）',
    'flows.saveSettings': '写全局审批挡（auto 自动挡 / human 人参与）',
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
    'compactions.list': '压缩结算记录：按房间 / bot / 上下文段查每次压缩（origin/reason/source、dropped、前后、摘要用量）',
    'compactions.diagnose': '压缩策略只读诊断：origin/reason/source 分布、每 bot 频率、平均 dropped、摘要用量 + 建议（不改配置）',
    'compactions.recall': '压缩后召回指标：压缩后 N 轮内是否调了 history.timeline / history.messages（召回率 / 折叠多寡分组）',
    'models.refreshSnapshot': '拉一次 models.dev 目录快照（ETag 条件请求，回整页配置）',
    // dev 专用（生产实例不绑；见 devApi 的注释）
    'dev.state': '当前注入剧本（生效中 / 命中次数 / 最近一次触发）',
    'dev.apply': '换注入剧本（`status=500` / `epipe` / `mid-stream-reset@5`；空数组 = 关掉）',
    'dev.off': '关掉注入，继续纯转发',
    'dev.presets': '面板上能点的预设（一条 = 一次 apply）',
    'maintenance.list': '系统维护任务列表（状态 / 周期 / 下次运行 / 最近运行记录）',
    'maintenance.run': '手动运行一条维护任务（异步执行，立即返回启动后的快照 + opId → api.wait.op 等完成）',
    'maintenance.stop': '停止正在运行的维护任务（发取消信号）',
    'maintenance.config': '改维护任务的开关 / 周期 / 淘汰参数（写盘）',
    // —— 前端遥测 ——
    'telemetry.domIncident': '前端 DOM 干扰事件上报（归类 / 归因 / 证据）→ OTel 日志 + /metrics 计数（attribution 区分外部干扰与 app 错误）',
};

/**
 * 每个域的**一句用途**（`vars.api` 域摘要的来源；由 `apiHelpOf({ groupDescOf })` 挂到清单项上）。
 *
 * 与 `METHOD_DESC` 邻居：域级只写「这个域管什么」，不重复方法说明；方法改名不影响它。
 * 键 = `diyApi` 的一级域（漏写/多写由 `api-domain-desc.test.ts` 钉住）。
 */
export const API_DOMAIN_DESC: Readonly<Record<string, string>> = {
    asks: '房间的待答提问：看 / 答 / 撤',
    batches: '批次（WorkItem批）：查询 / 操作（状态按内容派生：未开始 / 进行中 / 待验收 / 已收）',
    attachment: '附件：传内容拿 ref / 按 ref 取回',
    chat: '房间对话与运维：发消息 / 历史 / 长轮询等新条目 / 中止 / 压缩 / 模型 / 下一次请求预估',
    compact: '自动压缩配置：读 / 改触发线；压缩面板 UI RPC 在 compact.ui.*',
    flows: '工作流 + 工作规范（全局配置 <home>/flow/）：列 / 存删规范 / 存 flow / 归档 / 恢复默认 / 源码 / 审批挡设置',
    db: '只读查库：直接 SQL 检索 diy 的 SQLite（没有现成 RPC 时的检索口）',
    dev: 'dev 故障注入：换剧本 / 关掉 / 看状态',
    drafts: '输入框草稿：列 / 存 / 删',
    jobs: '后台作业账本：列 / 输出尾巴 / 杀',
    journal: '房间日志：决策 / 踩坑 / 评审 / 进度',
    links: '引用关系：加 / 列 / 删',
    maintenance: '系统维护任务：列 / 运行 / 停止 / 开关与周期',
    models: '模型配置：目录 / provider / 账号 / 默认 / 视觉模型',
    projects: '项目：建 / 改 / 删',
    docs: '项目文档挂载：列 / 加 / 删（挂载根 → vars.docs 文档树）',
    delegation: '委派（上层 delegation）：幂等派活 / 记录查询 / 回执 inbox / 复核打回授权合入回收',
    flowLoop: 'flow-loop（只读监督）：状态 / 配置（只读 + 自动挡开关）/ 手动扫描',
    recovery: '启动时可恢复的房间：清单 / 恢复',
    skills: '技能清单：列（名字 + 说明）',
    history: '历史检索与还原：最近会话消息（messages）/ 目录（overview）/ 定位（search）/ 取原文（get）/ 追关联（related）—— bot 找历史的统一入口',
    tasks: '任务（Work）：列 / 建 / 改 / 删 / 聚焦（Work 页白板；批 11 / u43）',
    traces: '观测：最近 span / 每轮每步原文 / 段字节与 system 指纹',
    workItems: 'WorkItem账本：条目 / 批 / 修改要求 / 产物 / 收批',
    workerLeases: 'worker 租约：派活（acquire）/ 心跳 / 释放 / 回收 / 查 / fencing 写 deliverable·receipt',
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
                turnId: z.string().optional().describe('轮次 id（turn-xxxx）；与 chatId 二选一'),
                chatId: z.string().optional().describe('房间 id（只给房间时取它最近一轮）'),
                latest: z.boolean().optional().describe('配合 chatId：只取最近一轮（缺省 true）'),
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
                chatId: z.string().describe('房间 id'),
                limit: z.number().optional().describe('最多几轮（缺省 20）'),
            },
            output: Any,
        }),
        series: RpcSchema.unary({
            input: {
                chatId: z.string().describe('房间 id'),
                limit: z.number().optional().describe('最多几轮（缺省 20）'),
            },
            output: Any,
        }),
        recent: RpcSchema.unary({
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
                chatId: Id.optional().describe('按这个房间的 cwd 取清单；不给 = 进程工作目录'),
            },
            output: Any,
        }),
        read: RpcSchema.unary({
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
export const dbApi = RpcSchema.group({
    desc: '只读查库：直接 SQL 检索 diy 的 SQLite（没有现成 RPC 时的检索口；独立子进程执行，>2s 超时强杀。大表全文搜索走对应的 *_fts 表（FTS trigram 索引），别对基表 search_text 做 LIKE 全表扫）',
    children: {
        query: RpcSchema.unary({
            input: {
                sql: z.string().describe('单条只读 SQL（SELECT / WITH / EXPLAIN / PRAGMA 开头；禁多条与写语句）'),
                params: z
                    .array(z.union([z.string(), z.number(), z.null()]))
                    .optional()
                    .describe('位置参数（? 占位，按顺序）'),
                limit: z
                    .number()
                    .int()
                    .min(1)
                    .max(1000)
                    .optional()
                    .describe('最多返回多少行（缺省 200，上限 1000）'),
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

export const maintenanceApi = RpcSchema.group({
    desc: '系统维护任务：列 / 手动运行 / 停止 / 开关与周期（调度器在 server/maintenance.ts）',
    children: {
        list: RpcSchema.unary({
            input: {},
            output: z.object({ tasks: z.array(MaintenanceTaskRowSchema) }),
        }),
        run: RpcSchema.unary({
            input: { id: Id.describe('维护任务 id（如 retention-content-sweep）') },
            output: z.object({ task: MaintenanceTaskRowSchema }),
        }),
        stop: RpcSchema.unary({
            input: { id: Id.describe('维护任务 id') },
            output: z.object({ task: MaintenanceTaskRowSchema }),
        }),
        config: RpcSchema.unary({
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

export const historyApi = RpcSchema.group({
    desc: '历史检索与还原：最近会话消息（messages）/ 两档预算找回（timeline）/ 目录（overview）/ 定位（search）/ 取原文（get）/ 追关联（related）',
    children: {
        overview: RpcSchema.unary({
            input: {
                id: Id.optional().describe('房间 id（缺省 = 全部房间；只看一个房间时给）'),
                scope: z.enum(['all', 'turn', 'work']).optional().describe('看什么：工作单元（WorkItem/批/任务）或轮次目录（缺省 all）'),
                from: z.number().optional().describe('时间下限（epoch ms）'),
                to: z.number().optional().describe('时间上限（epoch ms）'),
                topic: z.string().optional().describe('主题关键词（对标题 / 人话 / 结果做匹配）'),
                cursor: z.string().optional().describe('上一页的 nextCursor（不透明串，原样传回）'),
                limit: z.number().int().min(1).max(50).optional().describe('最多几条（缺省 20，封顶 50）'),
                budget: historyBudgetSchema.optional(),
            },
            output: Any,
        }),
        search: RpcSchema.unary({
            input: {
                q: z.string().optional().describe('关键词（空格分隔 = 都要命中；在抽取后的纯文本上搜，中文子串可搜）'),
                scope: z.array(historyScopeEnum).optional().describe('只查这几类（缺省全部）'),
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
                        seqFrom: z.number().int().optional().describe('条目 seq 下限（含；按 seq 段定位，如 timeline 的 steps-index）'),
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
        get: RpcSchema.unary({
            input: {
                ref: z.string().min(1).describe('Resource Ref（search/overview/related 返回的那个，原样传回）'),
                range: z
                    .object({ offset: z.number().int().nonnegative().optional(), maxChars: z.number().int().positive().optional() })
                    .optional()
                    .describe('切片范围（缺省 offset 0 / maxChars 4000，封顶 16000）'),
                offset: z.number().int().nonnegative().optional().describe('range.offset 的简写'),
                maxChars: z.number().int().positive().optional().describe('range.maxChars 的简写'),
            },
            output: Any,
        }),
        related: RpcSchema.unary({
            input: {
                ref: z.string().min(1).describe('Resource Ref'),
                relations: z
                    .array(z.string())
                    .optional()
                    .describe('只看这几类关系（缺省全部：discussed_in / implemented_by / verified_by / belongs_to / produced / supersedes / summarized_from）'),
                limit: z.number().int().min(1).max(20).optional().describe('最多几条（缺省 10，封顶 20）'),
            },
            output: Any,
        }),
        /**
         * 发给 LLM 的消息历史（2026-12-19，u45）：直读 `agent_session_messages` ——
         * 就是模型每次请求真正看到的那些 message。缺省只回「对话正文」（人的话 + assistant 正文），
         * 要思考 / 工具调用与结果 / 每步 vars 增量再加 `include`。
         */
        messages: RpcSchema.unary({
            input: {
                id: Id.describe('房间 id（chatId）'),
                botId: z.string().optional().describe('bot id（缺省按房间解析）'),
                turns: z.number().int().min(1).max(5).optional().describe('最近几轮（缺省 1，封顶 5）；给了 turnFrom / turnTo 就用区间'),
                turnFrom: z.number().int().optional().describe('起始轮号（含）'),
                turnTo: z.number().int().optional().describe('结束轮号（含）'),
                include: z
                    .array(z.enum(['reasoning', 'tools', 'deltas']))
                    .optional()
                    .describe('缺省只回对话正文；reasoning 思考 / tools 工具调用与结果 / deltas 每步 vars 增量'),
                maxChars: z.number().int().positive().optional().describe('单条消息文本上限（缺省 2000，封顶 8000）'),
                maxTotalChars: z.number().int().positive().optional().describe('整包字符预算（缺省 8000，封顶 20000）'),
            },
            output: Any,
        }),
        /**
         * 两档预算历史找回（2026-12-21，u13）：压缩后自查的第一步 —— 一次拿回
         * 「最近房间主时间线（缺省 30K token）+ 向前更早的 user 发言（缺省 10K）」，
         * 工具 / 思考折成 steps-index（带 ref）。预算可被 `<home>/history.json` 的
         * `{ timelineTokens, olderUserTokens }` 覆盖。
         */
        timeline: RpcSchema.unary({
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
export const telemetryApi = RpcSchema.group({
    desc: '前端遥测：DOM 干扰事件（归类 / 归因 / 证据）落 OTel 日志 + 指标',
    children: {
        domIncident: RpcSchema.unary({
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
export const waitApi = RpcSchema.group({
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
        watch: RpcSchema.unary({
            input: {
                scopes: z
                    .array(z.string())
                    .optional()
                    .describe('作用域：chat:<房间 id> / task:<任务 id> / job:<runId> / global；`chat:*` 前缀通配；不传 = 全部'),
                kinds: z
                    .array(z.string())
                    .optional()
                    .describe('只等这些变化种类（如 item / delivery / running / ledger.changed / compact / activity）；不传 = 全部'),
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
        idle: RpcSchema.unary({
            input: {
                scope: z
                    .string()
                    .optional()
                    .describe('作用域：chat:<房间 id> / task:<任务 id> / job:<runId> / global（缺省 = global）'),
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
        op: RpcSchema.unary({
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
export const pageApi = RpcSchema.group({
    desc: '页面助手调用面：读 / 指路 / 操作 / 能力 / opt-in eval（与页面工具同一个页面桥）',
    children: {
        snapshot: RpcSchema.unary({
            input: {},
            output: Any,
        }),
        guide: RpcSchema.unary({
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
        act: RpcSchema.unary({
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
        capabilities: RpcSchema.unary({
            input: {},
            output: Any,
        }),
        callCapability: RpcSchema.unary({
            input: {
                name: z.string().min(1).describe('能力名（来自 capabilities）'),
                input: Any.optional().describe('按 inputSchema 传的输入'),
            },
            output: Any,
        }),
        eval: RpcSchema.unary({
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
export const delegationApi = RpcSchema.group({
    desc: '委派（上层 delegation）：幂等派活 / 记录查询 / 回执 inbox / 复核打回授权合入回收',
    children: {
        delegate: RpcSchema.unary({
            input: {
                parentTaskId: Id.describe('父任务 id'),
                parentBatchId: Id.optional().describe('父批 id'),
                parentWorkItemId: Id.optional().describe('父WorkItem id'),
                requestId: z.string().min(1).describe('幂等派活键（同一父任务 + requestId 只会有一个子）'),
                title: z.string().min(1).describe('子任务标题'),
                workItems: z
                    .array(z.string().min(1))
                    .optional()
                    .describe('交付WorkItem（可选：轻量委派不建子批 / 子WorkItem，仅写进首条消息说明；不给就只按标题 + plan）'),
                prompt: z.string().optional().describe('给子的首条任务说明（缺省按标题 / WorkItem / plan 自动拼）'),
                plan: z.string().optional().describe('派活约束 / 验收场景（写进首条消息说明）'),
                autoStart: z.boolean().optional().describe('子自动开工（缺省 true）'),
            },
            output: Any,
        }),
        list: RpcSchema.unary({
            input: {
                parentTaskId: Id.optional().describe('只看这个父任务的委派'),
                childTaskId: Id.optional().describe('只看这个子任务的委派'),
            },
            output: Any,
        }),
        inbox: RpcSchema.unary({
            input: {
                parentTaskId: Id.describe('父任务 id'),
                delegationId: Id.optional().describe('只看这条委派的事件（回执 + 父指令）'),
                sinceSeq: z.number().int().min(0).optional().describe('只取 seq 大于它的回执'),
                limit: z.number().int().min(1).max(200).optional(),
            },
            output: Any,
        }),
        wait: RpcSchema.unary({
            input: {
                parentTaskId: Id.describe('父任务 id'),
                sinceSeq: z.number().int().min(0).optional().describe('从哪条之后开始等'),
                timeoutMs: z.number().int().min(0).max(600_000).optional().describe('最多等多久（缺省 30s）'),
            },
            output: Any,
        }),
        events: RpcSchema.unary({
            input: {
                delegationId: Id.describe('委派 id'),
            },
            output: Any,
        }),
        pending: RpcSchema.unary({
            input: {
                parentTaskId: Id.describe('父任务 id'),
            },
            output: Any,
        }),
        report: RpcSchema.unary({
            input: {
                childTaskId: Id.describe('子任务 id（委派记录里的 child_task_id）'),
                kind: z
                    .enum(['review-request', 'blocked', 'merged'])
                    .describe('回执种类：请审 / 阻塞 / 合入回执'),
                replyTo: z.string().min(1).optional().describe('回复指的是哪条事件（请审事件 / 授权合入指令事件）'),
                artifactVersion: z
                    .number()
                    .int()
                    .min(1)
                    .optional()
                    .describe('实际复核的产物版本（merged 必带，或由 replyTo 指向授权指令继承）'),
                eventId: z.string().min(1).optional().describe('幂等键；缺省按 (委派, 种类, attempt, replyTo, 版本) 派生'),
                data: z.record(z.string(), z.unknown()).optional().describe('结构化附加信息（原因 / 证据等）'),
            },
            output: Any,
        }),
        approve: RpcSchema.unary({
            input: {
                delegationId: Id.describe('委派 id'),
                actorTaskId: Id.describe('来复核的任务 id（必须是该委派的父任务）'),
                artifactVersion: z.number().int().min(1).optional().describe('复核的产物版本（缺省取最新请审版本）'),
                replyTo: z.string().min(1).optional().describe('回复的请审事件 id（缺省取最新请审回执）'),
                eventId: z.string().min(1).optional().describe('幂等键（缺省按 attempt + 版本 + replyTo 派生）'),
                note: z.string().optional().describe('复核备注'),
            },
            output: Any,
        }),
        reject: RpcSchema.unary({
            input: {
                delegationId: Id.describe('委派 id'),
                actorTaskId: Id.describe('来复核的任务 id（必须是该委派的父任务）'),
                reason: z.string().min(1).describe('打回原因（必填）'),
                artifactVersion: z.number().int().min(1).optional().describe('打回的产物版本（缺省取最新请审版本）'),
                replyTo: z.string().min(1).optional().describe('回复的请审事件 id（缺省取最新请审回执）'),
                eventId: z.string().min(1).optional().describe('幂等键（缺省按 attempt + 版本 + replyTo + 原因派生）'),
            },
            output: Any,
        }),
        authorizeMerge: RpcSchema.unary({
            input: {
                delegationId: Id.describe('委派 id'),
                actorTaskId: Id.describe('下指令的任务 id（必须是该委派的父任务）'),
                artifactVersion: z
                    .number()
                    .int()
                    .min(1)
                    .optional()
                    .describe('授权合入的产物版本（缺省取最新请审版本；旧版本会被新提交判 stale）'),
                replyTo: z.string().min(1).optional().describe('回复的请审事件 id（缺省取最新请审回执）'),
                eventId: z.string().min(1).optional().describe('幂等键（缺省 = attempt + 版本；重复调用幂等）'),
                note: z.string().optional().describe('授权备注'),
            },
            output: Any,
        }),
        reclaim: RpcSchema.unary({
            input: {
                delegationId: Id.describe('委派 id'),
                actorTaskId: Id.describe('来回收的任务 id（必须是该委派的父任务）'),
                artifactVersion: z.number().int().min(1).optional().describe('回收对应的产物版本（缺省取最新）'),
                replyTo: z.string().min(1).optional().describe('回收对应的回执事件 id'),
                eventId: z.string().min(1).optional().describe('幂等键（缺省 = attempt + 版本；重复调用幂等）'),
                note: z.string().optional().describe('回收备注（父核对结论）'),
            },
            output: Any,
        }),
    },
});

/**
 * flow-loop（批 25 / P0-3）：上层监督 / 恢复的 RPC 面 —— 状态 / 配置（只读模式 + 独立自动挡开关）/ 手动扫描。
 *
 * 不提供 advance / skip / reject / assess——flow-loop 只发现问题、通知责任人，不替执行者决策。
 */
export const flowLoopApi = RpcSchema.group({
    desc: 'flow-loop（上层监督）：状态 / 配置（只读 + 自动挡开关）/ 手动扫描',
    children: {
        status: RpcSchema.unary({ input: {}, output: Any }),
        settings: RpcSchema.unary({ input: {}, output: Any }),
        /**
         * 改配置（落 `flow/flow-loop.json`）。**保存后立即重建监督器并扫描一次** ——
         * 非只读 + autoAccept 时可能当场收批（无需再手动 `scan`）。
         */
        saveSettings: RpcSchema.unary({
            input: {
                readonly: z.boolean().optional().describe('只读模式（默认 true）：只检测不通知不写账'),
                autoAccept: z.boolean().optional().describe('自动挡独立开关（默认 false）：资格全过时自动收批'),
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
                notifyCooldownMs: z
                    .number()
                    .int()
                    .min(0)
                    .max(86_400_000)
                    .optional()
                    .describe('同一 finding 的通知去重冷却（毫秒，缺省 10 分钟）'),
            },
            output: Any,
        }),
        scan: RpcSchema.unary({ input: {}, output: Any }),
    },
});

export const diyApi = RpcSchema.group({
    desc: 'diy 的全部浏览器 API（命令走 unary，房间事件走 /rpc 的 chat 流）',
    children: {
        tasks: tasksApi,
        delegation: delegationApi,
        flowLoop: flowLoopApi,
        projects: projectsApi,
        docs: docsApi,
        chat: chatApi,
        asks: asksApi,
        drafts: draftsApi,
        journal: journalApi,
        models: modelsApi,
        compact: compactApi,
        flows: flowsApi,
        usage: usageApi,
        compactions: compactionsApi,
        workItems: workItemsApi,
        workerLeases: workerLeasesApi,
        batches: batchesApi,
        skills: skillsApi,
        links: linksApi,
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
