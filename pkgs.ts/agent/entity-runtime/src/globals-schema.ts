// src/globals-schema.ts
// 🎯 房间上下文的**装配契约**（`vars` 里每个顶层键长什么样）—— #18 从 context 核心搬出来。
//
// 为什么住在 entity-runtime 而不是 `@diy-agent/context`（2026-12-13，`#18`）：
//   `context` 是机制层（组合 / 校验 / 增量 / help 派生），它不该知道 diy 的房间里有
//   `skills`、`chain`、`facts` 这些业务结构 —— 那几节的结构原先写在核心的
//   `schema/prompt-schema.ts` 里，"空壳里装了业务"：改一节的字段要去动机制包。
//   现在机制层只要求"给我一个 zod 契约"，契约由宿主（这里）给。
//
// 约定：本文件只放 schema/类型，禁止 import node:fs 等 main 专属模块 —— renderer 会打进包。

import { z } from 'zod';
import { ReqlogSchema, TASK_HEAD_FIELDS, type TaskHeadField } from '@diy-agent/context';

/** 头字段的 zod 形状：从 TASK_HEAD_FIELDS 派生（清单在 ./task-head，见该文件头注）*/
const TASK_HEAD_SHAPE = Object.fromEntries(
    TASK_HEAD_FIELDS.map((f) => [f.key, z.string().describe(f.desc)] as const),
) as { [K in TaskHeadField]: z.ZodString };

/** 模版条目（含生效正文与覆盖状态） */
export const PromptEntrySchema = z.object({
    relpath: z.string(),
    title: z.string(),
    desc: z.string(),
    version: z.number(),
    /** 是否锁定（不可覆盖）；命名约定：`_` 前缀 = 锁定，由 lint 保证一致 */
    locked: z.boolean(),
    /** 锁定时展示给用户的理由 */
    lockTip: z.string(),
    /**
     * 角色：入口（_system.md）/ 节（被入口 include）/ 片段（独立模版，不在 system 装配里）。
     * 由入口的 include 列表**推导**，不手工维护。
     */
    role: z.enum(['entry', 'section', 'fragment']),
    status: z.enum(['builtin', 'overridden']),
    current: z.string(),
    builtin: z.string(),
    baseVersion: z.number().nullable(),
    stale: z.boolean(),
});
export type PromptEntry = z.infer<typeof PromptEntrySchema>;

/**
 * 技能索引的**值**：一句说明（何时用 / 干什么）。键 = 技能名。
 *
 * 为什么只留 name + desc（2026-12-16 用户裁）：从数组 `[{name, desc, location}]` 改成
 * `技能名: 说明` 的 map —— 键本身就是寻址 id，新增/删除一个技能只动那一条（与
 * `agent_md_chain` 同一个道理）；全文用 `skill` 工具按名字取（不靠 location 拼路径）。
 */
export const SkillSchema = z.string().describe('技能说明（含「什么时候该用」；全文用 skill 工具按名字取）');

/**
 * AGENTS.md 链的**一层**（`agent_md_chain` 的值；键 = 文件路径）。
 *
 * 为什么是 map 而不是数组（2026-12-13，`#18`）：键本身就是寻址 id —— 数组下标在
 * 链里插一个文件时会让后面全部位移，"哪个文件变了"说不清；map 下改一个文件只发那一条。
 */
export const ChainItemSchema = z
    .object({
        scope: z.string().describe('生效目录'),
        content: z.string().describe('正文'),
    })
    .meta({ id: 'ChainEntry' });

/** 事实投影的一个值（见 AssembleGlobalsSchema.facts 的说明） */
export const FactsCellSchema = z
    .object({
        value: z.string().describe('已解析的值'),
        resolvedBy: z
            .string()
            .optional()
            .describe('按什么解析出此值（`env=development` / `paths=…`）；缺省 = 全局唯一'),
        variants: z.number().optional().describe('同 claim 的变体总数；缺省 = 1'),
    })
    .meta({ id: 'FactsCell' });
export type FactsCell = z.infer<typeof FactsCellSchema>;

/**
 * 任务分解图里的一个 requirement 引用（只给定位与原因所需的最小信息）。
 * 正文（body）不进上下文：要全文用 `requirement_get`。
 *
 * 两种粒度：`REQUIREMENT_REF`
 * （+ deps，给 `layers` 里的全图）。blocked / done 不单列 —— 它们是 `layers` 的派生读法。
 */
