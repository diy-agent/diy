// system-context.ts —— 房间 agent 的**规则上下文**：走 @diy-agent/context 的会话门面。
//
// 为什么不再手拼字符串（2026-11-20）：diy 之前只有「你是 X」+ persona + 工具提示，
// 规则（worktree / GPG / 验证入口）一条都进不来。上一版（#503）把 chain + kb 拼成一个
// system 字符串 —— 能看见规则，但**没有变量树**：任务正文、status 一变只能重建 system
// （前缀缓存全废），也没法做增量 / diff。
//
// 现在：provider 提供**结构化值**，`createContextSession` 负责 system 快照与 user 增量。
// 这一步是任务接入（body / status / journal / docs）的前置。
//
// 三条判据（与 diy-app / bot 同口径）：
//   · 链从 cwd 爬到 `$HOME`（不进 `/`、不进 `/Users`）；外层在前、最深处最特化
//   · `<home>/AGENTS.md`（应用级）在链首；home 不传 = 没有应用级规范
//   · 文档只投索引（挂载目录树：path + size + desc），正文按需 `read` / `rg`

import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';

import { agentsChain } from '@diy-agent/agents-chain';
import {
    createContextSession,
    DEFAULT_PRESENTATION_STRATEGY,
    childPathOf,
    mechanismHelp,
    type ContextPath,
    type ContextProvider,
    type ContextSession,
    type DeltaSnapshot,
    type MountLayer,
    type PresentationStrategy,
} from '@diy-agent/context';
import { createSkillCatalog, skillRoots, type SkillCatalog } from '@diy-agent/skills';
import { localTimeText } from '@diy-agent/time';
import { guardProvider } from '@diy-agent/tools';

import type { ApiHelpItem } from '@diy-agent/code-runtime';

import type { JournalEntry } from './db';
import { AssembleGlobalsSchema } from './globals-schema';
import { OUTPUT_CONVENTIONS, type SelfValue, type ToolsHint } from '@diy-agent/agent';
import { worksContextValue, type WorksContextSource } from '@diy-agent/work';
import { watchedValue } from './watch-cache';
import { docsMountsProvider } from './docs-mounts';

/** 房间上下文需要的 spec 形状（只读；与 `Chat` 结构兼容） */
export interface ChatContextSpec {
    readonly id: string;
    readonly type: string;
    /** 类型特有数据：容器的名字也在这里（task → `title`，project → `name`） */
    readonly data: Record<string, unknown>;
}

/**
 * 容器名：房间自己没有名字，名字跟着容器走（2026-11-22 裁，见 protocol 的 Chat）。
 * task 用 `data.title`、project 用 `data.name`；都没有才退 id（插件容器可能不取名）。
 */
function containerName(spec: ChatContextSpec): string {
    const text = (key: string): string => (typeof spec.data[key] === 'string' ? (spec.data[key] as string).trim() : '');
    return text('title') || text('name') || spec.id;
}

