// catalog.ts —— skills 的**取值层**：三源发现 + 优先级 + 缓存（每步只读内存）。
//
// ── 为什么要有这一层（2026-12-12 用户裁）──
//   「注意 vars 是每步上下文动态变更机制，skills 的获取不要每次现查文件，
//     应该用定时扫缓存，或 watch 机制避免影响步骤请求性能」
//
//   原先 `skillsOf()` 是在 assemble 的同步路径上现扫（diy-app 那边每步一次 readdir +
//   realpath）。上下文变量树每一步都会求值一次值，把「扫盘」放在那条路径上等于
//   把文件系统的抖动记到每一步的延迟里。
//
// ── 形状：一次扫、按需失效 ──
//   · `list()` 默认**只读内存**（命中缓存就直接返回，0 次 readdir）；
//   · 缓存过期靠两条：watcher 事件 → `invalidate()`（**只置脏、不当场扫**，
//     免得事件风暴打爆步骤请求），或 `rescanIntervalMs` 到点后的**下一次读**顺手重扫
//     （定时扫的兜底：watch 不可用的平台、被忽略的目录、外部进程改了没事件的场景）；
//   · `refresh()` 是明确要新值的入口（命令 / 启动 / 测试）。
//   watch 本身不在这里挂：它依赖宿主（Electron / 服务端）的生命周期，由宿主挂了之后调
//   `invalidate()`。本包保持「纯 IO + 内存缓存」，不带平台依赖。
//
// ── 三源与优先级（照 dsh 的 rank 表，2026-12-12）──
//   rank 小者胜（同名时）：
//     100 项目   `<项目根>/.agents/skills`（向上到 git 根停；worktree 里额外并上主仓根）
//     200 diy 内置 `skills/`（随 npm 包发布，只读；dsh 叫 bundled）
//     250 custom 调用方给的目录（diy.yaml 里的扩展位）
//     300 全局   `~/.agents/skills`（业界共享规范目录）
//
//   为什么项目层要「到 git 根停」而不是一路走到 homedir：一路走到 home 会把
//   `~/git/.agents/skills` 这种「上一层仓库的配置」也吸进来；dsh 的判据是
//   「最近的含 .git 的祖先」。worktree 里的 `.git` 是**文件**，它指向主仓的
//   `.git/worktrees/<名>` —— 从那里能反推主仓根，于是 worktree 干活时也能看见主仓的项目技能
//   （现状缺口：从 `~/git/diy/diy.worktrees/x` 向上扫，`~/git/diy/diy/.agents/skills` 不在链上）。

import { existsSync, readdirSync, readFileSync, statSync, type Dirent } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFrontmatter } from './frontmatter.js';

/** 技能来自哪一层（进摘要，供界面 / 诊断说「这条是哪来的」） */
export type SkillSource = 'project' | 'bundled' | 'custom' | 'global';

/** 一条技能的调用许可（照 dsh 的 `SkillInvocationPolicy`；四组合都保留） */
export interface SkillInvocation {
    /** 模型能不能在 catalog / `skill` 工具里看到并加载它 */
    readonly modelInvocable: boolean;
    /** 人能不能用 `/skills:<名>` 显式调用它 */
    readonly userInvocable: boolean;
}

/** 一条技能（catalog 的条目；正文按需取，不在这里） */
export interface SkillItem {
    /** 技能名（yaml 头的 `name`；缺省 = 目录名 / 文件名） */
    readonly name: string;
    /** 一句话说明（yaml 头的 `description`；含触发词） */
    readonly desc: string;
    /** SKILL.md 绝对路径（模型要用 `read` 打开它） */
    readonly path: string;
    /** 相对资源（scripts/ references/）的基准目录 = SKILL.md 所在目录 */
    readonly baseDir: string;
    /** 来自哪一层 */
    readonly source: SkillSource;
    /** 优先级（小者胜；同名时只有赢家出现） */
    readonly rank: number;
    readonly invocation: SkillInvocation;
}

/** 扫描过程中发现的问题（不静默：pi / dsh 都是出 diagnostics 而不是悄悄跳过） */
export interface SkillDiagnostic {
    readonly kind: 'missing-description' | 'name-mismatch' | 'shadowed' | 'read-failed';
    /** 出问题的 SKILL.md（或目录） */
    readonly path: string;
    readonly name: string;
    readonly source: SkillSource;
    readonly message: string;
}

/** 一个扫描根 = 目录 + 它属于哪一层 */
export interface SkillRoot {
    readonly dir: string;
    readonly source: SkillSource;
    readonly rank: number;
}

