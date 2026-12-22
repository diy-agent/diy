// system-context.ts —— 房间 agent 的**规则上下文**：走 @diy-agent/context 的会话门面。
//
// 为什么不再手拼字符串（2026-11-20）：diy2 之前只有「你是 X」+ persona + 工具提示，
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
//   · 知识库只投索引（路径 + desc + 节数），正文按需 `diy2 facts get`

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';

import { agentsChain } from '@diy-agent/agents-chain';
import {
    createContextSession,
    DEFAULT_PRESENTATION_STRATEGY,
    childPathOf,
    unitPaths,
    type ContextPath,
    type ContextProvider,
    type ContextSession,
    type DeltaSnapshot,
    type MountLayer,
    type PresentationStrategy,
} from '@diy-agent/context';
import { foldKbIndex, deviceKbRoot, KB_INDEX_FOLD_MIN_GROUP, kbRootOf, sameKbRoot, scanKb } from '@diy-agent/kb';
import { createSkillCatalog, skillRoots, type SkillCatalog } from '@diy-agent/skills';
import { localISOString, localTimeText } from '@diy-agent/time';
import { guardProvider } from '@diy-agent/tools';

import type { ApiHelpItem } from '@diy-agent/code-runtime';

import type { JournalEntry } from './db';
import { AssembleGlobalsSchema } from './globals-schema';
import type { SelfValue } from '@diy-agent/agent';
import { batchesContextValue, requirementsSummaryValue, type RequirementsContextSource } from '@diy-agent/work';
import { watchedValue } from './watch-cache';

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
    /** 应用数据根（diy2 = 实例 home）：应用级 AGENTS.md 从这里取 */
    readonly home?: string;
    /**
     * 设备根（diy2 = 生产 home `~/.diy2`）：设备级知识库 `<设备根>/knowledge`。
     * 不传 = 不读设备库（测试 / 无 app 宿主）。与 `home` 分开是硬要求：lab 实例的 home
     * 是 `run/diy2/lab`，但设备库仍住生产根 —— 两个概念一混，设备库就跟着实例根漂。
     */
    readonly deviceHome?: string;
    /** 全局 skills 根；缺省 `~/.agents`（测试可指向临时目录） */
    readonly skillsRoot?: string;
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
    /** 任务的需求与批次（`requirements` + `batches` 两节的事实源）：宿主给取数函数；不传 = 不投这两节 */
    readonly requirements?: () => RequirementsContextSource;
    /**
     * 账本节里那一行提醒（`requirements-remind.ts` 的 B 档）：**每轮现算** ——
     * 「账本空 / 上一轮有人发言」这类状态只有宿主知道。不传 = 不出 hint。
     */
    readonly requirementsHint?: () => string | undefined;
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
     * 目录三层的头两项（`workdir` 就是 `cwd`）：**项目目录 / 专属目录**。
     *
     * 为什么要它（2026-12-08 用户裁）：`worktrees` 节删掉之后，模型连「这次该在哪个目录动手」
     * 都只能从 `cwd` 一处推；而「项目在哪」「这个任务自己的记录放哪」是两件不同的事：
     * 前者稳定、后者是产物的家。三样分开投，模型才不用猜（##213/214）。
     */
    readonly dirs?: { readonly project?: string; readonly home?: string };
    /**
     * code API 清单的来源（`apiHelp` 的同一份契约清单）：`api` 单元就是它生成的。
     * 不传 = 不投 `api` 节（测试 / 无 code 宿主的房间）。
     */
    readonly apiHelp?: () => readonly ApiHelpItem[] | undefined;
    /**
     * 对话模式开关（vars.loop）：mode = 普通 / Loop；enabled = 当前在循环轮里才为 true。
     * 不传 = 不投 loop 节（测试 / 无 loop 宿主的房间）。
     */
    readonly loop?: () => { readonly mode: 'normal' | 'loop'; readonly enabled: boolean } | undefined;
}