export interface ChatContextOptions {
    readonly spec: ChatContextSpec;
    /** 房间的工作目录（`data.dir`） */
    readonly cwd: string;
    /**
     * 现行工作目录 + 回退 / 缺失说明（2026-12-31，Work #304 u2）：**每步现取** ——
     * worktree 改名 / 删除后上下文能标「目录不存在」并跟上最新 worktree。
     * 不传 = 只用 `cwd`，本层会做一次目录存在检查。
     */
    readonly cwdInfo?: () => { path: string; note?: string; isFallback?: boolean } | undefined;
    /** 应用数据根（diy = 实例 home）：应用级 AGENTS.md 从这里取 */
    readonly home?: string;
    /** 全局 skills 根；缺省 `~/.agents`（测试可指向临时目录） */
    readonly skillsRoot?: string;
    /** custom 技能目录（rank 300）：app 自己的技能目录 / diy.yaml 的 `skills.customDirs` / SDK 传入 */
    readonly customDirs?: readonly string[];
    /** 重启恢复：上次落盘的变量树快照（user 增量比较的 cursor） */
    readonly initialSnapshot?: DeltaSnapshot | null;
    /** 重启恢复：上次真发的 system 信封（help + vars）—— 同段直接逐字复用 */
    readonly initialSystem?: string;
    /** 呈现策略（缺省 envelope-in-system）；切换策略 = 换段 */
    readonly presentation?: PresentationStrategy;
    /** 重启恢复：上次的呈现策略 / help 指纹 / 段首首条 user 消息 */
    readonly initialPresentation?: PresentationStrategy;
    readonly initialHelpSig?: string;
    readonly initialUser?: string | null;
    /** 可挂载上下文资源（u15）：挂载层（不传 = 这个房间没有 mounts 节） */
    readonly mounts?: MountLayer;
    /** 任务日志（append-only）：由宿主给取数函数；不传 = 不投 journal 节 */
    readonly journal?: () => readonly JournalEntry[];
    /**
     * `vars.journal` 每条的 `writer` 显示串（2026-12-31，Work #304 u1）。
     * 入参 = 日志行里存的 writer（bot id 或 human / system 这类记号；存量日志为 undefined）。
     * 不传 = 有 writer 原样显、没有的标「他人写」—— 不会把不明作者的日志认成「我写的」。
     */
    readonly journalWriter?: (writer: string | undefined) => string;
    /** 进行中 Work 的 map（`works` 一节的唯一账本上下文）：宿主给取数函数；不传 = 不投这节 */
    readonly works?: () => WorksContextSource | undefined;
    /**
     * 身份（人物名 + 行为指令）：**现取**（改 persona 要能进增量）—— 进 `vars.identity`。
     * 2026-12-16 u28：原来这节在 system 顶层 `identity` / `persona`（u33），用户裁定搬回
     * 模版节 `vars.identity`（一个字符串：身份句 + 人物指令）。不传 = 不投 identity 节。
     */
    readonly identity?: () => { readonly name: string; readonly persona?: string } | undefined;
    /** 房间成员（@ 键 / 是否主人格）：不传 = 不投 chat 节 */
    readonly members?: () => readonly { id: string; name: string; key: string; main: boolean }[];
    /**
     * 自量（窗口占用 / 上一步消耗 / 本轮累计）：**每步现算**，所以拿一个取数函数。
     *
     * 为什么会话层给、而不是这里现读：三个数全在 `TurnEngine` 里（`lastUsage` /
     * `stepUsages` / `windowTokens`），房间只是转手。给不出（新进程首步）= `undefined`
     * ⇒ 整节缺席，与未接入前逐字不变。
     */
    readonly self?: () => SelfValue | undefined;
    /**
     * 目录的头两项：**项目目录 / 专属目录**（工作目录就是 `cwd.path`，不重复投 —— Work #328 u1）。
     *
     * 为什么要它（2026-12-08 用户裁）：`worktrees` 节删掉之后，模型连「这次该在哪个目录动手」
     * 都只能从 `cwd` 一处推；而「项目在哪」「这个任务自己的记录放哪」是两件不同的事：
     * 前者稳定、后者是产物的家。两项分开投，模型才不用猜（##213/214）。
     */
    readonly dirs?: { readonly project?: string; readonly home?: string };
    /**
     * code API 清单的来源（`apiHelp` 的同一份契约清单）：`api` 单元就是它生成的。
     * 不传 = 不投 `api` 节（测试 / 无 code 宿主的房间）。
     */
    readonly apiHelp?: () => readonly ApiHelpItem[] | undefined;
    /**
     * 工具用法说明（tools 单元的值，2026-12-27 起是普通 provider）：逐轮现算 ——
     * 改了工具/提示词走 updates，不再重写 system。
     */
    readonly toolsHint?: () => ToolsHint | undefined;
    /** 情境说明（context 单元的 vars，如 A2UI 模式提示）；不传/空 = 该 provider 只出 help */
    readonly systemNote?: () => string | undefined;
    // 2026-12-25 用户裁：Loop 停用 —— `vars.loop` 不再注入（选项与 provider 已去；恢复时从 git 历史解回）。
    /**
     * 任务上下文扩展（上层贡献者，如委派的 parent / children）：合并进 `vars.task`。
     * 不传 = 不注入任何扩展字段（与接入前逐字不变）。
     */
    readonly taskExtensions?: () => Record<string, unknown> | undefined;
}

