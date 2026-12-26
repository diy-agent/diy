// src/shared/context/envelope.ts
// 🎯 模型 wire 的**信封**（##310 六轮拍板）：一条消息 = 一份 **紧凑 JSON 对象**，顶层键固定。
//
//   2026-12-23 用户裁：wire 从 YAML 改**紧凑 JSON**（单行、无缩进）——实测 47 条 docs 树
//   JSON 1561 token vs YAML 2 空格 1716（+10%）；YAML 渲染器保留，只给页面看（`toYaml`）。
//
// ── 为什么要有信封（用户原话）──
//   「我同意用**统一格式**发送消息，并**消息本身**也应该是要 zod 注册并生成的描述的」
//   「help 是代码，不更新代码版本是没办法更新的。所以放 sys 可以的」
//
// 于是两个投递位置各是一个信封：
//
//   system 参数（进 `streamText({system})`；段首全量，段内不重建 —— 换段条件见 `session.ts`）
//     help:  ← **唯一的结构说明源**：zod 递归派生（`describeSchema`），禁手写
//     vars:  ← 上下文变量树（**只有这一份**，全量；##520 删掉了 system/runtime 两容器）
//
//   **所有** user 消息（历史 / 本轮 / 轮内增量都用同一形，UI 显示 chat / notify）
//     vars:    ← 变量增量（隐藏）：`[{path:[键,…], set:新值} | {path:[键,…], delete:true}]`
//     notify:  ← 机器事件（可见）：compact / job-done
//     chat:    ← 人 / agent 发言（可见）：{ from, text }
//
//   顺序固定（模型按 JSON 键序读）：vars → notify → chat。
//   一条消息可以只有其中一段：纯控制增量没有 notify/chat（UI 不显示）。
//
//   ⚠️ 头部（system 之后、历史第一条之前）**只放逐字节常量**：前缀缓存按逐字节命中，那里一有
//   每轮变的量，整段历史每轮按 cache miss 计费。`history:` 注记就是反例，已于 ##442 刀 2 删除。
//
// ── 硬规则（用户 2026-10-15 拍板）──
//   1. `help` **只能由 zod 派生**（`desc` = `.describe()`），只允许一小段固定话术
//      （`help.about`）兜住"help 描述不了的总逻辑"。
//   2. **值节点里禁出现解释性字段**（`about` / `source` / `retrieve` / `legend` /
//      `note` / `locate` / `body` 一律取消）→ 解释上移 `help`，值只留**数据**。
//      历史遗留的反例：`historyIndex` 节点整个是解释 → 已删，内容进 `help.history`。
//   3. `vars` 只是信封里的一个键，**不是一种格式**；顶层键增删 → help 自动跟着变（同一份 zod）。
//
// 约定：本文件只放纯函数/常量，禁止 import node:*（renderer 会打进包）。

import { z } from 'zod';
import { describeSchema, pruneSchemaDoc, type SchemaDoc } from './schema/schema-doc.js';
import { deltaChangesOf, emitJsonTraced, renderPaths, subsetOf } from './wire-render.js';
import type { UpdateItem } from './change-policy.js';
import type { ContextPath, ContextTreeState } from './types.js';

/**
 * 信封的**总逻辑**（zod 描述不了的那部分）—— 固定话术，逐条讲清「help 描述不了的事」。
 *
 * 它是**代码**（改这段 = 改发给模型的话术）。⚠️ 但它**不参与** `WIRE_VERSION` 派生
 * （那只由 `wire.ts::WIRE_ENCODING` 的结构语义决定）。
 *
 * 【已决 · 用户 2026-10-15】信封**顶层键集不进 `WIRE_ENCODING`**：加键（`summary` / `from`）
 * 只改「给人/模型看的编排」，**不影响业务**（原子单元 hash 与投递值都没变）——
 * 故 `WIRE_VERSION` 保持不变，免得存量 step 记录集体判「不可比」（UI 全标 incomparable）。
 * 真正该动版本的只有 `WIRE_ENCODING` 里那些**语义**（信封形态、hash 口径、渲染格式）。
 */
