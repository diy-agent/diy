// services/context-providers.ts
// 🎯 diy-app 侧的上下文提供器（业务都在这里，`@diy-agent/context` 是空壳）。
//
// 由来（2026-11-05 用户裁）：「context 本质是一个业务无关的上下文树机制 … 拆成机制 + 提供器」。
// provider.ts（机制层）只认 `{ key, provide() }`；**谁需要 home / taskUri / 项目路径，由这里闭包捕获**。
//
// 为什么每个 provider 是工厂而不是对象：同一个 provider 在不同装配里带不同的 home / taskUri，
// 工厂让依赖显式出现在签名上（而不是从全局变量里偷），也便于单测直接喂假数据。

import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createSkillCatalog, type SkillCatalog } from "@diy-agent/skills";
import type { ContextProvider } from "@diy-agent/context";
import { describeSchema, type SchemaDoc } from "@diy-agent/context/schema/schema-doc";
import { AssembleGlobalsSchema } from "@diy-agent/context/schema/prompt-schema";
import { reqlogValue } from "@diy-agent/context/schema/reqlog";
import type { AssembleGlobals } from "@diy-agent/context/schema/prompt-schema";

import { resolveCwd } from "../core/cwd";
import { personaForTask } from "../core/persona";
import { getProjectPath } from "../core/project";
import { readRuntimeConfig } from "../../runtime";
import { LOG_DIR_REL, dayFile } from "../core/traffic-log";
import { foldKbIndex, kbRootOf, scanKb, type KbIndexEntry } from "@diy-agent/kb";
import { buildDocsIndex, summarizeDocsIndex } from "./docs-index";
import { DELIVERED_SECTIONS, chainOf, projectIncludeResolver, renderSystemDsl, taskOf } from "./prompt-registry";

/**
 * 整棵树的**结构说明**（zod 派生，一次算好）。
 *
 * 为什么在 diy-app 侧而不是 `@diy-agent/context` 里：机制层不该知道 zod
 * （2026-11-05 用户裁：「对 context 来讲，zod 还是啥并不重要」）。
 * zod 仍是**这里的**真源（schema 改了 help 跟着变），只是由我们把派生结果交给机制层。
 */
const GLOBALS_DOC: SchemaDoc = describeSchema(AssembleGlobalsSchema);

/** 给一个 provider 挂上它的结构说明（从整棵树的 doc 里取自己那一节） */
function withHelp(provider: ContextProvider): ContextProvider {
    const help = GLOBALS_DOC[provider.key] as SchemaDoc | undefined;
    return help === undefined ? provider : { ...provider, help };
}

/** 装配输入：所有 provider 工厂的公共依赖（非 provider 的东西都在这） */
export interface ProviderDeps {
    readonly home: string;
    readonly projectId: string;
}

/** 一次装配内的上下文（taskUri / 草稿 / 房间 / 自量由调用方给） */
export interface AssembleOptions {
    readonly taskUri?: string;
    readonly skills?: Array<{ name: string; desc: string }>;
    readonly diyCli?: string;
    readonly drafts?: Record<string, string>;
    readonly room?: AssembleGlobals["room"] | null;
    readonly self?: AssembleGlobals["self"] | null;
}

/**
 * 一次装配内**共享**的读盘结果。
 *
 * 为什么要它：`task` 与 `persona` 都要读同一个任务文件，`cwd` 与 `chain` 都要解析 cwd。
 * 各读各的在毫秒级无所谓，但装配是**每轮**跑的，重复 IO 会累积。
 * ⚠ 缓存的是「源文件读出来的结果」，**不是「上次给了机制层什么」** —— 契约仍是每次给全量值。
 */
function sharedOf(home: string, projectId: string, opts: AssembleOptions) {
    const taskUri = opts.taskUri ?? "";
    let task: ReturnType<typeof taskOf> | undefined;
    let cwd: ReturnType<typeof resolveCwd> | undefined;
    let persona: ReturnType<typeof personaForTask> | undefined;
    return {
        taskUri,
        task: () => {
            if (task === undefined) task = taskUri === "" ? null : taskOf(home, taskUri);
            return task;
        },
        cwd: () => (cwd ??= resolveCwd(home, taskUri)),
        persona: () => (persona ??= personaForTask(home, taskUri)),
        resolve: () => projectIncludeResolver(home, projectId, opts.drafts),
    };
}