/** 一条 requirement 在「行动指令」里的样子：只点名 id + 需求首行（2026-12-09 起没有 title 字段） */


/**
 * 注入 globals 的**契约（单一真源）**：
 *   · `flattenVars()` 派生出引擎静态校验用的扁平 VarSpec[]
 *   · `buildVarTree()` 派生出试验场「变量定义」view 的二维树（名字/类型 + 说明）
 *   · 装配时 `safeParse` 校验注入与契约是否漂移（漂移 → 上屏告警，不静默）
 * 注意：只放 schema/类型，禁止 import node:fs（renderer 会打进包）。
 */
export const AssembleGlobalsSchema = z.object({
    persona: z
        .object({
            name: z.string().describe('当前人物名'),
            instructions: z.string().describe('人物行为指令（空则不注入）'),
        })
        .optional()
        .describe('agent 人物（可选：没有人物概念的宿主整节省略）'),
    diy: z
        .object({
            cli: z.string().describe('CLI 入口'),
            home: z.string().describe('数据根'),
        })
        .describe('diy 本体'),
    project: z
        .object({ path: z.string().describe('项目工作目录') })
        .optional()
        .describe('项目（可选：任务/项目都不在仓库里时整节省略）'),
    task: z
        .object({
            uri: z.string().describe('任务 URI'),
            // 任务头字段（含 title/state）：**清单不在此手抄**，从 shared/task-detail.ts 的
            // TASK_HEAD_FIELDS 派生（##322 review R3）—— 三处手抄必漏一处。它们是任务文件
            // frontmatter 的同一份；空串 = 文件头里没有这个键。
            ...TASK_HEAD_SHAPE,
            body: z.string().describe('正文（文件里 frontmatter 之后的部分，首尾空白已去）'),
            dir: z.string().describe('任务目录'),
        })
        .optional()
        .describe('当前任务（**可选**：没有任务概念的宿主 —— 比如 bot —— 整节省略，不要造一堆空串冒充）'),
    cwd: z
        .object({
            path: z.string().describe('工具执行目录'),
            note: z.string().describe('回退原因'),
            isFallback: z.boolean().describe('是否已回退'),
            isTaskDir: z.boolean().describe('是否任务目录'),
            isAppDir: z.boolean().describe('是否 diy 仓库'),
        })
        .describe('工作目录与回退'),
    dirs: z
        .object({
            project: z.string().optional().describe('项目目录（稳定）：这条工作所属项目在哪个仓'),
            home: z.string().optional().describe('专属目录：这个任务自己的记录 / 产物的家'),
            workdir: z.string().optional().describe('本次干活目录（流动）：这次真在哪个目录动手'),
        })
        .optional()
        .describe(
            '目录三层（2026-12-08）：**项目目录 / 专属目录 / 工作目录**。' +
                '只有这三项，**没有「全机 worktree 一览」**——目录名不是归属证据，未登记的目录不是你的',
        ),
    agent_md_chain: z
        .record(z.string(), ChainItemSchema)
        .describe('AGENTS.md 链（键 = 文件路径，逐层；项 { scope: 生效目录, content: 正文 }）'),
    skills: z
        .record(z.string(), SkillSchema)
        .describe('技能清单（键 = 技能名，值 = 一句说明；空则整节跳过）'),
    mounts: z
        .record(z.string().describe('挂载项 id（`namespace:key`，如 `skill:名`）'), z.unknown())
        .optional()
        .describe('挂载的上下文资源（键 = `namespace:key`；值 = 该资源提供的内容；空则整节跳过）'),
    api: z
        .record(
            z.string().describe('域（如 `chat` / `tasks` / `requirements`）'),
            z.string().describe('域用途摘要 + 方法路径（`摘要 — path · path`，如 `房间对话… — chat.chat · chat.wait`）'),
        )
        .optional()
        .describe(
            'code API 清单（RPC 方法，**随契约动态生成**）：run_code 里 `api.<路径>({...})` 调；' +
                '说明 / 参数 / 返回看 `apiHelp("域")` 或 `apiHelp("域.方法")`；全量 `apiHelp()`',
        ),
    history: z
        .string()
        .optional()
        .describe('历史检索指南（10 条固定指令，RFC v2 §11）：找历史先 overview → search → get → related；无结果看 coverage'),
    /**
     * 模版节的**渲染结果**（144「模版即节点」方向的第一步）。
     *
     * 为什么放进 globals：真发（Context Tree 投递）要的不只是 `persona` 的**值**，
     * 而是模版渲染出来的**整节文本** —— identity.md 里有身份行 + 人物行为指令，
     * rules.md 是行为规范，_guard.md 是保命契约（禁止自杀式命令）。它们不在这里，
     * 真发就一样不投（209 review P0-1：真发 system 里 persona/身份/<rules>/<guard> 全 false）。
     * 渲染结果进 globals 而不是在投递处另拼一段：投递构造保持**单一入口**（buildDelivery），
     * 页面结构树/规则表也能看见这三个节点（否则页面上会多出一段"无来源"的文本）。
     */
    identity: z.string().optional().describe('身份节（identity.md 渲染结果；没有模版节的宿主整节省略）'),
    rules: z.string().optional().describe('规范节（rules.md 渲染结果；同上）'),
    guard: z.string().optional().describe('保命契约（_guard.md 渲染结果；同上）'),
    /**
     * 真发请求的**流量日志**（用户 2026-10-15）。
     *
     * 为什么进变量树：「我自己的东西在哪、怎么找」是**稳定**信息（只在换天时变文件名），
     * 模型才能自查"我上一步到底发出去了什么"——上下文树主要是给模型**定位**信息用的。
     * **值只有 `file` 一个字段**；路径规则 / 定位命令 / 字段表全在 `.describe()` 里，
     * 派生进信封的 `help.reqlog`（值节点里禁出现解释性字段：一条信息只在一处，见 envelope.ts）。
     * 行号给不出来：那条记录是请求发出**之后**才落盘的（UI 侧由流量日志反查）。
     */
    reqlog: ReqlogSchema.optional().describe('流量日志位置（可选：没有该机制的宿主整节省略）'),
    /**
     * **房间上下文**（##377 第 26 刀）：这一轮该看到的房间成员 + 近期别人的发言。
     *
     * 为什么拆成 `members` / `recent` **两个原子单元**：runtime 的增量判定是
     * `renderedHash` **按 place 逐条比**（`shared/context/projection.ts`）—— 合成一个单元时，
     * 成员改个名就会把整段 recent 重发一遍 diff（白烧 token、把上下文变成高频消息流）。
     *
     * 为什么不是一段拼好的中文：值是**结构化数据**，拼装归模版层（信封由通用渲染器出 YAML）。
     * 拼好的话既没法裁、也没法 diff，还会退化成"与正文不可区分的机制文本"（压缩会当人话改写）。
     *
     * 缺席（`undefined`）= 这个任务没有房间（从没开过任务页、也没被投递过）⇒ 单人任务逐字不变。
     */
    /**
     * **事实库投影**（##404 待办 4）：任务库 + 项目库已解析后的值。
     *
     * 为什么进变量树而不是在投递处拼一段文本：与 identity / rules 同理 ——
     * 拼好的文本既看不见（上下文树页无节点）、也没法 diff（改一条 = 整段重发），
     * 还会退化成"与正文不可区分的机制文本"（压缩会当人话改写）。
     *
     * 为什么给**已解析值**而不是变体列表：让 agent 读到 `18888` 却不知道自己在哪个
     * 环境，就会把 production 的端口当成 lab 的。故条目带 `resolvedBy` / `variants`，
     * 由它自己判断要不要追问（`diy2 facts get <路径>#<小节>`）。
     *
     * 为什么 claim 作 map 的 key 而不是数组里的 id 字段：`id` 可派生（= `subject#aspect`），
     * 数组形式每个元素都要重复一遍 subject 与 aspect，且引用起来要遍历。
     *
     * 缺席（`undefined`）= 这个任务既没有任务级库、也没有项目级库 ⇒ 与未接入前逐字不变。
     */
    facts: z
        .object({
            algorithm: z
                .enum(['yaml-nested', 'flat-gid', 'md-list'])
                .describe('投影算法：yaml-nested（缺省）/ flat-gid / md-list'),
            env: z.string().describe('解析变体用的环境（`DIY_ENV`）：production / development / test'),
            task: z
                .record(z.string(), FactsCellSchema)
                .optional()
                .describe('任务级库的已解析值（claim → 值），优先级最高'),
            global: z
                .record(z.string(), FactsCellSchema)
                .optional()
                .describe('设备级库（`~/.diy2/knowledge/`）的已解析值；同名 claim 时项目库优先'),
            project: z.record(z.string(), FactsCellSchema).optional().describe('项目级库的已解析值（跨任务共享）'),
            text: z.string().optional().describe('仅 `md-list` 算法：整份投影的 markdown 表（此时 task/project 缺席）'),
            omitted: z.number().describe('因预算被裁掉的条目数；>0 时用 `diy2 facts status` 看还有哪些'),
            omittedClaims: z
                .array(z.string())
                .optional()
                .describe('被裁掉的 claim 采样（≤5 个）；用 `diy2 facts get <路径>#<小节>` 取回全文'),
            overhead: z
                .number()
                .optional()
                .describe(
                    '包装开销（字节，不计入预算）：`<claim>: {value,resolvedBy,variants}` 外壳本身。`omitted > 0` 才是真的装不下',
                ),
            problems: z
                .array(
                    z.object({
                        gid: z.string().describe('哪一条（`<ns>:<claim>`）'),
                        code: z.string().describe('机器码（`facts/*`）'),
                    }),
                )
                .describe('真问题：冲突 / 库内缺 claim。空数组 = 正常'),
        })
        .optional()
        .describe('事实库投影（没有库时缺席）'),
    /**
     * **知识库索引**（##404）：知识库里**有什么**，正文不进上下文。
     *
     * 为什么必须有这一段：AGENTS.md 链占 system 81%（28.3 KB）且全量常驻，其中一大半是
     * 「不查也行、查了才用得上」的说明性内容（三方源码位置、术语表、异常三档判据…）。
     * 把那些迁进知识库、链上只留指针后，agent 仍要知道**有库、库里有什么**才谈得上"按需查"
     * —— 这一段就是那个索引，也是迁移的**前提**（先给索引、再删正文，否则能力直接丢失）。
     *
     * 真源是 `.diy/knowledge/` 下的 md **文件树**（2026-11-07 `63a5a0dc` 换的：
     * 861 次写入 / 20 次读取 ⇒ 放弃 yaml 事实库，改为模型本来就会用的 md 文件）。
     * 形状：**路径 → 一句说明** 的 map（2026-12-16 用户裁：目录即 key，每项一个动态单元）。
     * 字节量只随目录/文件数增长（≈ 1.5 KB），要内容就按路径 `diy2 facts brief` / `read`。
     *
     * ⚠ 形状必须与 `context-providers.ts` 的 `kbProvider` 一致（##519 事故：那边换成 md 真源后，
     * 这里仍是 `{claims, entries:[{subject,claims,ns}]}`，项目库一有数据 `assembleFromProviders`
     * 的 `parse` 就炸，整轮 LLM 请求起不来 —— 回归用例 `tests/core/kb-provider-schema.test.ts`）。
     */
    kb: z
        .record(
            z.string().describe('相对知识库根的路径；折叠目录以 `/` 结尾（如 `app/`），单文件如 `level/level.md`'),
            z.string().describe('这个目录 / 文件讲什么（目录项含文件数、可查名与 `brief <目录>` 去路）'),
        )
        .optional()
        .describe('知识库索引（路径 → 说明；目录即 key；没有库时缺席）'),
    /**
     * **仓库文档索引**（2026-12-16 用户裁）：`docs` 根下的**一级目录 / 根 md 文件** → 篇数 / 标题。
     *
     * 为什么不再逐篇列 `docs/plans` 的文件（旧形，12.5 KB）：① 只扫 `docs/plans`，docs 根下
     * 别的目录根本看不见；② 篇数随开发线性涨。现在目录就是 key，逐篇去看用 `fd` / `read`。
     *
     * 缺席（`undefined`）= 这个仓库没有可索引的文档 ⇒ 与未接入前逐字不变。
     */
    docs: z
        .record(
            z.string().describe('docs/ 下的一级目录名（如 `plans`）或根上的 md 文件名'),
            z.string().describe('目录 →「N 篇（最新 YY-MM-DD）」；文件 → 标题（首个 `#` 行）'),
        )
        .optional()
        .describe('仓库文档索引：docs 根下的一级目录 / 文件（逐篇去看就 `fd docs/<目录>` / `read`）'),
    journal: z
        .object({
            entries: z
                .array(
                    z.object({
                        at: z.string().describe('发生时刻（本地 ISO，带偏移）'),
                        kind: z.enum(['decision', 'pitfall', 'review', 'progress', 'learn']).describe('日志种类'),
                        text: z.string().describe('一句结论（事件句；不是流水账）'),
                    }),
                )
                .describe('最近的任务日志（时间正序；上限 24 条）'),
        })
        .optional()
        .describe('任务日志（append-only 的决策/踩坑/评审）：没有记录时整节缺席'),
    /**
     * **未完成批次**（2026-12-16 用户裁：以批次为中心）：map，key = 批号。
     *
     * 只列未收的批（状态按内容派生：not_started / in_progress / awaiting_accept）——
     * 每个批是一个动态单元（`batches['1']`），改哪批发哪一条增量。全量（含已收）用批次 API 查；
     * 2026-12-20 起可多条批同时进行中（没有唯一 active）。
     */
    batches: z
        .record(
            z.string().describe('批号（`1` / `2`…，人话里叫「批 2」）'),
            z.object({
                title: z.string().describe('这批的一句话'),
                status: z
                    .enum(['not_started', 'in_progress', 'awaiting_accept'])
                    .describe('派生：未开始 / 进行中（还有 open 需求）/ 待验收（需求全 done）'),
                requirements: z
                    .array(
                        z.object({
                            id: z.string().describe('需求 id（工具参数用它）'),
                            number: z.number().int().describe('给人看的号（`#3`）'),
                            requirement: z.string().describe('需求首行短形态'),
                            status: z
                                .enum(['open', 'done', 'closed'])
                                .describe('open = 未完成；done = bot 标完成（打勾）；closed = 人验收过'),
                        }),
                    )
                    .describe('这一批是哪几条（**有序 = 做的顺序**）'),
                plan: z.string().optional().describe('这几条怎么做（整批一份；bot 的内部记录）'),
                todos: z
                    .array(
                        z.object({
                            id: z.string().describe('todo id'),
                            text: z.string().describe('一件要做的事'),
                            done: z.boolean().describe('做完了没有（bot 的内部记录）'),
                        }),
                    )
                    .optional()
                    .describe('bot 的内部待办（内部记录，不挡验收）'),
                memo: z.string().optional().describe('bot 的记事本（防压缩忘事，随时写一两句）'),
                accept: z.string().optional().describe('一次把这几条都验掉的那段操作'),
                invariant: z.string().optional().describe('跨条硬约束（这批里任何一条都不能破）'),
                git: z
                    .object({ worktree: z.string(), branch: z.string(), pr: z.string() })
                    .optional()
                    .describe('这批活落在哪个 git 现场'),
                notes: z
                    .array(
                        z.object({
                            id: z.string().describe('批注 id（`n1` / `n2`…）'),
                            text: z.string().describe('人写的「哪里不行」'),
                            state: z.enum(['todo', 'check']).describe('todo = 等你改；check = 你改完了、等人复查'),
                            reply: z.string().optional().describe('bot 的答复（改在哪）'),
                        }),
                    )
                    .optional()
                    .describe('人的意见（只给没收掉的）：批注挂整批；没收掉会挡住验收'),
                notesPending: z.number().int().optional().describe('还没收掉的批注条数（>0 时验收会被拒）'),
            }),
        )
        .optional()
        .describe('未关闭批次按批号成 map（状态派生）—— 需求都在批里；已收的批不在上下文里'),
    /** 账本汇总（2026-12-16）：条数 + 提醒 hint（全量需求在 `batches` 里） */
    requirements: z
        .object({
            counts: z
                .object({ open: z.number().int(), done: z.number().int(), closed: z.number().int() })
                .optional()
                .describe('需求条数（按状态：open / done / closed）'),
            hint: z
                .string()
                .optional()
                .describe('账本提醒（B 档）：账本空 / 进行中批还有 open 需求 / 上一轮有人发言 / 这批复等验收'),
        })
        .optional()
        .describe('需求账本汇总（counts + hint）；全量需求在 batches 里。空账本且无 hint 则整节缺席'),
    /**
     * **对话模式开关**（2026-12-19）：普通对话 / Loop 模式。
     *
     * `loop_report` 工具**常驻工具表**（不随模式增删，否则工具指纹变了会触发自动换段压缩），
     * 能不能调用看这里：`enabled: true`（当前在循环轮里）才允许，`false` 调用会报错。
     */
    loop: z
        .object({
            mode: z.enum(['normal', 'loop']).describe('房间对话模式：normal = 普通对话；loop = Loop 模式（自主循环）'),
            enabled: z
                .boolean()
                .describe('开关：true = 当前在循环轮里，允许调用 loop_report；false = 不允许（调用会报错）'),
        })
        .optional()
        .describe(
            '对话模式（普通 / Loop）：loop_report 的调用开关。loop_report 工具常驻（不随模式增删，避免触发压缩）；' +
                '只有 enabled=true 才允许调用，false 调用会报错',
        ),
    chat: z
        .object({
            members: z
                .object({
                    chatId: z.string().describe('对话 id（本任务自己的对话 = 任务 URI；投递轮 = 来源对话）'),
                    name: z.string().describe('房间显示名（任务房间 = #任务号；侧边栏房间 = 实例短名）'),
                    list: z
                        .array(
                            z.object({
                                id: z.string().describe('成员 id（可 @ 寻址的全式）'),
                                name: z.string().describe('显示名（人物名 / 人名）'),
                                key: z.string().describe('此刻真能打中的 @ 键（提示与解析同一份判据）'),
                                main: z.boolean().describe('是否本任务自己的会话主人'),
                            }),
                        )
                        .describe('房间成员（按人先 agent 后排序）'),
                })
                .describe('房间成员：低频单元（谁在房里 / 别名 / 是否主人格；改成员才变）'),
            recent: z
                .object({
                    items: z
                        .array(
                            z.object({
                                from: z.string().describe('发言者的 @ 键'),
                                at: z.string().describe('发言时刻（ISO）'),
                                text: z.string().describe('发言正文'),
                            }),
                        )
                        .describe('自上次以来**别人**的发言（时间正序；不含自己说的、不含正文里这一条）'),
                    omitted: z.number().describe('因上限被省略的更早条数（>0 ⇒ 更早的没带进来）'),
                })
                .describe('房间近期发言：高频单元（有人说话就变；没有新发言时**整个单元缺席**）')
                .optional(),
        })
        .optional()
        .describe('房间上下文（没有房间时缺席）'),
    /**
     * **自量**（##404 / ##9 提案）：agent 自己的钱与窗口 —— 三个**能改变行为**的数。
     *
     * 为什么**只走 user 增量**、绝不出现在 system 里：这些数**每步都变**（`window` 随本步 token、
     * `last` 随上一步、`turn` 随本轮累计），进了 system 段首快照 ⇒ 每步都要重建它，
     * 前缀缓存每步作废（实测 cacheRead 占 92~99%，一改就是几十倍输入成本）。
     * ##520 之后没有 system/runtime 两容器了，这条约束改由**开段时它缺席**实现
     * （`bot-runtime.ts::contextSessionOf` 的 `self: () => engineOf(bot.id)?.selfValue()` ——
     * 建段那一刻 engine 还不存在）—— 它只会以 `vars:` 增量出现。
     *
     * 为什么只这三个：别的（tok/s、per-tool 耗时、chunk 间隔）看得到但无法据此改变决定 ——
     * 纯占字节且稀释注意力（判据在 `shared/context/self.ts` 头注）。
     *
     * 缺席（`undefined`）= 一条数都给不出（新进程首轮首步）⇒ 与未接入前逐字不变。
     * 子项缺席 = **量不到**（不是 0）：`window` 要窗口上限、`last.cost` 要价目表。
     */
    self: z
        .object({
            window: z
                .object({
                    used: z.number().describe('上一步请求的总 token（输入 + 输出）；窗口占用的分子'),
                    limit: z.number().describe('模型窗口上限（tokens）'),
                    ratio: z.number().describe('`used / limit` 百分数（0~100）：>60 就该收尾 / 少堆长输出'),
                })
                .optional()
                .describe('上下文窗口占用（取上一步）；上限未知则缺席'),
            last: z
                .object({
                    cacheHit: z.number().optional().describe('上一步缓存命中率（%）；骤然下跌 = 前缀缓存被打断'),
                    output: z.number().describe('上一步的输出 token（文本 + 思考）'),
                    cost: z.number().optional().describe('上一步金额（USD）；无价目则缺席（不是 0）'),
                })
                .optional()
                .describe('上一步的实际消耗'),
            turn: z
                .object({
                    steps: z.number().describe('本轮已走步数'),
                    cost: z.number().optional().describe('本轮累计金额（USD）；一步都没价目则缺席'),
                    unpriced: z.number().optional().describe('本轮无价目的步数（>0 ⇒ `cost` 只是部分和）'),
                })
                .optional()
                .describe('本轮累计（进程重启不影响：来自本轮现场）'),
        })
        .optional()
        .describe('自量：窗口占用 / 上一步消耗 / 本轮累计（每步都变，只走 user 增量；量不到的子项缺席）'),
});
export type AssembleGlobals = z.infer<typeof AssembleGlobalsSchema>;