function envelopeAboutOf(withUpdates: boolean): string {
    return [
        'JSON 信封：一条消息 = 一份紧凑 JSON 对象（单行、无缩进；没有裸散文；每一段都有自己的顶层键）。',
        '· role:system 的键：identity（你是谁）/ persona（角色与行为指令）/ context（可选情境说明）/',
        '  tools（工具用法）/ conventions（输出约定）/ help（结构说明）/ vars（变量树全量）。',
        withUpdates
            ? '· role:user 的键：vars（增量）/ updates（上下文数据更新事件）/ notify（机器事件）/ chat（人 / agent 发言）。'
            : '· role:user 的键：vars（增量）/ notify（机器事件）/ chat（人 / agent 发言）。',
        '· vars = 上下文变量树（UI 不显示）：全量在 system 消息里；user 里是变更列表 `vars: [{path, set?, delete?}]`：',
        '  path 是键名数组（从变量树根开始；对象键原样写、不转义，数组元素是数字下标）；',
        '  带 set = 把该路径设为给定值（可为 null）；delete:true = 该单元已消失。数组 / map 按整单元替换。',
        ...(withUpdates
            ? [
                  '· updates = 上下文数据变化（**不是新指令**，是环境信息）：op=added/updated/deleted，path=变化的单元，',
                  '  key / value / diff 只带表达变化需要的少量信息；deleted 表示从当前视图移除。',
                  '  仅在影响当前任务时调整计划；否则继续当前任务，不必汇报更新本身。',
              ]
            : []),
        '· notify = 机器事件（UI 显示）：每项必有 kind；text / source / summary 等按 kind 带（compact 只有 source + summary）。',
        '· chat = 人 / agent 发言（UI 显示）：每项 {from, text}，from = human:<名> / agent:<名>。',
        '· 键序固定：system 是 context → tools → conventions → help → vars；',
        withUpdates
            ? '  user 是 vars → updates → notify → chat。`[]` / `{}` = 存在但为空（与「没有这个变量」不是一回事）。'
            : '  user 是 vars → notify → chat。`[]` / `{}` = 存在但为空（与「没有这个变量」不是一回事）。',
    ].join('\n');
}

export const ENVELOPE_ABOUT = envelopeAboutOf(false);

/** 启用 `updates` 段时的 about（u34）：多一行键名与行为句（「不是新指令」） */
export const ENVELOPE_ABOUT_UPDATES = envelopeAboutOf(true);

/**
 * role:system 里的**静态指令段**（与 `help` / `vars` 并列）。
 *
 * 值由 `@diy-agent/agent` 的 `instructionsOf()` 产出（它知道 bot 名字 / 人格 / 工具提示）；
 * 这里只负责它们的**结构说明**（help 由 zod 派生，不手写）。`context` 只在宿主有自由文本
 * 补充时出现（如迁移态说明）。
 *
 * 为什么要有（2026-12-16 用户裁）：system 原来是**手写散文**（身份 / persona / 工具提示 /
 * 输出约定）接在信封前后 —— 整份既不是 YAML 也没法解析，`执行→请求→原始` 里一坨混在一起。
 * 每一段有自己的顶层键之后，整份 system 才是一份可解析的 YAML。
 */
export const SystemSectionsSchema = z
    .object({
        context: z.string().describe('可选的情境说明（如迁移态的当前状态）'),
        tools: z
            .record(z.string(), z.string())
            .describe(
                '工具用法（结构化 map：键 = 主题，如 files / journal / ask / requirements / jobs / vision / run_code / a2ui，每值一条）',
            ),
        conventions: z
            .string()
            .describe('输出约定：产品级写法（回复结构 / 地址 / 代码 / 引用）；与用户风格冲突时以它为准'),
    })
    .describe('role:system 的静态指令段（与 help / vars 并列）');

/** system 静态段的顶层键名（help 按定义序排列时用同一份名单） */
export const SYSTEM_SECTION_KEYS = ['context', 'tools', 'conventions'] as const;

/** 上下文变量树（`system` 消息里是全量；`user` 消息里是增量） */
export const VarsSchema = z
    .record(z.string(), z.unknown())
    .describe('上下文变量树（全量在 system 消息；user 里是变更列表 [{path:[键,…], set?|delete?}]，path 为键名数组）');

/**
 * 历史摘要（作为信封的 `summary` 键；被压缩掉那段的结论）。
 *
 * 为什么是**独立顶层键**（##310 九轮，用户拍板「user.message 里不能加其他任何消息」）：
 * 摘要此前作为**一条普通 user 消息**前置 → `normalizeUserRuns` 把它并进保留首条 user 的正文，
 * 于是自动生成的内容伪装成用户原话（与压缩注记同一个坑）。凡**自动生成**的段一律有自己的顶层键。
 */
export const SummarySchema = z
    .string()
    .describe(
        '被压缩掉的那段对话的**摘要**（上一段会话的结论，由摘要模型生成；仅在摘要功能启用时出现）。' +
            '它只做**背景**：变量树的**当前值**一律看 system 消息的 `vars` 段（每次全量），**不要**为取某个变量的值去翻历史。',
    );

/** 发言者（`from:` 段；只出现在**历史** user 消息上，见 ##422） */
export const FromSchema = z
    .object({
        id: z.string().describe('发言者成员 id（`agent:<名>` / `human:<名>`）—— 谁说的这句话'),
        name: z.string().optional().describe('当时的显示名（房间成员表里的名字）；**取不到就省**（不猜，不编）'),
    })
    .describe(
        '这条历史发言的**发言者**（`from` 段）：只出现在历史 user 消息上，与 `user.message` 并列（不嵌套）。' +
            '**老消息可能没有本段**（那时没记发言者）—— 没有 = 未知，不要当成「同一个人」。',
    );

