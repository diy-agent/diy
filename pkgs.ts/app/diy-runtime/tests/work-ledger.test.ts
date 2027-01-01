// work-ledger.test.ts —— 需求↔任务↔worktree/分支/PR 自动汇总（Work #274 u1）。
//
// 钉住的是「约定 → 清单」：
//   · worktree 目录 `<号>-<主题>` / 分支 `feat/<号>-<主题>` / PR 标题 `(Work #号)` / head 分支号；
//   · 同一个 PR 同时命中标题与分支号时，两个 Work 都能看到它；
//   · 认不出所属 Work 的残留进 unmatched（不藏起来）；
//   · 外部读取（git / gh / fs）失败只进 notes，不影响其它行。

import { describe, expect, it } from 'vitest';

import {
    buildWorkLedger,
    collectWorkLedgerEvidence,
    parseBranchName,
    parseGhPrs,
    parsePrTitleWorkNumbers,
    parseWorktreeName,
    type LedgerEvidence,
    type LedgerPr,
} from '../src/work-ledger';

describe('解析约定', () => {
    it('worktree 目录名：兼容新 <projectname>-<号>-<主题> 与旧 <号>-<主题>；非目录号不算', () => {
        // 新命名（2027-01-01 起强制）
        expect(parseWorktreeName('diy-274-legacy-items')).toBe(274);
        expect(parseWorktreeName('my-app-304-misc-bugs')).toBe(304);
        expect(parseWorktreeName('proj2-274-x', 'proj2')).toBe(274); // 项目名带数字：按 projectName 精确剥前缀
        expect(parseWorktreeName('proj-7-274-x', 'proj-7')).toBe(274); // 项目名带横线
        // 旧命名（存量仍认）
        expect(parseWorktreeName('274-legacy-items')).toBe(274);
        expect(parseWorktreeName('304-misc-bugs')).toBe(304);
        expect(parseWorktreeName('2740-other')).toBe(2740);
        expect(parseWorktreeName('274')).toBeUndefined();
        expect(parseWorktreeName('legacy-274')).toBeUndefined();
        expect(parseWorktreeName('0-zero')).toBeUndefined();
    });

    it('分支名：兼容新 <type>/<projectname>-<号>-<主题> 与旧 <type>/<号>-<主题>（去 origin/）', () => {
        // 新命名
        expect(parseBranchName('feat/diy-274-legacy-items')).toEqual({ number: 274, kind: 'feat' });
        expect(parseBranchName('origin/fix/my-app-321-cache-ttl')).toEqual({ number: 321, kind: 'fix' });
        expect(parseBranchName('feat/proj2-274-x', 'proj2')).toEqual({ number: 274, kind: 'feat' });
        // 旧命名
        expect(parseBranchName('feat/274-legacy-items')).toEqual({ number: 274, kind: 'feat' });
        expect(parseBranchName('origin/fix/321-cache-ttl')).toEqual({ number: 321, kind: 'fix' });
        expect(parseBranchName('docs/dev-flow-skills')).toBeUndefined();
        expect(parseBranchName('feat/274')).toBeUndefined();
    });

    it('PR 标题里的 (Work #号)：中英文括号 / 带 u 说明 / 旧写法 (#号)', () => {
        expect(parsePrTitleWorkNumbers('feat(x): 某某（Work #330 u1/u5）')).toEqual([330]);
        expect(parsePrTitleWorkNumbers('feat(work): Work 卡交互 (#312)')).toEqual([312]);
        expect(parsePrTitleWorkNumbers('chore: 没写号的 PR')).toEqual([]);
        expect(parsePrTitleWorkNumbers('fix: 正文里顺口提 #999 不算')).toEqual([]);
        expect(parsePrTitleWorkNumbers('a (#1) b (Work #2)')).toEqual([1, 2]);
    });

    it('gh pr list JSON 解析：坏形状不炸，缺字段跳过', () => {
        expect(
            parseGhPrs(
                JSON.stringify([
                    { number: 7, title: 't', state: 'OPEN', url: 'u', headRefName: 'feat/7-x' },
                    { number: 'bad' },
                    null,
                ]),
            ),
        ).toEqual([{ number: 7, title: 't', state: 'OPEN', url: 'u', headRefName: 'feat/7-x' }]);
        expect(parseGhPrs('not json')).toEqual([]);
    });
});