/** 从 cwd 到 `$HOME`（含）的目录；cwd 不在 home 下时只取自己 */
function ancestorDirs(from: string): string[] {
    const out: string[] = [];
    const home = resolve(homedir());
    let at = resolve(from);
    const underHome = at === home || at.startsWith(home + sep);
    for (;;) {
        out.push(at);
        if (!underHome || at === home) break;
        const parent = resolve(at, '..');
        if (parent === at) break;
        at = parent;
    }
    return out;
}

/**
 * 任务日志（append-only）：宿主给取数函数；空 = 整节缺席。
 *
 * entries 是 **map（键 = seq）** 而不是数组（Work #328 u1，2026-12-31）：
 * 数组按**下标** diff，满 24 条后每追加一条、最早那条被挤出 → 24 个下标全部位移 →
 * 整份 ~9KB 全部重发（实测单条更新 9282B / 53 处变更）。键 = seq 后：追加只发 1 条 set、
 * 淘汰只发 1 条 delete（旧条目的键不动）。JSON 数字键按升序枚举 ⇒ 仍是时间正序。
 */
function journalProvider(
    get?: () => readonly JournalEntry[],
    writerLabel?: (writer: string | undefined) => string,
): ContextProvider {
    return {
        key: 'journal',
        provide: () => {
            const entries = get?.() ?? [];
            if (entries.length === 0) return undefined;
            return {
                entries: Object.fromEntries(
                    entries.map((entry) => [
                        String(entry.seq),
                        {
                            // 2026-12-21 用户：日志里的时间要人能直接读懂（本地时区）—— 不用 ISO 数字串
                            at: localTimeText(new Date(entry.at)),
                            kind: entry.kind,
                            text: entry.text,
                            // 2026-12-31 Work #304 u1：每条日志带作者 —— 防 owner 与 worker 互相误认待办
                            writer: writerLabel === undefined ? (entry.writer ?? '他人写') : writerLabel(entry.writer),
                        },
                    ]),
                ),
            };
        },
    };
}

/**
 * `vars.works`（2026-12-28 u74）：**唯一账本上下文** —— 进行中（open）的 Work map（key = Work 号）。
 * 2026-12-28 u80 去聚焦：全部 open Work 平权（没有 focused 标志；工具显式传条目里的 `id` 作 workId）；
 * 归档（closed）的 Work 整项不在 map 里（归档 = 不再进 context）。
 */
function worksProvider(get?: () => WorksContextSource | undefined): ContextProvider {
    return {
        key: 'works',
        provide: () => {
            const src = get?.();
            if (src === undefined) return undefined;
            return worksContextValue(src);
        },
    };
}

/**
 * 自量（`self` 节）：窗口占比 / 缓存命中率 / 本轮花费（Work #328 u1 瘦身：只剩能改变决定的数）。
 *
 * **为什么它是唯一每步都变的单元，却必须投**：模型看不到窗口占用，就不会主动收尾
 * （2026-12-09 用户：「self、chain/skills 应该进 vars，符合一般性 agent 形态」）。
 * 代价可控：它很小（≤3 个叶子数），且**不进变更历史**（`PLACE_CANDIDATES` 里
 * `changelog: false`）—— 每步一条 `changed` 会把真变化淹掉。
 */
function selfProvider(get?: () => SelfValue | undefined): ContextProvider {
    return {
        key: 'self',
        provide: () => get?.(),
    };
}

