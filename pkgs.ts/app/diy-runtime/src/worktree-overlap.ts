// worktree-overlap.ts —— 并行派活的「文件范围 overlap 预检」（2027-01-01，Work #332 u2）。
//
// 为什么需要它（真实教训）：4 个 worker 同时开工、各自开 worktree，PR 开出来后「两两撞文件」
// （entity-runtime 的 system-context.ts / globals-schema.ts、apps/diy/server/app.ts …），
// 每个都要 rebase 解冲突 —— 派活时谁也不知道自己踩了谁的脚。
//
// 派活时（`works.spawn`）就能看一眼：
//   · 其他活跃 worktree 的**实际改动文件**（git：未提交 + 未合入提交；已合入且干净 = 空 → 不活跃）；
//   · 它们之间有没有互撞（同一文件被 ≥2 个 worktree 改）；
//   · 本次派活声明的文件范围（`fileScope`：文件路径或目录前缀）有没有撞上别人的已改文件。
//
// 分工：纯函数（findOverlaps / matchScope / findScopeHits / buildOverlapReport）好测；
// collectWorktreeChanges 调 git（GitRunner 可注入，测试不碰真仓库）。

import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { worktreesDirOf } from './worktree';

export { worktreesDirOf };

/** 一个 worktree 的改动文件集（`files` 为空 = 不活跃：已合入且干净） */
export interface WorktreeFileSet {
    readonly worktree: string;
    readonly files: readonly string[];
}

/** 一条命中：哪个文件、涉及哪些 worktree */
export interface OverlapHit {
    readonly path: string;
    readonly worktrees: readonly string[];
}

export interface WorktreeOverlapReport {
    /** 有改动的 worktree（空改动集的不算） */
    readonly active: readonly WorktreeFileSet[];
    /** 活跃 worktree 互撞（同一文件被 ≥2 个改） */
    readonly collisions: readonly OverlapHit[];
    /** 本次声明范围命中别人的已改文件 */
    readonly scopeHits: readonly OverlapHit[];
    /** 人读告警（没有命中就是空数组） */
    readonly warnings: readonly string[];
}

/** 同一文件出现在 ≥2 个 worktree 的改动集里 → 一条 collision（按路径排） */
export function findOverlaps(sets: readonly WorktreeFileSet[]): OverlapHit[] {
    const owners = new Map<string, Set<string>>();
    for (const set of sets) {
        for (const file of new Set(set.files)) {
            const bucket = owners.get(file) ?? new Set<string>();
            bucket.add(set.worktree);
            owners.set(file, bucket);
        }
    }
    return [...owners.entries()]
        .filter(([, names]) => names.size > 1)
        .map(([file, names]) => ({ path: file, worktrees: [...names].sort() }))
        .sort((a, b) => a.path.localeCompare(b.path));
}