describe('buildWorkLedger', () => {
    function evidence(over: Partial<LedgerEvidence> = {}): LedgerEvidence {
        return {
            worktrees: new Map(),
            branches: new Map(),
            prs: new Map(),
            repoByProject: new Map([['p1', 'diy-agent/diy']]),
            notes: [],
            ...over,
        };
    }

    it('按约定把 worktree / 分支 / PR 归到 Work 行；同时命中标题和分支的 PR 两边都算', () => {
        const evidenceMap = evidence({
            worktrees: new Map([
                [
                    'p1',
                    [
                        // 新命名（projectname 前缀）
                        { name: 'diy-274-legacy', path: '/repo/diy.worktrees/diy-274-legacy' },
                        // 旧命名（存量）
                        { name: '274-old', path: '/repo/diy.worktrees/274-old' },
                    ],
                ],
            ]),
            branches: new Map([
                [
                    'p1',
                    [
                        { name: 'feat/diy-274-legacy', kind: 'feat' },
                        { name: 'feat/274-old', kind: 'feat' },
                        { name: 'feat/275-other', kind: 'feat' },
                    ],
                ],
            ]),
            prs: new Map([
                [
                    'p1',
                    [
                        {
                            number: 1432,
                            title: 'feat: 三件遗留（Work #274 u1/u5/u8）',
                            state: 'OPEN',
                            url: 'u1432',
                            headRefName: 'feat/diy-274-legacy',
                            matchedBy: ['title', 'branch'],
                        },
                        {
                            number: 1433,
                            title: 'fix: 标题只写 (#275)',
                            state: 'MERGED',
                            url: 'u1433',
                            headRefName: 'feat/999-mismatch',
                            matchedBy: ['title', 'branch'],
                        },
                    ],
                ],
            ]),
        });
        const ledger = buildWorkLedger({
            generatedAt: 1000,
            projects: [{ id: 'p1', name: 'diy', dir: '/repo/diy' }],
            works: [
                { id: 'w274', number: 274, title: '遗留需求', status: 'open', projectId: 'p1' },
                { id: 'w275', number: 275, title: '别的', status: 'open', projectId: 'p1' },
            ],
            workItemsByWork: new Map([
                ['w274', [{ id: 'u1', number: 1, workitem: '台账', status: 'open' }]],
            ]),
            evidence: evidenceMap,
        });
        expect(ledger.rows.map((row) => row.number)).toEqual([275, 274]);
        const row274 = ledger.rows.find((row) => row.number === 274)!;
        expect(row274.worktrees.map((wt) => wt.name)).toEqual(['274-old', 'diy-274-legacy']);
        expect(row274.branches.map((b) => b.name)).toEqual(['feat/274-old', 'feat/diy-274-legacy']);
        expect(row274.prs.map((pr) => pr.number)).toEqual([1432]);
        expect(row274.workItems).toHaveLength(1);
        expect(row274.repo).toBe('diy-agent/diy');

        const row275 = ledger.rows.find((row) => row.number === 275)!;
        expect(row275.branches.map((b) => b.name)).toEqual(['feat/275-other']);
        expect(row275.prs.map((pr) => pr.number)).toEqual([1433]);
        expect(row275.worktrees).toEqual([]);
    });

    it('认不出所属 Work 的残留进 unmatched（不静默丢）', () => {
        const ledger = buildWorkLedger({
            generatedAt: 1,
            projects: [{ id: 'p1', name: 'diy', dir: '/repo/diy' }],
            works: [{ id: 'w274', number: 274, title: 'x', status: 'open', projectId: 'p1' }],
            workItemsByWork: new Map(),
            evidence: evidence({
                worktrees: new Map([['p1', [{ name: '999-gone', path: '/w/999-gone' }]]]),
                branches: new Map([['p1', [{ name: 'feat/999-gone', kind: 'feat' }]]]),
                prs: new Map([
                    [
                        'p1',
                        [
                            {
                                number: 5,
                                title: 'chore: 无 Work 号',
                                state: 'OPEN',
                                url: 'u5',
                                headRefName: 'random-branch',
                                matchedBy: [],
                            } satisfies LedgerPr,
                        ],
                    ],
                ]),
            }),
        });
        expect(ledger.unmatched.worktrees.map((wt) => wt.name)).toEqual(['999-gone']);
        expect(ledger.unmatched.branches.map((b) => b.name)).toEqual(['feat/999-gone']);
        expect(ledger.unmatched.prs.map((pr) => pr.number)).toEqual([5]);
        expect(ledger.rows[0]?.prs).toEqual([]);
    });
});