type Shared = ReturnType<typeof sharedOf>;

/** `persona` 节：当前人物名 + 行为指令 */
export function personaProvider(shared: Shared): ContextProvider {
    return {
        key: "persona",
        provide: () => {
            const p = shared.persona();
            return { name: p.name, instructions: p.instructions };
        },
    };
}

/** `diy` 节：CLI 入口 + 数据根（进程身份，整个会话不变） */
export function diyProvider(home: string, opts: AssembleOptions): ContextProvider {
    return {
        key: "diy",
        provide: () => ({
            cli: opts.diyCli ?? readRuntimeConfig().cli ?? "diy（未注入 DIY_CLI，勿照抄）",
            home,
        }),
    };
}

/** `project` 节：项目路径（只在切项目时变） */
export function projectProvider(projectId: string): ContextProvider {
    return { key: "project", provide: () => ({ path: getProjectPath(projectId) ?? "" }) };
}

/** `task` 节：任务头字段 + body + 目录（**读侧显式给头**，确认任务不必去 cat 文件） */
export function taskProvider(home: string, shared: Shared): ContextProvider {
    return {
        key: "task",
        provide: () => {
            const t = shared.task();
            return {
                uri: shared.taskUri,
                title: t?.title ?? "",
                state: t?.state ?? "",
                parent: t?.parent ?? "",
                created: t?.created ?? "",
                updated: t?.updated ?? "",
                change_type: t?.change_type ?? "",
                module: t?.module ?? "",
                priority: t?.priority ?? "",
                persona: t?.persona ?? "",
                body: t?.body ?? "",
                dir: shared.taskUri ? join(home, shared.taskUri) : "",
            };
        },
    };
}

/** `cwd` 节：工作目录与回退说明 */
export function cwdProvider(shared: Shared): ContextProvider {
    return {
        key: "cwd",
        provide: () => {
            const c = shared.cwd();
            return {
                path: c.cwd,
                note: c.note,
                isFallback: c.isFallback,
                isTaskDir: c.isTaskDir,
                isAppDir: c.isAppDir,
            };
        },
    };
}

/** `chain` 节：AGENTS.md 链（只在目录/文件改动时变） */
export function chainProvider(home: string, shared: Shared): ContextProvider {
    return {
        key: "chain",
        provide: () => {
            const c = shared.cwd();
            return chainOf(home, c.cwd, shared.taskUri, c.isAppDir);
        },
    };
}

/**
 * 技能清单 —— 三源：项目 `<cwd>/.agents/skills`、diy 内置（随 npm 包发布）、全局 `~/.agents/skills`。
 *
 * 为什么不再吃 `opts.skills`（2026-11-07）：那个参数**从来没人传过**（`rg 'skills' api-impl.ts` 无结果），
 * 于是 `?? []` 永远得到空数组 —— 本机 22 个技能一个都没进过 system。
 *
 * 为什么不再是「每次现扫」（2026-12-12 用户裁）：上下文变量树每一步都会求值，把 readdir +
 * realpath 放在那条路径上，等于把文件系统的抖动记进每一步的延迟。现在按 cwd 各持一个 catalog：
 * `provide()` 是纯内存读，新鲜度靠 catalog 里的 30s 定时兜底（watch 由宿主按需挂）。
 */
const skillCatalogs = new Map<string, SkillCatalog>();
function skillCatalogOf(cwd: string): SkillCatalog {
    const key = resolve(cwd);
    const hit = skillCatalogs.get(key);
    if (hit !== undefined) return hit;
    const created = createSkillCatalog({ cwd: key, globalRoot: join(homedir(), ".agents") });
    // 长驻的 Electron 里 cwd 会漂（每个任务一个目录）；超过上限整批丢掉，比无界增长好
    if (skillCatalogs.size > 32) skillCatalogs.clear();
    skillCatalogs.set(key, created);
    return created;
}

export function skillsProvider(shared: Shared): ContextProvider {
    return {
        key: "skills",
        help: SKILLS_HELP,
        provide: () => skillCatalogOf(shared.cwd().cwd).list(),
    };
}