/** 用户消息（旧信封的 `user` 键；保留只为读老数据，新写入不再产生） */
export const UserEnvelopeSchema = z
    .object({ message: z.string().describe('用户本轮真实发言（原样，未加工）') })
    .describe('旧格式：用户消息（新格式请用 chat）');

/** 一条**可见发言**（`chat` 数组的元素；人 / agent 都走它）。 */
export const ChatItemSchema = z
    .object({
        from: z.string().describe('发言者：human:<名> / agent:<名>（沿用成员 id 词表）'),
        text: z.string().describe('原话（原样，未加工；多行也照原样）'),
        chat: z
            .string()
            .optional()
            .describe('这条是从**别的房间**转过来的：来源房间名（缺省 = 本房间）—— 据此才分得清这句话属于哪边'),
        mentions: z
            .array(
                z.object({
                    kind: z.string().describe('提及类型：task（任务）/ project（项目）'),
                    id: z
                        .string()
                        .describe(
                            '实体 id（任务 task:xxx / 项目 UUID 或旧 proj:xxx）——正文里 mention:<type>:<id> 的 id',
                        ),
                    number: z.number().optional().describe('任务号（kind=task 时的快照）'),
                    title: z.string().optional().describe('名称快照（任务标题 / 项目名）'),
                    status: z.string().optional().describe('状态快照（kind=task：open / closed）'),
                }),
            )
            .optional()
            .describe(
                '正文里提及记号（`[显示](mention:<type>:<id>)`，旧 `@<n>` 仍兼容）的结构化引用——直接知道指哪个实体，不用猜符号；没带 = 这条消息没有提及',
            ),
        refs: z
            .array(
                z.object({
                    type: z
                        .string()
                        .describe('引用概念类型：task / project / global / requirement / batch / skill / gh / path'),
                    id: z.string().describe('实体 id（skill = 技能名；gh = PR 号；path = 仓库相对路径）'),
                    label: z.string().describe('显示快照（正文 `[显示]` 里那段）'),
                    number: z.number().optional().describe('裸号（任务号 / 需求号 / 批号 / PR 号）'),
                    title: z.string().optional().describe('名称快照（任务 / 项目 / global / 批）'),
                    status: z.string().optional().describe('状态快照'),
                    requirement: z.string().optional().describe('需求全文快照（type=requirement）'),
                    desc: z.string().optional().describe('技能说明（type=skill）'),
                    path: z.string().optional().describe('路径（skill 的 SKILL.md / type=path）'),
                    content: z.string().optional().describe('技能正文（type=skill）'),
                    source: z.string().optional().describe('技能原文（type=skill）'),
                }),
            )
            .optional()
            .describe(
                '正文里统一引用记号（`[显示快照](ref:<type>:<id>)`，旧写法兼容）的结构化引用：直接知道指哪个实体；没带 = 这条消息没有引用',
            ),
    })
    .describe('一条可见发言');

/**
 * 一条**机器事件**（`notify` 数组的元素；UI 可见）。
 *
 * 为什么不能只是一个字符串：compact / job-done 各自带**检索与排障要用**的字段
 * （行号区间、文件路径、退出码、输出尾部）—— 拍成散文就只剩正则能读。
 *
 * 形状故意用**扁平单对象**（kind + 全部可选字段）而不是 discriminator union：
 * `help` 由 `describeSchema`（`z.toJSONSchema` + simplify）派生，union 会被压成
 * `{type:"object"}`、字段说明全丢（见 schema-doc.ts）。扁平对象能把每个字段都写进 help。
 */
export const NotifyItemSchema = z
    .object({
        kind: z
            .string()
            .describe('事件类型：compact（会话压缩）/ job-done（后台进程结束）/ step-next（自己安排的下一轮）'),
        text: z.string().optional().describe('一行摘要（可省：compact 用 summary / source，job-done 用排障字段）'),
        // ── kind=compact（##442 最大精简：只有 source + summary） ──
        source: z.string().optional().describe('compact：llm.jsonl 绝对路径（逐行 = 一条消息）'),
        summary: z.string().optional().describe('compact：压缩时已生成的结论；空 = 按 source 自己查'),
        // ── kind=job-done ──
        run: z.string().optional().describe('job-done：run id（全文用 job output <id>）'),
        state: z.string().optional().describe('job-done：终态 exited / failed / killed'),
        exitCode: z.number().nullable().optional().describe('job-done：退出码；null = 无'),
        signal: z.string().nullable().optional().describe('job-done：终止信号；null = 无'),
        durationMs: z.number().optional().describe('job-done：运行时长（毫秒）'),
        command: z.string().optional().describe('job-done：启动命令首行'),
        tail: z.string().optional().describe('job-done：输出尾部（最多 20 行）'),
        truncatedBytes: z.number().optional().describe('job-done：tail 之前被截掉的字节数'),
        // ── kind=step-next ──
        note: z.string().optional().describe('step-next：调用方给的偏离 / 受阻 / 已知问题备注（可选）'),
    })
    .describe('一条机器事件（UI 可见）');