export interface SkillCatalogOptions {
    /** 起点目录（任务的工作目录 / 工具执行目录） */
    readonly cwd: string;
    /** 全局技能根：`<globalRoot>/skills`。缺省 `~/.agents` */
    readonly globalRoot?: string;
    /**
     * diy 内置（随 npm 包发布）的目录，**已经是 skills 目录本身**（不是它的父目录）。
     * 缺省 = 本包的 `<pkg>/skills`（`bundledSkillsDir()`）。
     */
    readonly bundledRoots?: readonly string[];
    /** 调用方额外给的目录（diy.yaml 的扩展位） */
    readonly customDirs?: readonly string[];
    /** 向上收集的上界（含）；缺省 `homedir()`。找到 git 根时以 git 根为界（更近者生效） */
    readonly stopAt?: string;
    /**
     * 定时重扫间隔（毫秒）。缺省 30000；`<= 0` = 不自动重扫（只靠 `invalidate()`）。
     *
     * 为什么默认 30s：watch 覆盖不到的场景（外部进程、被忽略目录、watch 失败）需要一个
     * 兜底，但重扫本身有 IO 成本，不能每步都做。
     */
    readonly rescanIntervalMs?: number;
    /** 取时间（测试注入；缺省 `Date.now`） */
    readonly now?: () => number;
}

export interface SkillCatalogStats {
    /** 至今扫过几次（判「每步没现扫」用：值不变 = 没扫） */
    readonly scans: number;
    /** 上一次真扫的时刻（ms） */
    readonly lastScanAt: number;
    /** 现在是脏的吗（watcher 刚失效、还没重扫） */
    readonly dirty: boolean;
    /** 参与扫描的根（诊断 / 界面展示用） */
    readonly roots: readonly SkillRoot[];
}

export interface SkillCatalog {
    /** 当前清单（默认只读内存；缓存过期才重扫） */
    list(): readonly SkillItem[];
    /** 丢掉缓存，下一次 `list()` 重扫（watcher 事件调它；**不当场扫**） */
    invalidate(): void;
    /** 立刻重扫并返回（命令 / 启动 / 测试） */
    refresh(): readonly SkillItem[];
    /** 最近一次扫描的诊断 */
    diagnostics(): readonly SkillDiagnostic[];
    stats(): SkillCatalogStats;
    /** 按名字取一条（`/skills:<名>` 与 `skill` 工具共用） */
    get(name: string): SkillItem | undefined;
}

// ── 根解析 ────────────────────────────────────────────────────────────────

/** `.git` 可以是目录（普通仓库）或文件（worktree）；后者能反推主仓根 */
function gitRootsOf(dir: string): { root: string; mainRoot?: string } | undefined {
    for (let current = resolve(dir); ; current = dirname(current)) {
        const dotGit = join(current, '.git');
        if (existsSync(dotGit)) {
            try {
                if (statSync(dotGit).isDirectory()) return { root: current };
                const text = readFileSync(dotGit, 'utf-8');
                const m = /^gitdir:\s*(.+)$/m.exec(text);
                if (m === null) return { root: current };
                const gitdir = resolve(current, m[1]!.trim());
                // `<主仓>/.git/worktrees/<名>` → 往上三级 = 主仓根
                if (gitdir.includes(`${sep}worktrees${sep}`)) {
                    return { root: current, mainRoot: resolve(gitdir, '..', '..', '..') };
                }
                return { root: current };
            } catch {
                return { root: current };
            }
        }
        if (current === dirname(current)) return undefined;
    }
}

/**
 * diy 内置技能目录 —— 跟着 npm 包一起发布的那一份（dsh 叫 `bundled`）。
 *
 * 两种布局：
 *   · 源码态 / 仓内 dist/：`import.meta.url` 是 `src/catalog.ts` 或 `dist/catalog.js`，
 *     往上都是包根 → `<包根>/skills`（`<here>/../skills`）。
 *   · npm 发行物（`npm-publish.mjs` 把 dist 内容摊成包根）：`<here>/skills`（目录已拷进 dist）。
 */
export function bundledSkillsDir(): string {
    const here = dirname(fileURLToPath(import.meta.url));
    const repoLayout = join(here, '..', 'skills');
    const publishedLayout = join(here, 'skills');
    return existsSync(repoLayout) ? repoLayout : existsSync(publishedLayout) ? publishedLayout : repoLayout;
}