/**
 * 目录三层里的前两项（##213/214）：**项目目录 / 专属目录**。
 *
 * 为什么不从 `cwd` 推：cwd 是「这次在哪儿动手」（流动），而「所属项目在哪个仓」与
 * 「这个任务自己的记录放哪」是另两件事 —— 拿 cwd 代表它们，模型就会把「我在主仓」
 * 当成「这个任务的唯一目录」（就是 2026-12-08 误删 worktree 那个根的上一级）。
 *
 * 取数：任务房的 `data.dir` / `data.taskDir` 在创建时就快照好了（不跨聚合读）。
 */
export function dirsOfChat(input: { spec: ChatContextSpec }): { project?: string; home?: string } {
    const read = (data: Record<string, unknown>, key: string): string => {
        const value = data[key];
        return typeof value === 'string' ? value.trim() : '';
    };
    const pair = (project: string, home: string): { project?: string; home?: string } => ({
        ...(project === '' ? {} : { project }),
        ...(home === '' ? {} : { home }),
    });
    return pair(read(input.spec.data, 'dir'), read(input.spec.data, 'taskDir'));
}

/**
 * 目录：项目目录 / 专属目录（工作目录只在 `cwd.path` —— Work #328 u1 删了重复的 `workdir`）。
 *
 * **只给这两项**，不给「全机 worktree 一览」：后者的 `chat` / `title` 是从目录名数字前缀猜的、
 * `ago` 是 mtime —— 对「另一个房间里的我」同样成立，于是「内容已合入 ⇒ 可以删」有了错误支撑
 * （2026-12-08 真事，见 `DIR_OWNERSHIP`）。归属只能靠登记，不能靠扫盘。
 *
 * 为什么删 `workdir`（Work #328 u1）：它与 `cwd.path` **永远同值**（同一个取数表达式），
 * 目录一换两份同时进 updates（双份字节）；工作目录本来就是 cwd 的职责。
 */
function dirsProvider(opts: ChatContextOptions): ContextProvider {
    return {
        key: 'dirs',
        provide: () => {
            const out: { project?: string; home?: string } = {};
            const project = opts.dirs?.project?.trim() ?? '';
            if (project !== '') out.project = project;
            const home = opts.dirs?.home?.trim() ?? '';
            if (home !== '') out.home = home;
            // 两项全空（没有项目 / 专属目录的房间）= 整节省略，不造空串冒充
            return out.project === undefined && out.home === undefined ? undefined : out;
        },
    };
}

/**
 * code API 清单（2026-12-16 用户裁）：**从 `apiHelp` 的契约清单动态生成**，不写死文本。
 *
 * 为什么动态：手写「动词 → 入口」配方会在方法改名时烂掉（`api.works.create` → `api.chat.create`）；
 * 这份清单来自 `apiHelpOf(diyApi)` —— 契约一变它自动跟（与 tools / skills 同类）。
 * 形状 = 域 →「域用途摘要 — 方法路径」（`chat: "房间对话与运维… — chat.send · chat.wait · …"`），
 * 一域一行（域摘要是 `apiHelpOf({ groupDescOf })` 挂在清单项上的 `groupDesc`，随契约走）；
 * 方法参数与签名不在此展开，用 `apiHelp("域")` / `apiHelp("域.方法")` 按需取。
 */
function apiProvider(get?: () => readonly ApiHelpItem[] | undefined): ContextProvider {
    return {
        key: 'api',
        provide: () => {
            const items = get?.() ?? [];
            if (items.length === 0) return undefined;
            const byDomain = new Map<string, { desc?: string; paths: string[] }>();
            for (const item of items) {
                const at = item.path.indexOf('.');
                const domain = at === -1 ? '' : item.path.slice(0, at);
                const bucket = byDomain.get(domain) ?? { paths: [] };
                if (bucket.desc === undefined && item.groupDesc !== undefined) bucket.desc = item.groupDesc;
                bucket.paths.push(item.path);
                byDomain.set(domain, bucket);
            }
            return Object.fromEntries(
                [...byDomain].map(([domain, { desc, paths }]) => [
                    domain === '' ? '_root' : domain,
                    desc === undefined ? paths.join(' · ') : `${desc} — ${paths.join(' · ')}`,
                ]),
            );
        },
    };
}