/**
 * 一条**上下文数据更新事件**（`updates` 数组的元素；u34 批 17）。
 *
 * 与 `notify` 的区别：`notify` 说「发生了一件事」（通常要你看），`updates` 说「某个值变了」
 * （环境信息，不必回应；仅在影响当前任务时调整计划）。
 *
 * 同样用**扁平单对象**（zod union 会被 help 派生压扁）。P0 只用到：op / path / value。
 */
export const UpdateItemSchema = z
    .object({
        op: z
            .enum(['added', 'updated', 'deleted'])
            .describe('变化动作：added 新增 / updated 变更 / deleted 从当前视图消失'),
        path: z.string().describe('变化的上下文变量单元路径（与 vars 增量同一口径，如 `journal`）'),
        key: z.string().optional().describe('单元内部的稳定项键（可选；由各单元策略定义）'),
        value: z.unknown().optional().describe('新增 / 变更的少量值（只表达变化需要的那部分）'),
        diff: z.string().optional().describe('updated 时的字段级差异（有就带）'),
        why: z.string().optional().describe('deleted 时的原因（有可靠来源才给）'),
    })
    .describe('一条上下文数据更新事件（上下文数据变化，不是新指令）');

/** 信封顶层键的 zod（唯一真源；`help` 由它 + 各值段 schema 派生，见 `buildHelpDoc`） */
export const EnvelopeSchema = z
    .object({
        vars: VarsSchema,
        updates: z.array(UpdateItemSchema).describe('上下文数据更新事件列表（环境信息，不是新指令）'),
        notify: z.array(NotifyItemSchema).describe('机器事件列表（UI 可见）'),
        chat: z.array(ChatItemSchema).describe('人 / agent 发言列表（UI 可见，按时间顺序）'),
    })
    .describe(ENVELOPE_ABOUT);

/** `help` 块的形状（递归结构文档；值全部由 zod 派生，见 schema-doc.ts） */
export interface HelpDoc {
    about: string;
    [key: string]: unknown;
}

/**
 * 造 `help` 块：**唯一的结构说明源**。
 *
 * 两个容器各给一份结构，且**按该容器实际会出现的 path 裁剪** —— 整份 globals 的结构
 * 对另一侧就是噪音，而且会说谎（"system 里有 skills"）。
 */
export function buildHelpDoc(opts: {
    /**
     * `help.vars` 要描述哪些单元 —— **必须是常量名单**（候选全集），不能是「本轮真出现的那些」。
     *
     * 为何（##442 刀 2 连带修）：help 在 system 段里，而 system 是前缀缓存的第一块。若 help 跟着
     * 「本轮存在哪些 runtime 单元」变，则 a) 可选单元首次出现/消失（`self` 首步还没有、`chat.recent`
     * 没人说话就缺席）就扭一次 system；b) 实测 ##266 第一轮 system 比第二轮少一整块 `self:` 描述。
     * 描述的读者是模型（`缺席 ≠ 0`），写全反而更有用；代价只是一次性多几百字节常量。
     */
    places: readonly ContextPath[];
    /**
     * 各 provider 交上来的**结构说明**（`helpsOf(providers)` 的产物）。
     *
     * 给了就用它 —— 此时 `@diy-agent/context` 不需要知道 zod 的存在，也不需要
     * `AssembleGlobalsSchema`。缺省退回 zod 派生（向后兼容，老调用方不用改）。
     *
     * 2026-11-05 用户裁：「对 context 来讲，zod 还是啥并不重要」——
     * 关键是有一个**中性的结构化描述**，谁生成都行。
     */
    helps?: Record<string, SchemaDoc>;
    /** 启用 `updates` 段（u34）：多输出 updates 的结构说明 + 行为句 */
    updates?: boolean;
}): HelpDoc {
    // `SchemaDoc` 是 `Record<string, unknown>` —— helps 拼起来与产物形状一致，`pruneSchemaDoc` 可直接用
    // 没有 helps ⇒ help 段只剩 about（机制层不再替宿主猜契约长什么样，见 `#18`）
    const globalsDoc: SchemaDoc = opts.helps ?? {};
    const systemDoc = describeSchema(SystemSectionsSchema);
    return {
        about: opts.updates === true ? ENVELOPE_ABOUT_UPDATES : ENVELOPE_ABOUT,
        // system 的静态段（context / tools / conventions）—— zod 派生，不手写。
        ...Object.fromEntries(SYSTEM_SECTION_KEYS.map((key) => [key, systemDoc[key]])),
        // 这里是 **role:system 消息** 里的变量树（全量）；role:user 里的同名键才是增量，
        // 那层语义写在 `about` 里（`VarsSchema` 的 desc 是给增量用的）。
        vars: {
            desc: '上下文变量树（**全量**；在 role:system 消息里）。role:user 里的同名键只带增量',
            ...pruneSchemaDoc(globalsDoc, opts.places),
        },
        ...(opts.updates === true
            ? {
                  updates: describeSchema(
                      z
                          .array(UpdateItemSchema)
                          .describe(
                              '上下文数据更新事件列表（数据变化通知，不是新指令）：op=added/updated/deleted，path=变化的单元；value/diff 只带表达变化需要的少量信息',
                          ),
                  ),
              }
            : {}),
        notify: describeSchema(
            z
                .array(NotifyItemSchema)
                .describe('机器事件列表（UI 可见）。kind=compact 压缩；kind=job-done 后台进程结束。'),
        ),
        chat: describeSchema(z.array(ChatItemSchema).describe('人 / agent 发言列表（UI 可见，按时间顺序）。')),
    };
}