/** 范围条目规范化：去 `./` 前缀与结尾 `/`；反斜杠统一成 `/` */
function normalizeScope(entry: string): string {
    return entry
        .replace(/\\/g, '/')
        .replace(/^\.\//, '')
        .replace(/\/+$/, '');
}

/** 命中「声明范围（文件或目录前缀）」的文件（目录前缀按路径边界匹配：`a/b` 不匹配 `a/bc.ts`） */
export function matchScope(files: readonly string[], scope: readonly string[]): string[] {
    const scopes = scope.map(normalizeScope).filter((s) => s !== '');
    if (scopes.length === 0) return [];
    return files.filter((file) => scopes.some((s) => file === s || file.startsWith(`${s}/`)));
}

/** 声明范围命中别的 worktree 的已改文件（每个 path×worktree 一条） */
export function findScopeHits(sets: readonly WorktreeFileSet[], scope: readonly string[]): OverlapHit[] {
    if (scope.length === 0) return [];
    const hits: OverlapHit[] = [];
    for (const set of sets) {
        for (const file of matchScope(set.files, scope)) {
            hits.push({ path: file, worktrees: [set.worktree] });
        }
    }
    return hits.sort(
        (a, b) => a.path.localeCompare(b.path) || (a.worktrees[0] ?? '').localeCompare(b.worktrees[0] ?? ''),
    );
}

/** 告警最多列多少条（多了折成一句「另有 N 条」——别把派活结果刷屏） */
const MAX_WARNINGS = 12;

/** 组装预检报告：活跃清单 + 互撞 + 声明范围命中 + 人读 warnings */
export function buildOverlapReport(
    sets: readonly WorktreeFileSet[],
    scope: readonly string[],
): WorktreeOverlapReport {
    const active = sets.filter((set) => set.files.length > 0);
    const collisions = findOverlaps(active);
    const scopeHits = findScopeHits(active, scope);
    const all: string[] = [];
    for (const hit of collisions) {
        all.push(`活跃 worktree 撞文件：${hit.path}（${hit.worktrees.join(' / ')}）`);
    }
    for (const hit of scopeHits) {
        all.push(`本次声明范围与 ${hit.worktrees.join(' / ')} 撞：${hit.path}`);
    }
    const warnings =
        all.length <= MAX_WARNINGS ? all : [...all.slice(0, MAX_WARNINGS), `…（另有 ${all.length - MAX_WARNINGS} 条）`];
    return { active, collisions, scopeHits, warnings };
}

/** git 调用（args 走 `git <args>`，cwd 指定 worktree）；失败抛错，调用方容错 */
export type GitRunner = (args: readonly string[], cwd: string) => string;

export interface WorktreeOverlapDeps {
    readonly readdir?: (dir: string) => Array<{ name: string; isDir: boolean }>;
    readonly git?: GitRunner;
}

export interface CollectWorktreeOptions {
    /** 排除的 worktree 名前缀（本次派活的 Work 自己：`<number>-`） */
    readonly excludePrefix?: string;
    /** 比较基线（缺省依次试 origin/main → main）；没基线就只看未提交改动 */
    readonly base?: string;
    readonly deps?: WorktreeOverlapDeps;
}

const defaultReaddir = (dir: string): Array<{ name: string; isDir: boolean }> =>
    readdirSync(dir, { withFileTypes: true }).map((entry) => ({ name: entry.name, isDir: entry.isDirectory() }));

const defaultGit: GitRunner = (args, cwd) =>
    execFileSync('git', [...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 << 20 });

/** 挑一个可用的合并基线（origin/main → main） */
function pickBase(dir: string, git: GitRunner, explicit: string | undefined): string | undefined {
    if (explicit !== undefined && explicit !== '') return explicit;
    for (const ref of ['origin/main', 'main']) {
        try {
            git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], dir);
            return ref;
        } catch {
            /* 试下一个 */
        }
    }
    return undefined;
}

/** 解析 `git status --porcelain=v1` 的行：`XY path`（重命名取 `old -> new` 的 new；引号包着的去掉引号） */
export function parseStatusPaths(status: string): string[] {
    const out: string[] = [];
    for (const line of status.split('\n')) {
        if (line.length < 4) continue;
        let p = line.slice(3).trim();
        const arrow = p.indexOf(' -> ');
        if (arrow !== -1) p = p.slice(arrow + 4);
        if (p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1);
        if (p !== '') out.push(p.replace(/\\/g, '/'));
    }
    return out;
}

/** 一个 worktree 的改动文件：未提交（status）+ 未合入提交（diff base...HEAD） */
function changedFilesOf(dir: string, git: GitRunner, base: string | undefined): string[] {
    const files = new Set<string>();
    try {
        for (const p of parseStatusPaths(git(['status', '--porcelain=v1', '-uall'], dir))) files.add(p);
    } catch {
        /* 单个 worktree 读不了不炸整个预检 */
    }
    const baseRef = pickBase(dir, git, base);
    if (baseRef !== undefined) {
        try {
            for (const line of git(['diff', '--name-only', `${baseRef}...HEAD`], dir).split('\n')) {
                const p = line.trim().replace(/\\/g, '/');
                if (p !== '') files.add(p);
            }
        } catch {
            /* 没有基线 / 仓库异常：只看未提交改动 */
        }
    }
    return [...files].sort();
}

/** 扫 `<repo>.worktrees/*`：每个 worktree 的改动文件集（排除本 Work 自己的编号前缀） */
export function collectWorktreeChanges(repoDir: string, options: CollectWorktreeOptions = {}): WorktreeFileSet[] {
    const readdir = options.deps?.readdir ?? defaultReaddir;
    const git = options.deps?.git ?? defaultGit;
    const root = worktreesDirOf(repoDir);
    let entries: Array<{ name: string; isDir: boolean }>;
    try {
        entries = readdir(root);
    } catch {
        return []; // 没有 .worktrees 目录 = 没建过 worktree
    }
    const out: WorktreeFileSet[] = [];
    for (const entry of entries) {
        if (!entry.isDir) continue;
        if (options.excludePrefix !== undefined && entry.name.startsWith(options.excludePrefix)) continue;
        out.push({
            worktree: entry.name,
            files: changedFilesOf(join(root, entry.name), git, options.base),
        });
    }
    return out;
}