/** 对话成员（低频）：模型要 @ 谁，得先知道这段对话里有什么名字 */
function chatProvider(opts: ChatContextOptions): ContextProvider {
    return {
        key: 'chat',
        provide: () => {
            const list = opts.members?.() ?? [];
            if (list.length === 0) return undefined;
            return {
                members: {
                    chatId: opts.spec.id,
                    name: containerName(opts.spec),
                    list: list.map((member) => ({
                        id: member.id,
                        name: member.name,
                        key: member.key,
                        main: member.main,
                    })),
                },
            };
        },
    };
}

/**
 * 目录（2026-12-08 用户裁：`worktrees` 段删掉）。
 *
 * 为什么删：扫盘只能拿到「目录名 + mtime」，而这**不是归属证据** —— 一个 bot 在另一个
 * 房间里也会得出同样的结论。2026-12-08 的真事：bot 看到 `68-workflow-nav` 内容已合入 main，
 * 把它当死料删了，而那条 run 的 pr-merge 阶段正要在这个目录里干活（用户：“以前没有的时候
 * 很少删错”）。根因不是模型不够小心，是**这个变量把「猜出来的归属」伪装成了事实**。
 *
 * 归属要由人 / 工具登记（见 `dirs`），而不是从目录名推。
 */
function taskProvider(
    spec: ChatContextSpec,
    cwd: string,
    extensions?: () => Record<string, unknown> | undefined,
): ContextProvider {
    return {
        key: 'task',
        provide: () => {
            if (spec.type !== 'task') return undefined;
            const data = spec.data;
            const str = (key: string): string => (typeof data[key] === 'string' ? (data[key] as string) : '');
            return {
                uri: spec.id,
                // 标题与描述合并前的任务只落了 `desc`：标题取不到时用它兜底，
                // 否则模型看到的任务没有名字（老数据不迁，读的地方兜住）
                title: str('title') || str('desc'),
                state: str('status') || 'open',
                parent: str('parent'),
                created: str('created'),
                updated: str('updated'),
                change_type: str('changeType'),
                module: str('module'),
                priority: str('priority'),
                persona: str('persona'),
                dir: str('dir') || cwd,
                ...(extensions?.() ?? {}),
            };
        },
    };
}

/**
 * 按 cwd 持有一个 skills catalog（2026-12-12 用户裁）。
 *
 * 为什么要长期持有、而不是每次 assemble 新建：catalog 的价值就在“上一次扫的结果还在内存里”——
 * 新建一个就只能重新扫盘，等于把 readdir 又放回步骤请求的路径上。
 * 新鲜度靠 `watchedValue` 的 watcher（事件 → 重算）+ catalog 自己的 30s 定时兜底。
 *
 * customDirs（rank 300）也进缓存 key：同一个 cwd 不同 app 配置（测试 / 多实例）不能串味。
 */
const skillCatalogs = new Map<string, SkillCatalog>();
export function skillCatalogOf(cwd: string, globalRoot: string, customDirs: readonly string[] = []): SkillCatalog {
    const resolvedCustom = customDirs.map((dir) => resolve(dir));
    const key = `${resolve(cwd)}\u0000${resolve(globalRoot)}\u0000${resolvedCustom.join('\u0000')}`;
    const hit = skillCatalogs.get(key);
    if (hit !== undefined) return hit;
    const created = createSkillCatalog({
        cwd,
        globalRoot,
        ...(resolvedCustom.length === 0 ? {} : { customDirs: resolvedCustom }),
    });
    // 长驻进程里 cwd 会漂（每个任务一个目录）；超过上限整批丢掉，比无界增长好
    if (skillCatalogs.size > 64) skillCatalogs.clear();
    skillCatalogs.set(key, created);
    return created;
}