/**
 * 信封的**顶层键名**（`ENVELOPE_ABOUT` 第一行那份名单；`isEnvelopeText` 的判据也用它）。
 *
 * 旧键（runtimeDiff / summary / from / user）保留：历史块里可能还存着老格式，
 * 判据必须认出它们，否则会被 `normalizeUserRuns` 合并成「YAML + 裸文本」。
 */
export const ENVELOPE_TOP_KEYS = new Set([
    'help',
    'vars',
    'system',
    'runtime',
    'runtimeDiff',
    'summary',
    'from',
    'user',
    'updates',
    'notify',
    'chat',
]);

/**
 * 解析一段 **JSON 信封文本**（紧凑 JSON 对象）；不是 JSON 对象 → `null`。
 *
 * 只看首字符 `{` 再 `JSON.parse`，失败吞掉（信封是自产的；解析失败 = 老 YAML 信封或用户正文）。
 */
export function parseEnvelopeObject(text: string): Record<string, unknown> | null {
    const t = text.trim();
    if (!t.startsWith('{')) return null;
    try {
        const v = JSON.parse(t) as unknown;
        if (v === null || typeof v !== 'object' || Array.isArray(v)) return null;
        return v as Record<string, unknown>;
    } catch {
        return null;
    }
}

/** JSON 对象是不是**信封**（有顶层键且全在名单里） */
function isEnvelopeObject(obj: Record<string, unknown>): boolean {
    const keys = Object.keys(obj);
    return keys.length > 0 && keys.every((k) => ENVELOPE_TOP_KEYS.has(k));
}

/**
 * 这段文本是不是**一份信封**（自占顶层键的自动生成段）？
 *
 * 现行形态：紧凑 JSON 对象（顶层键全在白名单里）。legacy 形态：**首个非空行**就是信封顶层键
 * `<key>:`（顶格无缩进，键在白名单里；存量历史里还有）。
 * 干什么用（##421）：`normalizeUserRuns` 据此**不合并**信封消息 —— `summary:` 等自动生成段若被
 * 并进相邻 user，就又是一坨「自动生成的元数据伪装成用户原话」（##310 八轮坑）。
 */
export function isEnvelopeText(text: string): boolean {
    // 现行形态：紧凑 JSON 信封
    const obj = parseEnvelopeObject(text);
    if (obj !== null) return isEnvelopeObject(obj);
    // legacy 形态：YAML 信封（首行就是顶格顶层键；存量历史里还有）
    for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        if (line !== line.trimStart()) return false; // 首行缩进 ⇒ 是普通正文，不是信封
        const m = /^([A-Za-z][A-Za-z0-9_]*):(\s|$)/.exec(line);
        return m !== null && ENVELOPE_TOP_KEYS.has(m[1]!);
    }
    return false;
}

/**
 * 把若干**顶层键片段**（各自是 `k:` + 缩进正文的一段 YAML）与可选的 `user:` 段拼成**一份**合法 YAML。
 *
 * 硬规则（##310）：消息里一切**自动生成**的段（`summary:` 摘要、`vars:` 变量树）
 * 都必须有**自己的顶层键名**，与用户真话（`user.message`）泾渭分明 —— 混进 `user.message`
 * 会被模型当成"用户的任务内容"去处理（tasks/5 实测：模型为此多烧 3 次 bash、5.6 万 prompt token）。
 *
 * 为什么不各自发一条消息：`normalizeUserRuns` 必然把相邻 user 合并（多家 provider 拒连续
 * 同角色），合并出来是「YAML + 裸文本」—— 不是 YAML 也不是对话。自己合成一份才可控。
 */
export function tailEnvelope(parts: readonly string[], userText?: string): string {
    // 各段都是 JSON 信封片段（对象）→ 合到一份对象里；空段跳过
    const merged: Record<string, unknown> = {};
    for (const p of parts) {
        if (!p.trim()) continue;
        const obj = parseEnvelopeObject(p);
        if (obj !== null) Object.assign(merged, obj);
    }
    if (userText !== undefined) merged['user'] = { message: userText };
    return JSON.stringify(merged);
}

/**
 * 把摘要渲染成信封里的一个**顶层键片段**（`summary:` 一段；空文本 → 空串 = 不投递）。
 * 见 `SummarySchema` 头注：摘要是**自动生成的段**，必须有自己的顶层键，不进 `user.message`。
 */