/** 变量契约的扁平条目（引擎静态校验用；由 AssembleGlobalsSchema 派生）。
 *  定义在 `@diy-agent/template`：**引擎与宿主共用一份**（引擎校验读它、宿主 fork 出注入值产它）——
 *  在这里再声明一份，引擎新加的字段（如 `dynamicKeys`）宿主侧就看不见。 */
export type { VarSpec } from '@diy-agent/template';

/** 渲染结构 trace 节点（试验场「模版结构树」：每个节点的产出字节 + :if 真假原因 + 迭代次数） */
export type TraceNode = {
    kind: string;
    /** 节点显示名：:if / :for / include / 标签 / 插值 / 文本 / 迭代项 */
    name?: string;
    /** 参数 = 模版里写的（表达式、relpath、字面文本片段） */
    arg?: string;
    /** 值 = 参数求值后的单行紧凑文本 */
    value?: string;
    bytes: number;
    /** 所属模版 body 里的源码区间（点模版结构树 → 高亮模版） */
    src?: { from: number; to: number };
    /** 渲染结果里的字符区间（点模版结构树 → 高亮预览） */
    out?: { from: number; to: number };
    result?: boolean;
    reason?: string;
    children?: TraceNode[];
};
export const TraceNodeSchema: z.ZodType<TraceNode> = z.lazy(() =>
    z.object({
        kind: z.string(),
        name: z.string().optional(),
        arg: z.string().optional(),
        value: z.string().optional(),
        bytes: z.number(),
        src: z.object({ from: z.number(), to: z.number() }).optional(),
        out: z.object({ from: z.number(), to: z.number() }).optional(),
        result: z.boolean().optional(),
        reason: z.string().optional(),
        children: z.array(TraceNodeSchema).optional(),
    }),
);

/** 系统上下文装配结果（真发与预览共用） */
export const AssembledSystemSchema = z.object({
    system: z.string(),
    overBudget: z.object({ used: z.number(), budget: z.number() }).nullable(),
    /** 环境级告警（如未注入 DIY_CLI）：提示词会失真，但不算用户操作错误 */
    warnings: z.array(z.string()),
    /** 结构 trace：仅预览请求时提供（真发不传，省一次分配） */
    trace: z.array(TraceNodeSchema).nullable(),
    /** 本次**实际注入**的 globals 值（「变量值」view 的数据源；随任务/草稿变化） */
    values: z.record(z.string(), z.unknown()),
    /** 变量契约：宿主注入的变量清单（模版作者可用的"输入面"） */
    // 变量契约不再随载荷下发：renderer 直接从 AssembleGlobalsSchema 派生（单一真源，零漂移）
});
export type AssembledSystem = z.infer<typeof AssembledSystemSchema>;

/** 试验场预览响应 = 装配结果 + 仿真请求体 */
export const RequestPreviewSchema = AssembledSystemSchema.extend({
    requestBody: z.record(z.string(), z.unknown()).nullable(),
    requestNote: z.string(),
});
export type RequestPreview = z.infer<typeof RequestPreviewSchema>;