/** 身份节（模版节 identity）：身份句 + 人物行为指令；没有名字就缺席 */
function identityProvider(identity: ChatContextOptions['identity']): ContextProvider {
    return {
        key: 'identity',
        provide: () => {
            const who = identity?.();
            if (who === undefined || who.name.trim() === '') return undefined;
            const head = `你是「${who.name}」，这个实体的专属 bot。`;
            const persona = (who.persona ?? '').trim();
            return persona === '' ? head : `${head}\n${persona}`;
        },
    };
}

/**
 * 历史检索指南（RFC v2 / 批 8 §11）：固定 10 条进 vars.history（很小，防压缩后忘）。
 *
 * 字面量恒定（不进时间戳 / 不随状态变）—— 保证 system 段首逐字稳定、不破前缀缓存。
 * 三处注入之一：① 这里；② `apiHelp('history')`（api.ts 域/方法说明）；③ 压缩自查 / 折叠 note 一句。
 */
const HISTORY_GUIDE = [
    '① 当前WorkItem / 已确认决策 / 账本 / 产物索引优先于翻旧聊天；',
    '② 先判问题类型选数据域，不机械走层级；',
    '③ 不要一次性拉全部历史；',
    "④ 找回老历史先 api.history.timeline({ id: '<房间 id>' })（tier1 主时间线 + tier2 更早的 user 发言，带预算；工具/思考折成 steps-index）；要发给模型的原文用 api.history.messages({ id, turns })；更早的：overview 看目录 → search 定位（拿 ref）→ get 原文 → related 追关联；跨全库 search 必须显式 scope（能限定房间就给 filters.chatId）；",
    '⑤ snippet 只是定位，不是证据；',
    '⑥ 无结果先看 coverage / hasMore，不要认定不存在；',
    '⑦ 截断用 nextOffset 续读，不重搜；',
    '⑧ 摘要 / memory 不能冒充原始记录；',
    '⑨ 决策原因 / 用户原话 / 执行结果尽量读原始证据（get）；',
    '⑩ 别为查历史先做全量 SQL 或完整 Timeline（db.query 只是 P4 兜底）。',
].join('\n');

function historyProvider(): ContextProvider {
    return { key: 'history', provide: () => HISTORY_GUIDE };
}

/** 输出约定（话术在 @diy-agent/agent，不在这里抄） */
function conventionsProvider(): ContextProvider {
    return {
        key: 'conventions',
        help: {
            desc: '输出约定（产品级）：结论先行 / 列表与表格 / 给地址写法 / 引用写法 —— 与用户风格冲突时以它为准',
            type: 'string',
        },
        provide: () => OUTPUT_CONVENTIONS,
    };
}

/** 工具用法说明（只放工具描述里没有的东西；改了走 updates，不重写 system） */
function toolsProvider(get?: () => ToolsHint | undefined): ContextProvider {
    return {
        key: 'tools',
        help: {
            desc: '工具用法说明（主题 → 一段）：只放工具描述里没有的东西（workItems 提醒 / jobs 取舍 / a2ui / 无视觉模型）',
            type: 'object',
        },
        provide: () => {
            const hint = get?.();
            if (hint === undefined) return { general: '回答简洁；需要时间时调用 get_time 工具。' };
            return typeof hint === 'string' ? { general: hint } : { ...hint };
        },
    };
}

/**
 * 上下文机制自己的说明（about + updates 写法）—— 也是 provider（"没有例外"，2026-12-27 用户裁）。
 * 这个 provider 的 vars 是可选的**情境说明**（如迁移态 / A2UI 模式提示）；空则不出现 vars 键。
 */
function contextProvider(get?: () => string | undefined): ContextProvider {
    return {
        key: 'context',
        help: mechanismHelp(),
        provide: () => {
            const note = (get?.() ?? '').trim();
            return note === '' ? undefined : note;
        },
    };
}