export function renderSummaryPart(text: string): string {
    if (!text.trim()) return '';
    return JSON.stringify({ summary: text });
}

/** 一条发言的**发言者**（`from:` 段的值；见 `FromSchema`） */
export interface Speaker {
    id: string;
    /** 显示名（取不到就省 —— 不猜、不编，见 `FromSchema`） */
    name?: string;
}

/**
 * 历史 user 消息的 `from:` 段（顶层键，与 `user.message` **并列** —— 见 ##422）。
 *
 * 为何不用 `user.message` 前缀而另立顶层键（与 `summary:` 同一条硬规则）：
 * 自动生成 / 机器携带的段一旦写进 `user.message`，模型会把它当**用户的任务内容**去处理。
 */
export function renderFromPart(speaker: Speaker): string {
    const v = speaker.name ? { id: speaker.id, name: speaker.name } : { id: speaker.id };
    return JSON.stringify({ from: v });
}

/**
 * 重放历史时要剥掉的**控制段**：变量树（`vars:`；legacy `system:` / `runtime:` / `runtimeDiff:` 一并剥）。
 *
 * 为什么只剥这些（##422 用户口径）：「信封是只清理 runtime 消息，不是把所有线索性消息
 * 都丢弃，因为不是所有信封字段都是 runtime 变量」—— `from:`（谁说的）/ `summary:`
 * 哪些行）都是**线索**，重放必须留着；变量段是**每步全量的当前值**，重放只会浪费字节
 * 并把旧值伪装成现状（与 `ENVELOPE_ABOUT` 那条「历史压缩不影响变量树」同一条道理）。
 *
 * legacy 键仍然剥：存量块里还存着老格式的信封（升级前的 `system:` / `runtime:`）。
 */
export const CONTROL_TOP_KEYS: ReadonlySet<string> = new Set(['vars', 'system', 'runtime', 'runtimeDiff']);

/** 顶格 `key:` 行（信封顶层键的形态；与 `isEnvelopeText` 同一把尺） */
const TOP_KEY_RE = /^([A-Za-z][A-Za-z0-9_]*):(\s|$)/;

/**
 * 这段文本里**有没有**这个顶层键段（顶格 `<key>: ...`；块标量里的同名行不算）。
 *
 * 干什么用（##422）：块里存的那段本身就是信封时（重放）要看它自己带不带 `from:` —— 带了就
 * 不重复加（同一份 YAML 里两个 `from:` 是非法重复键），没带就补到顶层。
 */
export function hasTopLevelKey(text: string, key: string): boolean {
    const obj = parseEnvelopeObject(text);
    if (obj !== null) return Object.prototype.hasOwnProperty.call(obj, key);
    return text.split('\n').some((l) => TOP_KEY_RE.exec(l)?.[1] === key);
}

/**
 * 从一条**历史消息**里剥掉控制段（`vars:`；legacy `system:` / `runtime:` / `runtimeDiff:`），其余**逐字保留**。
 *
 * 判据（单测钉住）：
 *   · 是信封（首个非空行是顶格的信封顶层键）**且**带顶格 `user:` 段 ⇒ 才是「我们的消息形态」，
 *     动手剥；剥完 `from:` / `summary:` / `user:` 一个不少、`runtime` 一个不留。
 *   · 否则（裸文本、首行缩进、用户自己粘贴的一段 YAML 没有 `user:`）⇒ **原样返回**，
 *     逐字不变 —— 剥错用户正文比少剥一段 runtime 严重得多。
 *   · **幂等**：剥过的再剥仍是同一份字节（各层调用点重复跑也安全）。
 *
 * 为什么按行扫而不真解析 YAML：信封恒由 `toYaml` 产出（块标量必缩进，缩进行不可能被当成
 * 顶层键），为一次重放做解析器（且失败要吞）代价不成比例 —— 与 `isEnvelopeText` 同一取舍。
 */
export function stripRuntimeSections(text: string): string {
    // 现行形态：紧凑 JSON 信封 —— 解析、删控制段、重新落字
    const obj = parseEnvelopeObject(text);
    if (obj !== null) {
        if (!isEnvelopeObject(obj)) return text; // 不是信封 ⇒ 一字不动
        if (!('chat' in obj) && !('notify' in obj) && !('user' in obj) && !('updates' in obj)) return text;
        const keys = Object.keys(obj);
        if (!keys.some((k) => CONTROL_TOP_KEYS.has(k))) return text; // 没有控制段 ⇒ 一字不动
        const out: Record<string, unknown> = {};
        for (const k of keys) if (!CONTROL_TOP_KEYS.has(k)) out[k] = obj[k];
        return JSON.stringify(out);
    }
    // legacy 形态：YAML 信封 —— 按行扫
    // 不是信封（首行就是普通正文 / 首行缩进）⇒ 一字不动
    if (!isEnvelopeText(text)) return text;
    const lines = text.split('\n');
    const keys = lines.map((l) => TOP_KEY_RE.exec(l)?.[1]).filter((k): k is string => k !== undefined);
    // 不是「我们的消息形态」（新形态看 chat / notify；legacy 看 user）⇒ 一字不动：
    // 宁少剥，不剥用户自己粘贴的 YAML（它可能刚好以 `runtime:` 开头）。
    if (!keys.includes('chat') && !keys.includes('notify') && !keys.includes('user') && !keys.includes('updates'))
        return text;
    if (!keys.some((k) => CONTROL_TOP_KEYS.has(k))) return text; // 没有控制段 ⇒ 一字不动（快路）
    const out: string[] = [];
    let skipping = false;
    for (const line of lines) {
        const key = TOP_KEY_RE.exec(line)?.[1];
        if (key !== undefined) skipping = CONTROL_TOP_KEYS.has(key); // 新的顶层键 ⇒ 换段
        if (!skipping) out.push(line);
    }
    return out.join('\n');
}

