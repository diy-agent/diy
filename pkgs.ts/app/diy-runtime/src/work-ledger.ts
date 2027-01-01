// work-ledger.ts —— 需求 ↔ 任务 ↔ worktree/分支/PR 的自动汇总清单（2027-01-01，Work #274 u1）。
//
// 口径（用户 2027-01-01 确认）：**不新建表**——现状没有 worktree / branch / PR 字段；按约定自动汇总：
//   · worktree（新约定，2027-01-01 起强制）：`<仓库父目录>/<仓库目录名>.worktrees/<projectname>-<Work 号>-<主题>`
//     （如 `diy-274-legacy-items`）；**存量旧命名 `<Work 号>-<主题>` 仍认**；
//   · 分支（新约定）：`<type>/<projectname>-<号>-<主题>`（如 `feat/diy-274-legacy-items`；
//     也兼容 fix / docs / chore / refactor / perf 前缀）；**存量旧命名 `<type>/<号>-<主题>` 仍认**；
//   · PR：标题带 `(Work #号)`（也兼容 `（Work #号）` / `(#号)`），或 head 分支名带 `<号>-`。
//
// 分工：本文件的前半是纯函数（解析 / 匹配 / 组装，单测不碰 git / gh / fs）；
// 后半的 collectWorkLedgerEvidence 才碰外部（readdir / git / gh 都可注入）。

import { execFile } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { expandHome, githubRepoOf } from './git-repo';
import { worktreesDirOf } from './worktree';

const execFileP = promisify(execFile);

export interface LedgerWorktree {
    readonly name: string;
    readonly path: string;
}

export interface LedgerBranch {
    /** 去掉 `refs/heads/`、`origin/` 之后的短名（如 `feat/274-legacy-items`） */
    readonly name: string;
    /** 分支类型段（`feat` / `fix` / …） */
    readonly kind: string;
}

export interface LedgerPr {
    readonly number: number;
    readonly title: string;
    readonly state: string;
    readonly url: string;
    readonly headRefName: string;
    /** 怎么认出来的：标题里的 `(Work #号)` / 分支名里的 `<号>-` / 两者都命中 */
    readonly matchedBy: readonly ('title' | 'branch')[];
}

export interface LedgerWork {
    readonly id: string;
    readonly number: number;
    readonly title: string;
    readonly status: string;
    readonly projectId: string;
    readonly projectName: string | null;
    readonly repo: string | null;
    readonly workItems: readonly {
        readonly id: string;
        readonly number: number;
        readonly workitem: string;
        readonly status: string;
        readonly priority?: string;
    }[];
    readonly worktrees: readonly LedgerWorktree[];
    readonly branches: readonly LedgerBranch[];
    readonly prs: readonly LedgerPr[];
}

export interface WorkLedger {
    readonly generatedAt: number;
    readonly rows: readonly LedgerWork[];
    /** 认不出所属 Work 的残留（数字违规 / Work 已删除等）—— 别把它们藏起来 */
    readonly unmatched: {
        readonly worktrees: readonly LedgerWorktree[];
        readonly branches: readonly LedgerBranch[];
        readonly prs: readonly LedgerPr[];
    };
    /** 外部读取的错误（没装 gh / 某仓库读失败）；不影响其余行 */
    readonly notes: readonly string[];
}

/**
 * 从「项目名 + 号 + 主题」的尾巴里取 Work 号：
 *   · 给了 projectName 且名字以 `<projectName>-` 开头 → 先剥掉它，再取开头 `<号>-`；
 *   · 否则按段找**最早一个纯数字段**（后跟 `-`）：既认旧 `<号>-<主题>`，也认新 `<project>-<号>-<主题>`。
 */
function workNumberInSlug(slug: string, projectName?: string): number | undefined {
    let rest = slug;
    if (projectName !== undefined && projectName !== '') {
        const prefix = `${projectName}-`;
        if (rest.startsWith(prefix)) rest = rest.slice(prefix.length);
    }
    const match = /(?:^|-)(\d+)-/.exec(rest);
    if (match === null) return undefined;
    const n = Number(match[1]);
    return Number.isInteger(n) && n > 0 ? n : undefined;
}