/**
 * 解析参与扫描的根，**按优先级从低到高排**（后面的覆盖前面的）。
 *
 * 这个顺序就是 `skillsOf` 的合并语义：全局在最前（最容易被覆盖），项目在最末（最硬）。
 */
export function skillRoots(opts: SkillCatalogOptions): SkillRoot[] {
    const cwd = resolve(opts.cwd);
    const stop = resolve(opts.stopAt ?? homedir());
    const globalRoot = resolve(opts.globalRoot ?? join(homedir(), '.agents'));

    const roots: SkillRoot[] = [{ dir: join(globalRoot, 'skills'), source: 'global', rank: 300 }];
    for (const dir of opts.customDirs ?? []) roots.push({ dir: resolve(dir), source: 'custom', rank: 250 });
    for (const dir of opts.bundledRoots ?? [bundledSkillsDir()]) {
        // rank 小者胜：project(100) < custom(250) < global(300) < bundled(400)。
        // 内置排**最后**（2026-12-14，按业界口径）：用户装同名技能就是想覆盖内置，
        // 而包升级不该悄悄赢过用户那份（Claude Code / opencode / dsh 同序）。
        roots.push({ dir: resolve(dir), source: 'bundled', rank: 400 });
    }

    const git = gitRootsOf(cwd);
    const top = git?.root ?? (cwd === stop || cwd.startsWith(stop + sep) ? stop : cwd);

    // worktree：先垫主仓根（比本 worktree 的链**优先**低）
    if (git?.mainRoot !== undefined && git.mainRoot !== git.root) {
        roots.push({ dir: join(git.mainRoot, '.agents', 'skills'), source: 'project', rank: 100 });
    }

    // 项目链：从远到近（近者胜）
    const chain: string[] = [];
    for (let dir = cwd; ; dir = dirname(dir)) {
        chain.push(dir);
        if (dir === top || dir === dirname(dir)) break;
    }
    chain.reverse();
    for (const dir of chain) roots.push({ dir: join(dir, '.agents', 'skills'), source: 'project', rank: 100 });

    // 去重（同一目录只扫一次，取先出现的那条 = 优先级更低 / 更外）
    const seen = new Set<string>();
    return roots.filter((root) => {
        const key = resolve(root.dir);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

// ── 扫描 ──────────────────────────────────────────────────────────────────

function truthy(value: string | undefined): boolean {
    if (value === undefined) return true;
    const v = value.trim().toLowerCase();
    return !(v === 'false' || v === 'no' || v === '0');
}

function invocationOf(meta: Record<string, string>): SkillInvocation {
    return {
        // 照 pi 的 `disable-model-invocation` 与 dsh 的 `user-invocable`：缺省都可调
        modelInvocable: truthy(
            meta['disable-model-invocation'] === undefined ? 'true' : invert(meta['disable-model-invocation']),
        ),
        userInvocable: truthy(meta['user-invocable']),
    };
}

function invert(value: string | undefined): string {
    if (value === undefined) return 'true';
    return truthy(value) ? 'false' : 'true';
}

/**
 * 扫一个根。两种形态都收（照 dsh / pi）：
 *   · bundle：`<名>/SKILL.md`（可移植形态，优先；名字缺省 = 目录名）
 *   · flat：`<名>.md`（单文件技能；**必须自带 `name` 才算**，见下）
 *
 * 为什么 flat 要「自带 name」：`.agents/skills/DESCRIPTION.md` 这种目录说明在真实世界里
 * 就是裸 md（本机就有），它只有 description —— 按 flat 收进来会凭空多出一个叫
 * `DESCRIPTION` 的技能。名字是技能的寻址键，声明的才算。
 */
function scanRoot(root: SkillRoot, diagnostics: SkillDiagnostic[]): SkillItem[] {
    let entries: Dirent[];
    try {
        if (!existsSync(root.dir) || !statSync(root.dir).isDirectory()) return [];
        entries = readdirSync(root.dir, { withFileTypes: true });
    } catch {
        return [];
    }

    const out: SkillItem[] = [];
    /** `needsDeclaredName` = flat 形态：没有 yaml `name` 就不算技能 */
    const read = (file: string, fallbackName: string, needsDeclaredName: boolean): void => {
        let text: string;
        try {
            text = readFileSync(file, 'utf-8');
        } catch (error) {
            diagnostics.push({
                kind: 'read-failed',
                path: file,
                name: fallbackName,
                source: root.source,
                message: `读不了这个技能文件：${error instanceof Error ? error.message : String(error)}`,
            });
            return;
        }
        const meta = readFrontmatter(text);
        const declared = meta['name'];
        if (needsDeclaredName && (declared === undefined || declared === '')) return;
        const name = declared !== undefined && declared !== '' ? declared : fallbackName;
        const desc = (meta['description'] ?? '').trim();
        if (desc === '') {
            // pi 的口径：缺 description **不加载**（路由不了）；我们照样列出来但记一条诊断，
            // 免得人装了技能却不知道为什么没生效。
            diagnostics.push({
                kind: 'missing-description',
                path: file,
                name,
                source: root.source,
                message: '缺 description —— 模型没有判据判断什么时候该用它',
            });
        }
        if (!needsDeclaredName && declared !== undefined && declared !== '' && declared !== basename(dirname(file))) {
            diagnostics.push({
                kind: 'name-mismatch',
                path: file,
                name,
                source: root.source,
                message: `声明的名字「${declared}」与目录名「${basename(dirname(file))}」不一致（按声明的名字寻址）`,
            });
        }
        if (desc === '') return;
        out.push({
            name,
            desc,
            path: file,
            baseDir: dirname(file),
            source: root.source,
            rank: root.rank,
            invocation: invocationOf(meta),
        });
    };

    for (const entry of entries) {
        const full = join(root.dir, entry.name);
        try {
            let isDirectory = entry.isDirectory();
            let isFile = entry.isFile();
            if (entry.isSymbolicLink()) {
                isDirectory = statSync(full).isDirectory();
                isFile = statSync(full).isFile();
            }
            if (isDirectory) {
                if (entry.name.startsWith('.')) continue;
                const file = join(full, 'SKILL.md');
                if (existsSync(file)) read(file, entry.name, false);
                continue;
            }
            if (!isFile) continue;
            if (!entry.name.endsWith('.md') || entry.name === 'SKILL.md') continue;
            read(full, entry.name.slice(0, -'.md'.length), true);
        } catch {
            continue;
        }
    }
    return out;
}

interface ScanResult {
    readonly items: readonly SkillItem[];
    readonly diagnostics: readonly SkillDiagnostic[];
}

function scanAll(opts: SkillCatalogOptions): ScanResult {
    const diagnostics: SkillDiagnostic[] = [];
    const byName = new Map<string, SkillItem>();
    // 低优先在前：后写覆盖先写 = 高优先胜出
    for (const root of skillRoots(opts)) {
        for (const item of scanRoot(root, diagnostics)) {
            const winner = byName.get(item.name);
            if (winner !== undefined) {
                diagnostics.push({
                    kind: 'shadowed',
                    path: winner.path,
                    name: item.name,
                    source: item.source,
                    message: `同名技能被 ${root.source} 层（rank ${root.rank}）的 ${item.path} 覆盖（rank 小者胜：项目 > 用户 > 内置）`,
                });
            }
            byName.set(item.name, item);
        }
    }
    const items = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
    return { items, diagnostics };
}

// ── catalog ──────────────────────────────────────────────────────────────

/** 建一个 catalog。它是**有状态的**（缓存 + 脏标记），按「cwd 一族」建一个、长期持有。 */
export function createSkillCatalog(opts: SkillCatalogOptions): SkillCatalog {
    const interval = opts.rescanIntervalMs ?? 30_000;
    const now = opts.now ?? Date.now;
    let cache: { items: readonly SkillItem[]; diagnostics: readonly SkillDiagnostic[]; at: number } | null = null;
    let dirty = true;
    let scans = 0;

    const refresh = (): readonly SkillItem[] => {
        const result = scanAll(opts);
        scans += 1;
        cache = { ...result, at: now() };
        dirty = false;
        return cache.items;
    };

    const list = (): readonly SkillItem[] => {
        if (cache !== null && !dirty && (interval <= 0 || now() - cache.at < interval)) return cache.items;
        return refresh();
    };

    return {
        list,
        refresh,
        invalidate: () => {
            dirty = true;
        },
        get: (name) => list().find((item) => item.name === name),
        diagnostics: () => {
            list();
            return cache?.diagnostics ?? [];
        },
        stats: () => ({ scans, lastScanAt: cache?.at ?? 0, dirty, roots: skillRoots(opts) }),
    };
}

/**
 * 一次性取清单（**不缓存**）—— 给「现在就要一份、之后不再问」的调用方。
 *
 * 长期持有的宿主请用 `createSkillCatalog`：它才有「每步只读内存」的语义。
 */
export function skillsOf(opts: SkillCatalogOptions): SkillItem[] {
    return [...scanAll(opts).items];
}