/** 只拼 `runtime:` + `user:` 的常见形（见 `tailEnvelope`） */
export function appendUserKey(runtimeText: string, userText: string): string {
    return tailEnvelope([runtimeText], userText);
}

export type { SchemaDoc };

// ══════════════════════════════════════════════════════════════════════════
// 信封的**产出**（文本 + 行号映射；真发、预览、domain 投影共用这一处）
//
// 为什么必须共用：system 一段文本有两处消费者（投递构造 `delivery.ts` 与 domain 投影
// `projection.ts`），各造一份必然漂移 —— 而它正是被断言"预览看到的字节就是发出去的字节"的东西。
// ══════════════════════════════════════════════════════════════════════════

/** 信封产出：文本 + path → 行号区间（**键与变量树 path 口径一致**，已剥掉顶层键前缀） */
export interface EnvelopeRendering {
    text: string;
    lines: Record<ContextPath, { from: number; to: number }>;
}

/** 剥掉顶层键前缀（`vars.diy` → `diy`），与变量树 path 口径对齐 */
function strip(lines: Record<ContextPath, { from: number; to: number }>, top: string): EnvelopeRendering['lines'] {
    const out: EnvelopeRendering['lines'] = {};
    for (const [p, sp] of Object.entries(lines)) {
        if (p.startsWith(`${top}.`)) out[p.slice(top.length + 1)] = sp;
    }
    return out;
}

/**
 * **system 信封**：`help:`（zod 递归派生的结构说明）+ `vars:`（变量树全量）。
 *
 * 变量树只留**一份全量**（##520：system / runtime 两容器已删）；之后任何变化都只追加
 * user 增量（`controlDeltaEnvelope`）。于是 system 是**段首快照**，段内不重建（换段只有：
 * 压缩 / help 段变了 / tools 不可控前缀变）—— 前缀缓存命中靠它。
 */
export function varsEnvelope(
    tree: ContextTreeState,
    places: readonly ContextPath[],
    /** help 用名单（候选全集，常量）—— 缺省 = `places`（单侧调用兼容） */
    helpPlaces: readonly ContextPath[] = places,
    /** 各 provider 交上来的结构说明；缺省 = 从 zod 派生（向后兼容） */
    helps?: Record<string, SchemaDoc>,
): EnvelopeRendering {
    return envelopeParts(tree, places, helpPlaces, helps).combined;
}

/** 信封的**分节渲染**（呈现策略用）：`help:` 段 / `vars:` 段 / 两者合一份（现状） */
export interface EnvelopePartsRendering {
    readonly help: EnvelopeRendering;
    readonly vars: EnvelopeRendering;
    readonly combined: EnvelopeRendering;
}

/**
 * 同一份 (tree, places, helps) 的三次渲染，一一对应：
 *   · `combined` = `help:` + `vars:` 一份完整信封（策略 `envelope-in-system`）
 *   · `help`     = 只有 `help:` 段（策略 `help-in-system` 的 system）
 *   · `vars`     = 只有 `vars:` 段（策略 `help-in-system` 的首条 user / `all-in-first-user` 的一部分）
 * 三者必须从同一份 places/helps 算 —— 否则「换策略 ≠ 同一内容换位置」。
 */
export function envelopeParts(
    tree: ContextTreeState,
    places: readonly ContextPath[],
    helpPlaces: readonly ContextPath[] = places,
    helps?: Record<string, SchemaDoc>,
    /** 启用 `updates` 段（u34）：help 多一段 updates 结构说明 + 行为句 */
    updates?: boolean,
): EnvelopePartsRendering {
    const helpDoc = buildHelpDoc({
        places: helpPlaces,
        ...(helps === undefined ? {} : { helps }),
        ...(updates === true ? { updates: true } : {}),
    });
    const vars = subsetOf(tree, places);
    const combined = emitJsonTraced({ help: helpDoc, vars });
    const help = emitJsonTraced({ help: helpDoc });
    const varsOnly = emitJsonTraced({ vars });
    return {
        help: { text: help.text, lines: {} },
        vars: { text: varsOnly.text, lines: strip(varsOnly.lines as never, 'vars') },
        combined: { text: combined.text, lines: strip(combined.lines as never, 'vars') },
    };
}