/** 结构说明（与 `@diy-agent/skills` 的 provider 同一份；这里手抄是为了不传 `cwd` 也能建 provider） */
const SKILLS_HELP: SchemaDoc = {
    type: "array",
    desc: "技能清单（空则整节跳过）",
    items: {
        name: { type: "string", desc: "技能名" },
        desc: { type: "string", desc: "说明（含触发词）" },
        path: { type: "string", desc: "SKILL.md 路径（要看全文就 read 它）" },
    },
};

/**
 * 模版节（`identity` / `rules` / `guard`）：**渲染出来的整节文本**，不是值。
 *
 * 真发要的不只是 `persona` 的值，而是 identity.md 渲染出的「你是 … 人物是「X」」+
 * 人物行为指令；rules.md 是行为规范；_guard.md 是保命契约。不在这里渲染，真发就一样不投
 * （209 review P0-1 实测：真发 system 里 persona/身份/<rules>/<guard> 全 false）。
 *
 * 渲染变量用 `core`（不含本节）—— identity.md 只引用 persona，不引用自己。
 */
export function sectionProvider(key: "identity" | "rules" | "guard", core: () => Record<string, unknown>, shared: Shared): ContextProvider {
    return {
        key,
        provide: () => {
            const relpath = DELIVERED_SECTIONS[key];
            const resolve = shared.resolve();
            // 必须走 resolver 取本节正文（草稿 > 项目覆盖 > 内置）：把内置当默认值传进去
            // 等于「项目里改过的 identity/rules 不进真发」—— 正是划分规则当年踩的坑。
            const hit = resolve(`./${relpath}`);
            if (!hit) {
                throw new Error(`缺少模版节：${relpath}`, { cause: { code: "context/missing-section" } });
            }
            return renderSystemDsl({ globals: core(), templates: { [relpath]: hit.source }, entry: relpath, resolve });
        },
    };
}


/** `kb` 节：知识库索引（AGENTS.md 里「按需」的条目迁进 facts 后，agent 靠它知道库里有什么） */
/**
 * kb 节：`.diy/knowledge/` 的目录索引（**文件名即条目**）。
 *
 * 2026-11-07 换真源：原来是 `knowledge/facts/*.yaml` 的投影（`buildKbIndex`），
 * 但那套的实测结果是写入 861 条 / 读取 20 次 —— 所以知识退化成 md 文件，
 * 这里只给「有什么」，要值就 `rg` / `cat`（不再有 get/brief/find）。
 *
 * **不缓存**：`scanKb` 是 readdir + 读 67 个小文件头，实测 ~5ms；
 * 而 `buildKbIndex` 那套指纹缓存是为了避免解析 22 篇大 YAML，前提已经不存在了。
 */
export function kbProvider(home: string, shared: Shared): ContextProvider {
    return {
        key: "kb",
        help: {
            type: "object",
            desc:
                "知识库索引（md 文件；要内容直接读那个文件）。两层合并：项目库 `<repo>/.diy/knowledge/` " +
                "优先，全局库 `$DIY_HOME/knowledge/` 兜底 —— 同名取项目那份",
            entries: {
                type: "array",
                desc: "每个 md 一条（按路径排序）；空则整节跳过",
                items: {
                    path: { type: "string", desc: "相对知识库根的路径" },
                    desc: { type: "string", desc: "这个文件讲什么" },
                    sections: { type: "number", desc: "多少个 `##` 小节" },
                    scope: { type: "string", desc: "`project` / `global`（同名时只出 project 那条）" },
                },
            },
        },
        provide: () => {
            // 两层（2026-11-07 修）：知识主体在**项目库**（534 条迁进 `<repo>/.diy/knowledge/`），
            // 只读 `home/knowledge` 会扫出空 —— 第一版就是只读了全局，信封里 kb 一直是 null。
            const roots: { dir: string; scope: "project" | "global" }[] = [
                { dir: kbRootOf(shared.cwd().cwd), scope: "project" },
                { dir: join(home, "knowledge"), scope: "global" },
            ];
            const byPath = new Map<string, KbIndexEntry>();
            // 先 global 后 project：**后写的覆盖**，于是同 path 时项目那份胜出
            for (const { dir, scope } of [...roots].reverse()) {
                for (const e of scanKb(dir).entries) {
                    byPath.set(e.path, { path: e.path, desc: e.desc, sections: e.sections, scope });
                }
            }
            if (byPath.size === 0) return undefined;
            // 按目录折叠：索引是每轮固定前缀，逐文件平铺会随知识迁入线性涨（判据见 foldKbIndex）。
            // `showNames: 0` = 目录级（只给「N 个文件」）：与 entity-runtime 的注入保持一致。
            return { entries: foldKbIndex([...byPath.values()], { showNames: 0 }) };
        },
    };
}