/** 房间 provider 集：diy / cwd / identity / chain / skills / docs / works / task */
/** 目录是否存在（stat 错误 = 不存在） */
function isDirPath(path: string): boolean {
    if (path === '') return false;
    try {
        return statSync(path).isDirectory();
    } catch {
        return false;
    }
}
function chatProviders(opts: ChatContextOptions): ContextProvider[] {
    const appHome = opts.home ?? join(opts.cwd, '__no_app__');
    const skillsRoot = opts.skillsRoot ?? join(homedir(), '.agents');
    const customDirs = (opts.customDirs ?? []).map((dir) => resolve(dir));
    const chainDirs = ancestorDirs(opts.cwd);
    if (!chainDirs.includes(resolve(appHome))) chainDirs.push(resolve(appHome));
    const chainValue = watchedValue(
        `chain:${opts.cwd}:${appHome}`,
        chainDirs,
        // agent_md_chain：map（键 = 文件路径）——一个文件一个单元，改一个只发那一条增量（`#18`）
        () =>
            Object.fromEntries(
                agentsChain({ appHome, cwd: opts.cwd }).map((item) => [
                    item.path,
                    { scope: item.scope, content: item.content },
                ]),
            ),
        { recursive: false },
    );
    const skillsValue = watchedValue(
        `skills:${opts.cwd}:${skillsRoot}:${customDirs.join('\u0000')}`,
        // watch 的目录 = catalog 真正要扫的那几个根（chain 项目 / 全局 / custom）。
        // bundled 根随包发布、只读（Work #280 对齐宿主 watchSkillsForChat 的口径）：不 watch。
        skillRoots({
            cwd: opts.cwd,
            globalRoot: skillsRoot,
            ...(customDirs.length === 0 ? {} : { customDirs }),
        })
            .filter((root) => root.source !== 'bundled')
            .map((root) => root.dir),
        () =>
            Object.fromEntries(
                skillCatalogOf(opts.cwd, skillsRoot, customDirs)
                    .refresh()
                    // `disable-model-invocation: true` 不进索引（#26）：告诉模型"有这个技能"却不让它调，
                    // 只会诱发瞎调；用户仍能用 `/skill:名` 显式带上
                    .filter((item) => item.invocation.modelInvocable)
                    // map：技能名即 key（2026-12-16 用户裁）—— 新增/删除一个技能只动那一条单元；
                    // 正文用 `skill` 工具按名字取（不再靠 location 拼路径）
                    .map(({ name, desc }) => [name, desc.length <= 120 ? desc : `${desc.slice(0, 119)}…`]),
            ),
        { recursive: true },
    );
    return [
        {
            key: 'diy',
            provide: () => ({ cli: 'diy', home: opts.home ?? '' }),
        },
        {
            key: 'cwd',
            provide: () => {
                // 2026-12-31 Work #304 u2：每步现取（worktree 删 / 改后能标「目录不存在」并跟上最新 worktree）
                const info = opts.cwdInfo?.() ?? { path: opts.cwd };
                const exists = isDirPath(info.path);
                // Work #328 u1（2026-12-31）：删掉恒为 false 的 isAppDir（diy-app 时代遗留，零消费方）
                return {
                    path: info.path,
                    note: info.note ?? (exists ? '' : `目录不存在：${info.path}（worktree 可能已删除 / 改名）`),
                    isFallback: info.isFallback ?? false,
                    isTaskDir: opts.spec.type === 'task',
                };
            },
        },
        identityProvider(opts.identity),
        {
            key: 'agent_md_chain',
            provide: () => chainValue(),
        },
        {
            key: 'skills',
            provide: () => skillsValue(),
        },
        // 模版节 guard（2026-12-16，u28）：正文在 `@diy-agent/tools` 的 system-sections
        // （依赖倒置：provider 放对应包，这里只挂 key）。rules 已按 u21 分流（细则进 ~/AGENTS.md）
        guardProvider(),
        // 通用文档挂载（2026-12-22 批 10）：`vars.docs` = 挂载根 path → 文档树（默认挂项目 docs）
        docsMountsProvider(opts.dirs?.project ?? opts.cwd),
        apiProvider(opts.apiHelp),
        historyProvider(),
        chatProvider(opts),
        dirsProvider(opts),
        journalProvider(opts.journal, opts.journalWriter),
        worksProvider(opts.works),
        selfProvider(opts.self),
        taskProvider(opts.spec, opts.cwd, opts.taskExtensions),
        contextProvider(opts.systemNote),
        toolsProvider(opts.toolsHint),
        conventionsProvider(),
        ...(opts.mounts === undefined ? [] : [opts.mounts.provider]),
    ];
}