describe('collectWorkLedgerEvidence（外部读取可注入）', () => {
    it('读 worktree 目录 / git 分支 / gh PR；gh 失败只记 note 不抛', async () => {
        const evidence = await collectWorkLedgerEvidence(
            [
                { id: 'p1', name: 'diy', dir: '/repo/diy' },
                { id: 'p2', name: 'bad', dir: '/repo/bad' },
            ],
            {
                expandHome: (p) => p,
                readdir: async (dir) => {
                    if (dir === '/repo/diy.worktrees') {
                        return [
                            { name: '274-legacy', isDir: true },
                            { name: 'diy-275-new', isDir: true },
                            { name: 'notes.md', isDir: false },
                            { name: 'dev-flow-skills', isDir: true },
                        ];
                    }
                    throw new Error('ENOENT');
                },
                githubRepoOf: async (dir) => (dir === '/repo/diy' ? 'diy-agent/diy' : undefined),
                runGit: async (dir) => {
                    if (dir !== '/repo/diy') throw new Error('not a git repo');
                    return 'main\nfeat/274-legacy\nfeat/diy-275-new\norigin/feat/274-legacy\norigin/HEAD\ndocs/other\n';
                },
                runGh: async () => {
                    throw new Error('gh not logged in');
                },
            },
        );
        expect(evidence.worktrees.get('p1')).toEqual([
            { name: '274-legacy', path: '/repo/diy.worktrees/274-legacy' },
            { name: 'diy-275-new', path: '/repo/diy.worktrees/diy-275-new' },
        ]);
        expect(evidence.worktrees.get('p2')).toEqual([]);
        expect(evidence.branches.get('p1')).toEqual([
            { name: 'feat/274-legacy', kind: 'feat' },
            { name: 'feat/diy-275-new', kind: 'feat' },
        ]);
        expect(evidence.prs.get('p1')).toEqual([]);
        expect(evidence.notes.some((note) => note.includes('gh pr list'))).toBe(true);
        expect(evidence.notes.some((note) => note.includes('读 git 分支失败'))).toBe(true);
        expect(evidence.repoByProject.get('p1')).toBe('diy-agent/diy');
    });

    it('gh 结果按仓库缓存 60s；过期才重查', async () => {
        let calls = 0;
        let clock = 1000;
        const cache = new Map<string, { at: number; prs: readonly LedgerPr[] }>();
        const deps = {
            expandHome: (p: string) => p,
            readdir: async () => [],
            runGit: async () => '',
            githubRepoOf: async () => 'diy-agent/diy',
            runGh: async () => {
                calls += 1;
                return JSON.stringify([
                    { number: 1, title: 'x (Work #274)', state: 'OPEN', url: 'u', headRefName: 'feat/274-x' },
                ]);
            },
            ghCache: cache,
            now: () => clock,
        };
        await collectWorkLedgerEvidence([{ id: 'p1', name: 'diy', dir: '/repo/diy' }], deps);
        await collectWorkLedgerEvidence([{ id: 'p1', name: 'diy', dir: '/repo/diy' }], deps);
        expect(calls).toBe(1);
        clock += 61_000;
        await collectWorkLedgerEvidence([{ id: 'p1', name: 'diy', dir: '/repo/diy' }], deps);
        expect(calls).toBe(2);
    });
});