/** `chat` 数组的元素（人 / agent 发言） */
export type ChatItem = z.infer<typeof ChatItemSchema>;
/** `notify` 数组的元素（机器事件） */
export type NotifyItem = z.infer<typeof NotifyItemSchema>;
/** `updates` 数组的元素（类型真源在 `change-policy.ts` 的 `UpdateItem`，这里只导出 schema） */
export type EnvelopeUpdateItem = z.infer<typeof UpdateItemSchema>;

/**
 * **变量增量**（user 消息里的 `vars:` 一段）。
 *
 * 只列**变化的原子单元**：`[{path:[键,…], set:新值}]`；单元整体消失 ⇒ `{path:[键,…], delete:true}`。
 * `path` 是键名数组（不经点分路径、不转义；见 `deltaChangesOf`）。
 * 数组 / map 按整单元替换 —— 与 `changelog.ts` 的「原子单元、数组不下钻」同一口径。
 *
 * 空 paths → 空串（调用方不注入）。
 */
export function controlDeltaEnvelope(
    tree: ContextTreeState,
    paths: readonly ContextPath[],
    /** `updates` 段的条目（u34）：有则与 vars 同条、键序 vars → updates */
    updates?: readonly UpdateItem[],
): EnvelopeRendering {
    const sorted = [...paths].sort();
    const up = updates ?? [];
    if (sorted.length === 0 && up.length === 0) return { text: '', lines: {} };
    const parts: Record<string, unknown> = {};
    if (sorted.length > 0) parts['vars'] = deltaChangesOf(tree, sorted);
    if (up.length > 0) parts['updates'] = up;
    const r = emitJsonTraced(parts);
    return { text: r.text, lines: strip(r.lines as never, 'vars') };
}

/**
 * 一份 **user 信封**：变量增量 + notify + chat，按固定键序拼成一份合法 YAML。
 *
 * 为什么自己拼而不交给 `normalizeUserRuns` 合并：它有顺序语义（vars → notify → chat），
 * 而 `normalizeUserRuns` 只会把相邻 user 文本粘起来（粘出来既不是合法 YAML、顺序也丢）。
 */
export function userEnvelope(parts: {
    vars?: Record<string, unknown>;
    updates?: readonly UpdateItem[];
    notify?: readonly NotifyItem[];
    chat?: readonly ChatItem[];
}): string {
    // 键序固定（模型按 JSON 键序读）：vars → updates → notify → chat；空段不出现
    const out: Record<string, unknown> = {};
    if (parts.vars && Object.keys(parts.vars).length > 0) out['vars'] = parts.vars;
    if (parts.updates && parts.updates.length > 0) out['updates'] = parts.updates;
    if (parts.notify && parts.notify.length > 0) out['notify'] = parts.notify;
    if (parts.chat && parts.chat.length > 0) out['chat'] = parts.chat;
    return JSON.stringify(out);
}

/** 只含 `chat:` 的常见形（历史投影 / 本轮输入） */
export function chatEnvelope(items: readonly ChatItem[]): string {
    return userEnvelope({ chat: items });
}

/**
 * 把一条 `notify` 并进已有 user 信封的末尾（不新增消息）。
 *
 * 用途：预检 `tightCap` 又丢了历史时，模型必须知道；但单独 push 一条 user 会多一条消息、
 * 改前缀。并进末条 user 的 `notify` 段，键序仍是 vars → notify → chat。
 */
export function withNotify(text: string, item: NotifyItem): string {
    if (!text.trim()) return userEnvelope({ notify: [item] });
    const obj = parseEnvelopeObject(text);
    if (obj !== null) {
        // 现行形态（JSON）：插在 vars 之后、chat 之前，其余键原样带上
        const out: Record<string, unknown> = {};
        if ('vars' in obj) out['vars'] = obj['vars'];
        if ('updates' in obj) out['updates'] = obj['updates'];
        out['notify'] = [...(Array.isArray(obj['notify']) ? (obj['notify'] as unknown[]) : []), item];
        if ('chat' in obj) out['chat'] = obj['chat'];
        for (const [k, v] of Object.entries(obj)) if (!(k in out)) out[k] = v;
        return JSON.stringify(out);
    }
    // legacy YAML 信封：字符串插段（老快照重放时还会走到）
    const block = userEnvelope({ notify: [item] });
    if (text.startsWith('chat:')) return `${block}\n${text}`;
    const at = text.indexOf('\nchat:');
    if (at >= 0) return `${text.slice(0, at + 1)}${block}\n${text.slice(at + 1)}`;
    return `${text.trimEnd()}\n${block}`;
}

/** 变量树的**纯数据**部分（不带 help 段）—— golden 比对 / 调试用 */
export function dataText(tree: ContextTreeState, places: readonly ContextPath[]): string {
    return renderPaths(tree, places);
}