/** 普通对象判定（这里只关心「能不能按 key 迭代」，与 zod 的口径无关） */
function isPlainRecord(v: unknown): v is Record<string, unknown> {
    return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * 本轮参与比较与渲染的单元：静态名单 + **map 型节里每个 key 一个**。
 *
 * 为什么这些节要从静态名单里摘掉（2026-12-13，`#18`）：整段一个单元时，改一个文件
 * 就要把整节（本机链约 5 KB / skills 5 KB）重发一遍；按 key 切之后只发那一条。
 * 2026-12-16 用户裁：skills / docs 也改成「名字 / 路径即 key」的 map，同一套单元。
 */
const MAP_SECTIONS = ['agent_md_chain', 'skills', 'docs', 'api', 'works', 'mounts'] as const;

function chatWorkItemsOf(nodes: Record<string, unknown>): ContextPath[] {
    const dynamic = new Set<string>(MAP_SECTIONS);
    const out = Object.keys(nodes).filter((key) => !dynamic.has(key));
    for (const section of MAP_SECTIONS) {
        const node = nodes[section] as { help?: unknown; vars?: Record<string, unknown> } | undefined;
        if (node === undefined) continue;
        // help 是静态说明也走 diff（变了就送），所以它单独当一个 place
        if (node.help !== undefined) out.push(childPathOf(section, 'help'));
        const vars = node.vars;
        const keys = isPlainRecord(vars) ? Object.keys(vars) : [];
        for (const key of keys) out.push(childPathOf(`${section}.vars`, key));
    }
    return out;
}

/** 一个房间成员的上下文会话（system 快照 + 每轮增量；每个 bot 各一份 cursor） */
export function createChatContext(opts: ChatContextOptions): ContextSession {
    return createContextSession({
        providers: chatProviders(opts),
        schema: AssembleGlobalsSchema,
        units: chatWorkItemsOf,
        presentation: DEFAULT_PRESENTATION_STRATEGY,
        ...(opts.toolsHint === undefined ? {} : { toolsHint: opts.toolsHint }),
        ...(opts.systemNote === undefined ? {} : { systemNote: opts.systemNote }),
        ...(opts.initialSnapshot === undefined ? {} : { initialSnapshot: opts.initialSnapshot }),
        ...(opts.initialSystem === undefined ? {} : { initialSystem: opts.initialSystem }),
        ...(opts.presentation === undefined ? {} : { presentation: opts.presentation }),
        ...(opts.initialPresentation === undefined ? {} : { initialPresentation: opts.initialPresentation }),
        ...(opts.initialHelpSig === undefined ? {} : { initialHelpSig: opts.initialHelpSig }),
        ...(opts.initialUser === undefined ? {} : { initialUser: opts.initialUser }),
    });
}

/** 兼容入口（#503 的测试与旧调用点）：只按 cwd/home 组装一次 system，不带任务 */
export function buildChatSystemContext(opts: { cwd: string; home?: string }): string {
    const session = createChatContext({
        spec: { id: '', type: 'project', data: {} },
        cwd: opts.cwd,
        ...(opts.home === undefined ? {} : { home: opts.home }),
    });
    return session.open().system;
}