/**
 * worktree 目录名 → Work 号：
 *   · 新约定 `<projectname>-<号>-<主题>`（如 `diy-274-legacy-items`）；
 *   · 存量旧命名 `<号>-<主题>`（如 `274-legacy-items`）。
 * `projectName` 给了就先剥 `<projectname>-`（项目名含数字 / 横线时更准）；不给也能按数字段认。
 */
export function parseWorktreeName(name: string, projectName?: string): number | undefined {
    return workNumberInSlug(name, projectName);
}

/**
 * 分支名 → Work 号 + 类型段：
 *   · 新约定 `<type>/<projectname>-<号>-<主题>`（如 `feat/diy-274-legacy-items`）；
 *   · 存量旧命名 `<type>/<号>-<主题>`（如 `feat/274-legacy-items`）；
 * 也兼容 fix/docs/chore/refactor/perf 前缀；先去掉 `origin/`。
 */
export function parseBranchName(
    name: string,
    projectName?: string,
): { number: number; kind: string } | undefined {
    const short = name.replace(/^origin\//, '');
    const match = /^([a-z]+)\/(.+)$/.exec(short);
    if (match === null) return undefined;
    const kind = match[1]!;
    const number = workNumberInSlug(match[2]!, projectName);
    if (number === undefined) return undefined;
    return { number, kind };
}

/**
 * PR 标题 → 括号里的 Work 号：`(Work #274)` / `（Work #330 u1/u5）` / `(#312)`。
 * 只认「括号开头 + 可选 Work + #号」——正文里随便出现的 `#123` 不算。
 */
export function parsePrTitleWorkNumbers(title: string): number[] {
    const numbers: number[] = [];
    const re = /[（(]\s*(?:Work\s+)?#(\d+)(?:\.\d+)?(?:\s[^)）]*)?[)）]/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(title)) !== null) {
        const n = Number(match[1]);
        if (Number.isInteger(n) && n > 0 && !numbers.includes(n)) numbers.push(n);
    }
    return numbers;
}

export interface LedgerProjectInput {
    readonly id: string;
    readonly name: string;
    readonly dir: string | null;
}

export interface LedgerWorkInput {
    readonly id: string;
    readonly number: number;
    readonly title: string;
    readonly status: string;
    readonly projectId: string;
}

export interface LedgerWorkItemInput {
    readonly id: string;
    readonly number: number;
    readonly workitem: string;
    readonly status: string;
    readonly priority?: string;
}

export interface LedgerEvidence {
    readonly worktrees: ReadonlyMap<string, readonly LedgerWorktree[]>; // projectId → worktrees
    readonly branches: ReadonlyMap<string, readonly LedgerBranch[]>;
    readonly prs: ReadonlyMap<string, readonly LedgerPr[]>;
    readonly repoByProject: ReadonlyMap<string, string | null>;
    readonly notes: readonly string[];
}

export function buildWorkLedger(input: {
    generatedAt: number;
    projects: readonly LedgerProjectInput[];
    works: readonly LedgerWorkInput[];
    /** 判定「残留」用的已知 Work 号（缺省 = 本次列出的 works；includeClosed=false 时传全量避免旧 PR 全变残留） */
    knownWorkNumbers?: readonly number[];
    workItemsByWork: ReadonlyMap<string, readonly LedgerWorkItemInput[]>;
    evidence: LedgerEvidence;
}): WorkLedger {
    const projectById = new Map(input.projects.map((p) => [p.id, p] as const));
    const workNumbers = new Set(input.knownWorkNumbers ?? input.works.map((w) => w.number));
    const usedWorktreeKeys = new Set<string>();
    const usedBranchKeys = new Set<string>();
    const usedPrKeys = new Set<string>();

    const rows: LedgerWork[] = [];
    for (const work of input.works) {
        const project = projectById.get(work.projectId);
        const repo = input.evidence.repoByProject.get(work.projectId) ?? null;
        const worktrees: LedgerWorktree[] = [];
        const branches: LedgerBranch[] = [];
        const prs: LedgerPr[] = [];
        for (const [projectId, list] of input.evidence.worktrees) {
            const projectName = projectById.get(projectId)?.name;
            for (const wt of list) {
                if (parseWorktreeName(wt.name, projectName) === work.number) {
                    worktrees.push(wt);
                    usedWorktreeKeys.add(`${projectId}\0${wt.path}`);
                }
            }
        }
        for (const [projectId, list] of input.evidence.branches) {
            const projectName = projectById.get(projectId)?.name;
            for (const branch of list) {
                if (parseBranchName(branch.name, projectName)?.number === work.number) {
                    branches.push(branch);
                    usedBranchKeys.add(`${projectId}\0${branch.name}`);
                }
            }
        }
        for (const [projectId, list] of input.evidence.prs) {
            const projectName = projectById.get(projectId)?.name;
            for (const pr of list) {
                const hit =
                    parsePrTitleWorkNumbers(pr.title).includes(work.number) ||
                    parseBranchName(pr.headRefName, projectName)?.number === work.number;
                if (hit) {
                    prs.push(pr);
                    usedPrKeys.add(`${projectId}\0${String(pr.number)}`);
                }
            }
        }
        rows.push({
            id: work.id,
            number: work.number,
            title: work.title,
            status: work.status,
            projectId: work.projectId,
            projectName: project?.name ?? null,
            repo,
            workItems: input.workItemsByWork.get(work.id) ?? [],
            worktrees: worktrees.sort((a, b) => a.name.localeCompare(b.name)),
            branches: branches.sort((a, b) => a.name.localeCompare(b.name)),
            prs: prs.sort((a, b) => b.number - a.number),
        });
    }
    rows.sort((a, b) => b.number - a.number);

    // 残留：某一项目里出现过、但没有任何 Work 号能接住的项（按「不在本次 works 号集合」判）
    const unmatched = { worktrees: [] as LedgerWorktree[], branches: [] as LedgerBranch[], prs: [] as LedgerPr[] };
    for (const [projectId, list] of input.evidence.worktrees) {
        const projectName = projectById.get(projectId)?.name;
        for (const wt of list) {
            const n = parseWorktreeName(wt.name, projectName);
            if (!usedWorktreeKeys.has(`${projectId}\0${wt.path}`) && (n === undefined || !workNumbers.has(n))) {
                unmatched.worktrees.push(wt);
            }
        }
    }
    for (const [projectId, list] of input.evidence.branches) {
        const projectName = projectById.get(projectId)?.name;
        for (const branch of list) {
            const n = parseBranchName(branch.name, projectName)?.number;
            if (!usedBranchKeys.has(`${projectId}\0${branch.name}`) && (n === undefined || !workNumbers.has(n))) {
                unmatched.branches.push(branch);
            }
        }
    }
    for (const [projectId, list] of input.evidence.prs) {
        const projectName = projectById.get(projectId)?.name;
        for (const pr of list) {
            const nums = parsePrTitleWorkNumbers(pr.title);
            const branchNum = parseBranchName(pr.headRefName, projectName)?.number;
            const hit = nums.some((n) => workNumbers.has(n)) || (branchNum !== undefined && workNumbers.has(branchNum));
            if (!usedPrKeys.has(`${projectId}\0${String(pr.number)}`) && !hit) unmatched.prs.push(pr);
        }
    }
    return { generatedAt: input.generatedAt, rows, unmatched, notes: input.evidence.notes };
}

// ═══════════════════════════════════════════════════════
//  外部读取（fs / git / gh；均可注入，测试不碰真仓）
// ═══════════════════════════════════════════════════════

export interface LedgerDeps {
    readonly readdir?: (dir: string) => Promise<Array<{ name: string; isDir: boolean }>>;
    readonly runGit?: (dir: string, args: readonly string[]) => Promise<string>;
    readonly runGh?: (repo: string) => Promise<string>;
    readonly githubRepoOf?: (dir: string) => Promise<string | undefined>;
    readonly expandHome?: (dir: string) => string;
    readonly now?: () => number;
    readonly ghCache?: Map<string, { at: number; prs: readonly LedgerPr[] }>;
}

const defaultReaddir = async (dir: string): Promise<Array<{ name: string; isDir: boolean }>> => {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.map((entry) => ({ name: entry.name, isDir: entry.isDirectory() }));
};

const defaultRunGit = async (dir: string, args: readonly string[]): Promise<string> => {
    const { stdout } = await execFileP('git', ['-C', dir, ...args], {
        encoding: 'utf8',
        timeout: 10_000,
        maxBuffer: 16 << 20,
        // default-params-ok: 子进程 git 禁交互提示（不是业务参数缺省）
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return stdout;
};

const defaultRunGh = async (repo: string): Promise<string> => {
    const { stdout } = await execFileP(
        'gh',
        ['pr', 'list', '--repo', repo, '--state', 'all', '--limit', '200', '--json', 'number,title,state,url,headRefName'],
        {
            encoding: 'utf8',
            timeout: 20_000,
            maxBuffer: 16 << 20,
            // default-params-ok: 子进程 gh 禁用交互提示（不是业务参数缺省）
            env: { ...process.env, GH_PROMPT_DISABLED: '1' },
        },
    );
    return stdout;
};

const GH_CACHE_TTL_MS = 60_000;

/** 解析 gh pr list JSON → LedgerPr 列表（标题 / 分支号都解析一遍；不认识的抛给调用方容错） */
export function parseGhPrs(json: string): Array<{
    number: number;
    title: string;
    state: string;
    url: string;
    headRefName: string;
}> {
    let parsed: unknown;
    try {
        parsed = JSON.parse(json);
    } catch {
        return [];
    }
    if (!Array.isArray(parsed)) return [];
    const out: Array<{ number: number; title: string; state: string; url: string; headRefName: string }> = [];
    for (const row of parsed) {
        if (typeof row !== 'object' || row === null) continue;
        const r = row as Record<string, unknown>;
        if (typeof r.number !== 'number' || !Number.isInteger(r.number)) continue;
        out.push({
            number: r.number,
            title: typeof r.title === 'string' ? r.title : '',
            state: typeof r.state === 'string' ? r.state : '',
            url: typeof r.url === 'string' ? r.url : '',
            headRefName: typeof r.headRefName === 'string' ? r.headRefName : '',
        });
    }
    return out;
}

/** 按约定把 PR 打上命中方式（`title` / `branch`）；两者都没命中的也保留（unmatched 要报） */
function tagPrs(prs: ReturnType<typeof parseGhPrs>): LedgerPr[] {
    return prs.map((pr) => {
        const matchedBy: Array<'title' | 'branch'> = [];
        if (parsePrTitleWorkNumbers(pr.title).length > 0) matchedBy.push('title');
        if (parseBranchName(pr.headRefName) !== undefined) matchedBy.push('branch');
        return { ...pr, matchedBy };
    });
}

export async function collectWorkLedgerEvidence(
    projects: readonly LedgerProjectInput[],
    deps: LedgerDeps = {},
): Promise<LedgerEvidence> {
    const readdirImpl = deps.readdir ?? defaultReaddir;
    const runGit = deps.runGit ?? defaultRunGit;
    const runGh = deps.runGh ?? defaultRunGh;
    const repoOf = deps.githubRepoOf ?? githubRepoOf;
    const expand = deps.expandHome ?? expandHome;
    const now = deps.now ?? Date.now;
    const ghCache = deps.ghCache ?? new Map<string, { at: number; prs: readonly LedgerPr[] }>();

    const ghInflight = new Map<string, Promise<readonly LedgerPr[]>>();
    const prsOfRepo = (repo: string): Promise<readonly LedgerPr[]> => {
        const inflight = ghInflight.get(repo);
        if (inflight !== undefined) return inflight;
        const promise = (async (): Promise<readonly LedgerPr[]> => {
            const cached = ghCache.get(repo);
            if (cached !== undefined && now() - cached.at < GH_CACHE_TTL_MS) return cached.prs;
            try {
                const raw = await runGh(repo);
                const list = tagPrs(parseGhPrs(raw));
                ghCache.set(repo, { at: now(), prs: list });
                return list;
            } catch (error) {
                ghCache.set(repo, { at: now(), prs: [] });
                throw error;
            }
        })();
        ghInflight.set(repo, promise);
        return promise;
    };

    const perProject = await Promise.all(
        projects.map(async (project) => {
            const notes: string[] = [];
            const dirRaw = (project.dir ?? '').trim();
            const dir = dirRaw === '' ? null : expand(dirRaw);
            if (dir === null) {
                return {
                    id: project.id,
                    worktrees: [] as LedgerWorktree[],
                    branches: [] as LedgerBranch[],
                    prs: [] as LedgerPr[],
                    repo: null as string | null,
                    notes,
                };
            }
            // worktree：扫 `<repo>.worktrees/*`（只看目录；不符合约定的忽略）
            const wtRoot = worktreesDirOf(dir);
            let wtList: LedgerWorktree[] = [];
            try {
                const entries = await readdirImpl(wtRoot);
                for (const entry of entries) {
                    if (!entry.isDir) continue;
                    if (parseWorktreeName(entry.name, project.name) === undefined) continue;
                    wtList.push({ name: entry.name, path: join(wtRoot, entry.name) });
                }
            } catch {
                wtList = [];
            }
            wtList.sort((a, b) => a.name.localeCompare(b.name));
            // 分支：本地 + origin 远程；只留符合 `<type>/<号>-<主题>` 的
            let branchList: LedgerBranch[] = [];
            try {
                const raw = await runGit(dir, [
                    'for-each-ref',
                    '--format=%(refname:short)',
                    'refs/heads',
                    'refs/remotes/origin',
                ]);
                const seen = new Set<string>();
                for (const line of raw.split('\n')) {
                    const name = line.trim();
                    if (name === '' || name === 'origin/HEAD' || name === 'origin') continue;
                    const short = name.replace(/^origin\//, '');
                    if (seen.has(short)) continue;
                    const parsed = parseBranchName(short, project.name);
                    if (parsed === undefined) continue;
                    seen.add(short);
                    branchList.push({ name: short, kind: parsed.kind });
                }
            } catch (error) {
                notes.push(`${project.name}：读 git 分支失败（${errorText(error)}）`);
            }
            branchList.sort((a, b) => a.name.localeCompare(b.name));
            // PR：按仓库归属查 gh（缓存 60s；失败只记 note，不影响其余项）
            let repo: string | undefined;
            try {
                repo = await repoOf(dir);
            } catch {
                repo = undefined;
            }
            let prList: readonly LedgerPr[] = [];
            if (repo !== undefined) {
                try {
                    prList = await prsOfRepo(repo);
                } catch (error) {
                    notes.push(`gh pr list ${repo} 失败（${errorText(error)}）`);
                }
            }
            return { id: project.id, worktrees: wtList, branches: branchList, prs: prList, repo: repo ?? null, notes };
        }),
    );

    const worktrees = new Map<string, readonly LedgerWorktree[]>();
    const branches = new Map<string, readonly LedgerBranch[]>();
    const prs = new Map<string, readonly LedgerPr[]>();
    const repoByProject = new Map<string, string | null>();
    const notes: string[] = [];
    for (const entry of perProject) {
        worktrees.set(entry.id, entry.worktrees);
        branches.set(entry.id, entry.branches);
        prs.set(entry.id, entry.prs);
        repoByProject.set(entry.id, entry.repo);
        notes.push(...entry.notes);
    }
    return { worktrees, branches, prs, repoByProject, notes };
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