/** 知识库索引（项目优先、设备兜底；形状与 `AssembleGlobalsSchema.kb` 一致） */
function kbProvider(cwd: string, deviceHome: string | undefined): ContextProvider {
    // 设备根**显式给**（生产 = 实例 home 本身，lab 指生产根）；不给就不读设备库（测试 / 无 app 宿主）。
    // 不能读 `DIY_HOME`：在 diy2 里它表示实例数据根，读它会把设备库算成 `<实例根>/knowledge`。
    const global = deviceKbRoot(deviceHome, homedir());
    const project = kbRootOf(cwd);
    const roots: { dir: string; scope: 'project' | 'global' }[] = [];
    // 比较 realpath：`~/.diy/knowledge` 是设备库的兼容 symlink，按字符串比会把它当**另一个项目库**，
    // 于是设备条目被标成 project（项目库优先一合并，设备库就真看不见了）。
    if (!sameKbRoot(project, global)) roots.push({ dir: project, scope: 'project' });
    if (deviceHome !== undefined) roots.push({ dir: global, scope: 'global' });

    const compute = (): Record<string, string> | undefined => {
        const byPath = new Map<string, { path: string; desc: string; sections: number; scope: 'project' | 'global' }>();
        for (const root of roots) {
            for (const entry of scanKb(root.dir).entries) {
                if (root.scope === 'global' && byPath.has(entry.path)) continue;
                byPath.set(entry.path, {
                    path: entry.path,
                    // 索引只要「这个文件讲什么」；完整 desc 用 `diy2 facts brief` 取
                    desc: entry.desc.length <= 80 ? entry.desc : `${entry.desc.slice(0, 79)}…`,
                    sections: entry.sections,
                    scope: root.scope,
                });
            }
        }
        // 按目录折叠（##404 减负）：每轮固定前缀按文件平铺会随迁移线性涨，折叠只损失「逐文件 desc」。
        // `showNames: 3` = 目录级 + 前 3 个文件名：只给「N 个文件」时 `app/tool.md` 这类标题
        // 根本不出现在 system 里，bot 不知道它存在就不会去 `diy2 facts brief app`（实测代价：
        // 「UI 类改动的打法」一条都没被用过）。3 个名字≈20 字节，比全列省、比零个有用。
        const entries = foldKbIndex([...byPath.values()], { minGroup: KB_INDEX_FOLD_MIN_GROUP, showNames: 3 });
        if (entries.length === 0) return undefined;
        // map：目录/文件路径即 key（2026-12-16 用户裁）—— 新增一个目录就多一个 key、一个单元。
        return Object.fromEntries(entries.map((entry) => [entry.path, entry.desc]));
    };

    const cached = watchedValue(
        `kb:${roots.map((root) => `${root.scope}:${root.dir}`).join('|')}`,
        roots.map((root) => root.dir),
        compute,
        { recursive: true },
    );
    return { key: 'kb', provide: () => cached() };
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

/** 递归收集 `*.md`（跳过 `.` 开头的目录；`depth` 限制层数） */
function mdFiles(dir: string, depth: number): string[] {
    const out: string[] = [];
    const walk = (at: string, left: number): void => {
        let names: string[];
        try {
            names = readdirSync(at);
        } catch {
            return;
        }
        for (const name of names) {
            if (name.startsWith('.')) continue;
            const full = join(at, name);
            let stat;
            try {
                stat = statSync(full);
            } catch {
                continue;
            }
            if (stat.isDirectory()) {
                if (left > 0) walk(full, left - 1);
                continue;
            }
            if (name.endsWith('.md')) out.push(full);
        }
    };
    walk(dir, depth);
    return out;
}

/** 文档标题：首个 `# ` 行；没有就用文件名 */
function titleOf(file: string): string {
    try {
        const text = readFileSync(file, 'utf-8');
        const match = /^#\s+(.+)$/m.exec(text);
        if (match !== null) return match[1]!.trim();
    } catch {
        /* 读不到就用文件名 */
    }
    return file.split('/').pop()?.replace(/\.md$/, '') ?? file;
}

/**
 * 仓库文档索引：**docs 根下的一级目录 / 文件**（2026-12-16 用户裁）。
 *
 * 为什么不再只列 `docs/plans` 下的逐篇文件：
 *   · 原来只扫 `docs/plans`，docs 根下别的目录（standards / research / …）根本看不见；
 *   · 143 篇 plan 逐条摊进 system 有 12.5 KB，且每篇加一条就线性涨。
 * 现在：`docs` 下一个一级目录 / 根 md 文件 = 一个 key（值 = 篇数与最新 / 标题）——
 * 目录就是 key，新增一个目录就多一个单元；逐篇去看用 `fd docs/<目录>` / `read`。
 */
function docsProvider(cwd: string): ContextProvider {
    const docs = join(cwd, 'docs');
    const compute = (): Record<string, string> | undefined => {
        let names: string[];
        try {
            names = readdirSync(docs);
        } catch {
            return undefined;
        }
        const out: Record<string, string> = {};
        for (const name of names.sort()) {
            if (name.startsWith('.')) continue;
            const full = join(docs, name);
            let stat;
            try {
                stat = statSync(full);
            } catch {
                continue;
            }
            if (stat.isDirectory()) {
                const files = mdFiles(full, Number.POSITIVE_INFINITY);
                if (files.length === 0) continue;
                let newest = '';
                for (const file of files) {
                    try {
                        const key = localISOString(new Date(statSync(file).mtimeMs)).slice(2, 10);
                        if (key > newest) newest = key;
                    } catch {
                        /* 读不到就跳过 */
                    }
                }
                out[name] = `${String(files.length)} 篇${newest === '' ? '' : `（最新 ${newest}）`}`;
            } else if (name.endsWith('.md')) {
                out[name] = titleOf(full);
            }
        }
        return Object.keys(out).length === 0 ? undefined : out;
    };

    const cached = watchedValue(`docs:${cwd}`, [docs], compute, { recursive: true });
    return { key: 'docs', provide: () => cached() };
}

/** 任务日志（append-only）：宿主给取数函数；空 = 整节缺席 */
function journalProvider(get?: () => readonly JournalEntry[]): ContextProvider {
    return {
        key: 'journal',
        provide: () => {
            const entries = get?.() ?? [];
            if (entries.length === 0) return undefined;
            return {
                entries: entries.map((entry) => ({
                    // 2026-12-21 用户：日志里的时间要人能直接读懂（本地时区）—— 不用 ISO 数字串
                    at: localTimeText(new Date(entry.at)),
                    kind: entry.kind,
                    text: entry.text,
                })),
            };
        },
    };
}

/**
 * 任务的需求账本树。**全量注入**（2026-11-24 用户裁：先简单走）——
 * 于是「现在能做哪几条」不需要多一次工具调用。
 *
 * 值的算法在 `requirementsContextValue()`（`requirements.ts`）：界面「目标」视图的源码形态调同一个函数，
 * 所以「模型读到的」和「人看到的」不可能分叉。这里只负责挂 key。
 */
/**
 * `vars.batches`（2026-12-16 u21）：未完成批次（prep / active）以 map 形态给（key = 批号）。
 * 每个批是一个动态单元（`chatRequirementsOf` 里按 key 展开）—— 改哪一批只发哪一条增量。
 */
function batchesProvider(get?: () => RequirementsContextSource): ContextProvider {
    return {
        key: 'batches',
        provide: () => {
            const src = get?.();
            if (src === undefined) return undefined;
            return batchesContextValue(src);
        },
    };
}

/**
 * `vars.requirements`（2026-12-16 收小）：只剩 count 汇总 + 提醒 hint；全量需求在 `batches` 里。
 */
function requirementsSummaryProvider(
    get?: () => RequirementsContextSource,
    hint?: () => string | undefined,
): ContextProvider {
    return {
        key: 'requirements',
        provide: () => {
            const src = get?.();
            if (src === undefined) return undefined;
            return requirementsSummaryValue(src, hint?.());
        },
    };
}

/**
 * 自量（`self` 节）：窗口占用 / 上一步消耗 / 本轮累计。
 *
 * **为什么它是唯一每步都变的单元，却必须投**：模型看不到窗口占用，就不会主动收尾
 * （2026-12-09 用户：「self、chain/skills 应该进 vars，符合一般性 agent 形态」）。
 * 代价可控：它很小（三四个数），且**不进变更历史**（`PLACE_CANDIDATES` 里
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
 * 目录三层：项目目录 / 专属目录 / 工作目录（`workdir` = 房间的 cwd）。
 *
 * **只给这三项**，不给「全机 worktree 一览」：后者的 `chat` / `title` 是从目录名数字前缀猜的、
 * `ago` 是 mtime —— 对「另一个房间里的我」同样成立，于是「内容已合入 ⇒ 可以删」有了错误支撑
 * （2026-12-08 真事，见 `DIR_OWNERSHIP`）。归属只能靠登记，不能靠扫盘。
 */
function dirsProvider(opts: ChatContextOptions): ContextProvider {
    return {
        key: 'dirs',
        provide: () => {
            const out: { project?: string; home?: string; workdir?: string } = {};
            const project = opts.dirs?.project?.trim() ?? '';
            if (project !== '') out.project = project;
            const home = opts.dirs?.home?.trim() ?? '';
            if (home !== '') out.home = home;
            const workdir = opts.cwd.trim();
            if (workdir !== '') out.workdir = workdir;
            // 三项全空（没有 cwd 的房间）= 整节省略，不造空串冒充
            return out.workdir === undefined && out.project === undefined && out.home === undefined ? undefined : out;
        },
    };
}

/**
 * code API 清单（2026-12-16 用户裁）：**从 `apiHelp` 的契约清单动态生成**，不写死文本。
 *
 * 为什么动态：手写「动词 → 入口」配方会在方法改名时烂掉（`api.tasks.create` → `api.chat.create`）；
 * 这份清单来自 `apiHelpOf(diy2Api)` —— 契约一变它自动跟（与 tools / skills 同类）。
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
function taskProvider(spec: ChatContextSpec, cwd: string): ContextProvider {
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
 */
const skillCatalogs = new Map<string, SkillCatalog>();
export function skillCatalogOf(cwd: string, globalRoot: string): SkillCatalog {
    const key = `${resolve(cwd)}\u0000${resolve(globalRoot)}`;
    const hit = skillCatalogs.get(key);
    if (hit !== undefined) return hit;
    const created = createSkillCatalog({ cwd, globalRoot });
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
    '① 当前需求 / 已确认决策 / 账本 / 产物索引优先于翻旧聊天；',
    '② 先判问题类型选数据域，不机械走层级；',
    '③ 不要一次性拉全部历史；',
    "④ 找回老历史先 api.history.timeline({ id: '<房间 id>' })（tier1 主时间线 + tier2 更早的 user 发言，带预算；工具/思考折成 steps-index）；要发给模型的原文用 api.history.messages({ id, turns })；更早的：overview 看目录 → search 定位（拿 ref）→ get 原文 → related 追关联；",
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

/** 房间 provider 集：diy / cwd / identity / chain / skills / kb / task（task 仅 task 房间） */
function chatProviders(opts: ChatContextOptions): ContextProvider[] {
    const appHome = opts.home ?? join(opts.cwd, '__no_app__');
    const skillsRoot = opts.skillsRoot ?? join(homedir(), '.agents');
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
        `skills:${opts.cwd}:${skillsRoot}`,
        // watch 的目录 = catalog 真正要扫的那几个根（三源 + worktree 主仓根）
        skillRoots({ cwd: opts.cwd, globalRoot: skillsRoot }).map((root) => root.dir),
        () =>
            Object.fromEntries(
                skillCatalogOf(opts.cwd, skillsRoot)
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
            provide: () => ({ cli: 'diy2', home: opts.home ?? '' }),
        },
        {
            key: 'cwd',
            provide: () => ({
                path: opts.cwd,
                note: '',
                isFallback: false,
                isTaskDir: opts.spec.type === 'task',
                isAppDir: false,
            }),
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
        kbProvider(opts.cwd, opts.deviceHome),
        docsProvider(opts.cwd),
        apiProvider(opts.apiHelp),
        historyProvider(),
        chatProvider(opts),
        dirsProvider(opts),
        journalProvider(opts.journal),
        batchesProvider(opts.requirements),
        requirementsSummaryProvider(opts.requirements, opts.requirementsHint),
        loopProvider(opts.loop),
        selfProvider(opts.self),
        taskProvider(opts.spec, opts.cwd),
        ...(opts.mounts === undefined ? [] : [opts.mounts.provider]),
    ];
}

/** 对话模式开关（vars.loop）：loop_report 的调用门控，值随模式 / 循环轮变化 */
function loopProvider(get?: ChatContextOptions['loop']): ContextProvider {
    return {
        key: 'loop',
        provide: () => get?.(),
    };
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
 * 2026-12-16 用户裁：skills / kb / docs 也改成「名字 / 路径即 key」的 map，同一套单元。
 */
const MAP_SECTIONS = ['agent_md_chain', 'skills', 'kb', 'docs', 'api', 'batches', 'mounts'] as const;

function chatRequirementsOf(globals: Record<string, unknown>): ContextPath[] {
    const dynamic = new Set<string>(MAP_SECTIONS);
    const out = unitPaths().filter((p) => !dynamic.has(p));
    for (const section of MAP_SECTIONS) {
        const map = globals[section];
        const keys = isPlainRecord(map) ? Object.keys(map) : [];
        for (const key of keys) out.push(childPathOf(section, key));
    }
    return out;
}

/** 一个房间成员的上下文会话（system 快照 + 每轮增量；每个 bot 各一份 cursor） */
export function createChatContext(opts: ChatContextOptions): ContextSession {
    return createContextSession({
        providers: chatProviders(opts),
        schema: AssembleGlobalsSchema,
        units: chatRequirementsOf,
        presentation: DEFAULT_PRESENTATION_STRATEGY,
        ...(opts.initialSnapshot === undefined ? {} : { initialSnapshot: opts.initialSnapshot }),
        ...(opts.initialSystem === undefined ? {} : { initialSystem: opts.initialSystem }),
        ...(opts.presentation === undefined ? {} : { presentation: opts.presentation }),
        ...(opts.initialPresentation === undefined ? {} : { initialPresentation: opts.initialPresentation }),
        ...(opts.initialHelpSig === undefined ? {} : { initialHelpSig: opts.initialHelpSig }),
        ...(opts.initialUser === undefined ? {} : { initialUser: opts.initialUser }),
    });
}

/** 兼容入口（#503 的测试与旧调用点）：只按 cwd/home 组装一次 system，不带任务 */
export function buildChatSystemContext(opts: { cwd: string; home?: string; deviceHome?: string }): string {
    const session = createChatContext({
        spec: { id: '', type: 'project', data: {} },
        cwd: opts.cwd,
        ...(opts.home === undefined ? {} : { home: opts.home }),
        ...(opts.deviceHome === undefined ? {} : { deviceHome: opts.deviceHome }),
    });
    return session.open().system;
}