/** `docs` 节：仓库文档索引摘要（真源是仓库文件树；任务不在仓库里 ⇒ 整节缺席） */
export function docsProvider(projectId: string): ContextProvider {
    return {
        key: "docs",
        provide: () => {
            const repoRoot = getProjectPath(projectId);
            if (repoRoot === undefined) return undefined;
            return summarizeDocsIndex(buildDocsIndex({ root: repoRoot })) ?? undefined;
        },
    };
}

/** `room` 节：房间上下文（**只在有房间时出现** —— 缺这个键 = 单人任务逐字不变） */
export function roomProvider(opts: AssembleOptions): ContextProvider {
    return { key: "room", provide: () => opts.room };
}

/** `self` 节：自量（窗口占用 / 上一步消耗 / 本轮累计；**一条数都给不出时整节缺席**） */
export function selfProvider(opts: AssembleOptions): ContextProvider {
    return { key: "self", provide: () => opts.self };
}

/** `reqlog` 节：真发请求的流量日志位置（稳定信息进变量树，模型才能自查上一步发了什么） */
export function reqlogProvider(home: string): ContextProvider {
    return { key: "reqlog", provide: () => reqlogValue({ home, dirRel: LOG_DIR_REL, fileName: dayFile() }) };
}

/**
 * 标准装配：diy-app 用的全套 13 个 provider。
 *
 * ⚠ 顺序有意义：`identity` / `rules` / `guard` 的渲染变量来自 `core()`，
 * 而 `core()` 读的是前 7 个 provider 的值 —— 所以它们必须排在那 7 个之后（这里靠 core 闭包
 * 惰性求值，顺序其实不影响，但保持「先值后节」的阅读顺序）。
 */
export function standardProviders(deps: ProviderDeps, opts: AssembleOptions = {}): ContextProvider[] {
    const shared = sharedOf(deps.home, deps.projectId, opts);
    /** 模版节的渲染变量：不含三个 section 本身 */
    const core = (): Record<string, unknown> => {
        const t = shared.task();
        const c = shared.cwd();
        const p = shared.persona();
        return {
            persona: { name: p.name, instructions: p.instructions },
            diy: { cli: opts.diyCli ?? readRuntimeConfig().cli ?? "diy（未注入 DIY_CLI，勿照抄）", home: deps.home },
            project: { path: getProjectPath(deps.projectId) ?? "" },
            task: {
                uri: shared.taskUri,
                title: t?.title ?? "",
                state: t?.state ?? "",
                parent: t?.parent ?? "",
                created: t?.created ?? "",
                updated: t?.updated ?? "",
                change_type: t?.change_type ?? "",
                module: t?.module ?? "",
                priority: t?.priority ?? "",
                persona: t?.persona ?? "",
                body: t?.body ?? "",
                dir: shared.taskUri ? join(deps.home, shared.taskUri) : "",
            },
            cwd: { path: c.cwd, note: c.note, isFallback: c.isFallback, isTaskDir: c.isTaskDir, isAppDir: c.isAppDir },
            chain: chainOf(deps.home, c.cwd, shared.taskUri, c.isAppDir),
            skills: opts.skills ?? [],
        };
    };
    return [
        personaProvider(shared),
        diyProvider(deps.home, opts),
        projectProvider(deps.projectId),
        taskProvider(deps.home, shared),
        cwdProvider(shared),
        chainProvider(deps.home, shared),
        skillsProvider(shared),
        sectionProvider("identity", core, shared),
        sectionProvider("rules", core, shared),
        sectionProvider("guard", core, shared),
        kbProvider(deps.home, shared),
        docsProvider(deps.projectId),
        roomProvider(opts),
        selfProvider(opts),
        reqlogProvider(deps.home),
    ].map(withHelp);
}
