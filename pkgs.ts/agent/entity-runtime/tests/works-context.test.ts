// works-context.test.ts —— dir bot 上下文自动挂「进行中 Work」（vars.works，2026-12-28 u74）。
//
// 口径：
//   · 进行中（open）的 Work 自动进 vars.works（map，key = Work 号）；2026-12-28 u80 去聚焦：全部平权（无 focused）；
//   · 归档（closed）的 Work 不再出现（归档 = 不再进 context）；
//   · 每个 Work 只列未 closed 的 WorkItem（open / done），closed 只进 counts；
//   · 条数过线退化成 counts + note。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { defaultFlowCatalog } from '@diy-agent/protocol';
import { worksContextValue, type WorkContextFacts } from '@diy-agent/work';
import type { Chat } from '@diy-agent/protocol';

import { TEST_PROJECT_ID, openTestStore } from './test-store';
import { BOT_A, makeChat } from './support/harness';

const dirs: string[] = [];
function tmp(): string {
    const dir = mkdtempSync(join(tmpdir(), 'works-ctx-'));
    dirs.push(dir);
    return dir;
}
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function item(id: string, status: 'open' | 'done' | 'closed', seq: number, workitem = `工作 ${id}`) {
    return { id, workitem, status, seq, number: seq };
}

function work(overrides: Partial<WorkContextFacts> & { id: string; number: number; title: string }): WorkContextFacts {
    return { status: 'open', workItems: [], ...overrides };
}

describe('worksContextValue：进行中 Work 的 map（vars.works）', () => {
    it('空 / 全归档 → undefined（整节缺席）', () => {
        expect(worksContextValue({ works: [] })).toBeUndefined();
        expect(
            worksContextValue({ works: [work({ id: 'w1', number: 1, title: '已归档', status: 'closed' })] }),
        ).toBeUndefined();
    });

    it('按 Work 号做 key；带 id/title/approvalMode/flow/items/counts；无 focused；closed Work 不进', () => {
        const value = worksContextValue({
            catalog: defaultFlowCatalog(),
            defaultApprovalMode: 'auto',
            works: [
                work({
                    id: 'w1',
                    number: 225,
                    title: '进行中一',
                    flowId: 'normal',
                    flowCurrent: 'accept',
                    workItems: [item('u1', 'open', 1), item('u2', 'done', 2), item('u3', 'closed', 3)],
                }),
                work({
                    id: 'w2',
                    number: 226,
                    title: '进行中二',
                    approvalMode: 'human',
                    workItems: [item('u4', 'open', 1, '一条很长的标题')],
                }),
                work({ id: 'w3', number: 227, title: '已归档', status: 'closed', workItems: [item('u9', 'open', 1)] }),
            ],
        });
        expect(Object.keys(value ?? {})).toEqual(['225', '226']);
        expect(value?.['225']).toMatchObject({
            id: 'w1',
            title: '进行中一',
            approvalMode: 'auto',
            counts: { open: 1, done: 1, closed: 1 },
        });
        expect(value?.['225']).not.toHaveProperty('focused');
        // 只列未 closed 的 WorkItem
        expect(value?.['225']?.items).toEqual(['- [open] #1 工作 u1 (u1)', '- [done] #2 工作 u2 (u2)']);
        expect(value?.['225']?.flow).toMatchObject({ id: 'normal', current: 'accept', done: false });
        expect(value?.['226']).toMatchObject({ approvalMode: 'human', counts: { open: 1, done: 0, closed: 0 } });
        expect(value?.['226']).not.toHaveProperty('flow');
        expect(value?.['227']).toBeUndefined();
    });

    it('优先级：Work 条目 priority = WorkItems 最大优先级投影；条目行上设了的带 P0~P3', () => {
        const value = worksContextValue({
            works: [
                work({
                    id: 'w1',
                    number: 1,
                    title: '带优先级',
                    workItems: [
                        { ...item('u1', 'open', 1), priority: 'P2' as const },
                        { ...item('u2', 'done', 2), priority: 'P0' as const },
                        item('u3', 'open', 3),
                    ],
                }),
                work({ id: 'w2', number: 2, title: '未定级', workItems: [item('u4', 'open', 1)] }),
            ],
        });
        expect(value?.['1']?.priority).toBe('P0');
        expect(value?.['1']?.items).toEqual([
            '- [open] P2 #1 工作 u1 (u1)',
            '- [done] P0 #2 工作 u2 (u2)',
            '- [open] #3 工作 u3 (u3)',
        ]);
        expect(value?.['2']).not.toHaveProperty('priority');
        expect(value?.['2']?.items).toEqual(['- [open] #1 工作 u4 (u4)']);
    });

    it('审批挡三层生效：Work 覆写 → project bot 覆写 → 全局 → auto', () => {
        const base = work({ id: 'w1', number: 1, title: 'Work', workItems: [item('u1', 'open', 1)] });
        // project bot 覆盖全局
        expect(
            worksContextValue({
                works: [base],
                defaultApprovalMode: 'auto',
                projectApprovalMode: 'human',
            })?.['1']?.approvalMode,
        ).toBe('human');
        // Work 覆写压过 project bot
        expect(
            worksContextValue({
                works: [{ ...base, approvalMode: 'auto' }],
                defaultApprovalMode: 'auto',
                projectApprovalMode: 'human',
            })?.['1']?.approvalMode,
        ).toBe('auto');
        // 都没设时跟全局
        expect(
            worksContextValue({ works: [base], defaultApprovalMode: 'human', projectApprovalMode: null })?.['1']
                ?.approvalMode,
        ).toBe('human');
    });

    it('全部 closed 的 open Work：不出 items、counts.closed 记数（仍挂在 map 里等归档 / 验收）', () => {
        const value = worksContextValue({
            works: [work({ id: 'w1', number: 1, title: '待归档', workItems: [item('u1', 'closed', 1)] })],
        });
        expect(value?.['1']?.counts).toEqual({ open: 0, done: 0, closed: 1 });
        expect(value?.['1']).not.toHaveProperty('items');
    });

    it('未 closed 条目过 40 行 → 退化为 counts + note', () => {
        const items = Array.from({ length: 45 }, (_, i) => item(`u${i + 1}`, 'open', i + 1));
        const value = worksContextValue({ works: [work({ id: 'w1', number: 1, title: '大 Work', workItems: items })] });
        expect(value?.['1']?.items).toBeUndefined();
        expect(value?.['1']?.counts?.open).toBe(45);
        expect(value?.['1']?.note).toContain('45');
    });

    it('工作目录投影：workDir 路径 + brief 摘要 + files 小清单（没目录的条目不出这些键）', () => {
        const value = worksContextValue({
            works: [
                work({
                    id: 'w1',
                    number: 1,
                    title: '带目录',
                    workItems: [item('u1', 'open', 1)],
                    workDir: '/data/tasks/2027-01-02/w1',
                    brief: '工作定义摘要…',
                    files: ['brief.md', 'notes/ (1)'],
                }),
                work({ id: 'w2', number: 2, title: '没目录', workItems: [item('u2', 'open', 1)] }),
            ],
        });
        expect(value?.['1']).toMatchObject({
            workDir: '/data/tasks/2027-01-02/w1',
            brief: '工作定义摘要…',
            files: ['brief.md', 'notes/ (1)'],
        });
        expect(value?.['2']).not.toHaveProperty('workDir');
        expect(value?.['2']).not.toHaveProperty('brief');
        expect(value?.['2']).not.toHaveProperty('files');
    });
});

describe('dir bot 上下文：进行中 Work 自动挂 vars.works（不靠聚焦）', () => {
    it('两个 open Work 全在 vars.works；closed Work 不在；没有聚焦也有', async () => {
        const dir = tmp();
        const store = openTestStore();
        store.saveProject({ id: TEST_PROJECT_ID, name: '项目', dir, createdAt: 1 });
        store.saveWork({
            id: 'w-open',
            title: '进行中的 Work',
            projectId: TEST_PROJECT_ID,
            dir: null,
            status: 'open',
            closedAt: null,
        });
        store.saveWork({
            id: 'w-closed',
            title: '已归档的 Work',
            projectId: TEST_PROJECT_ID,
            dir: null,
            status: 'closed',
            closedAt: 100,
        });
        store.saveWorkItem({ workId: 'w-open', workitem: '做这一步', status: 'open' });
        store.saveWorkItem({ workId: 'w-closed', workitem: '归档里的东西', status: 'open' });
        const spec: Chat = {
            id: TEST_PROJECT_ID,
            type: 'project',
            botId: BOT_A.id,
            data: { name: '项目', dir },
        };
        store.saveChat(spec as never);
        const h = await makeChat({ spec, store, cwd: dir, skillsRoot: join(dir, 'skills') });
        const estimate = await h.chat.nextRequestEstimate();
        const body = JSON.parse(estimate.text) as { system?: string };
        const sys = JSON.parse(body.system ?? '{}') as Record<string, { vars?: Record<string, unknown> }>;
        const works = sys['works']?.vars as Record<string, Record<string, unknown>> | undefined;
        expect(works).toBeDefined();
        expect(Object.keys(works ?? {})).toHaveLength(1);
        const only = Object.values(works ?? {})[0] ?? {};
        expect(only['id']).toBe('w-open');
        expect(only['title']).toBe('进行中的 Work');
        expect(JSON.stringify(only)).toContain('做这一步');
        expect(JSON.stringify(works)).not.toContain('归档里的东西');
    });

    it('dir bot 房的 vars.works 带工作目录：workDir 路径 + brief 摘要 + 目录小清单', async () => {
        /*
         * Work #352 u8：工作目录（taskDir）= 白板 / 数据交换。
         * 上下文注入用 digest：workDir 路径（总在，纯派生）+ brief.md 前 N 字 + 顶层小清单（文件存在才有）。
         */
        const dir = tmp();
        const store = openTestStore(join(dir, 'diy.db'));
        try {
            store.saveProject({ id: TEST_PROJECT_ID, name: '项目', dir, createdAt: 1 });
            const createdAt = new Date(2027, 0, 2, 10).getTime();
            const saved = store.saveWork({
                id: 'w-wd',
                title: '带工作目录的 Work',
                projectId: TEST_PROJECT_ID,
                dir: null,
                status: 'open',
                closedAt: null,
                createdAt,
            });
            store.saveWorkItem({ workId: saved.id, workitem: '做这一步', status: 'open' });
            const workDir = store.taskDirOf(saved.id) ?? '';
            expect(workDir).not.toBe('');
            mkdirSync(join(workDir, 'notes'), { recursive: true });
            writeFileSync(join(workDir, 'brief.md'), '工作定义：先读我\n', 'utf8');
            writeFileSync(join(workDir, 'notes', 'a.md'), '白板一条', 'utf8');

            const spec: Chat = { id: TEST_PROJECT_ID, type: 'project', botId: BOT_A.id, data: { name: '项目', dir } };
            store.saveChat(spec as never);
            const h = await makeChat({ spec, store, cwd: dir, skillsRoot: join(dir, 'skills') });
            const estimate = await h.chat.nextRequestEstimate();
            const body = JSON.parse(estimate.text) as { system?: string };
            const sys = JSON.parse(body.system ?? '{}') as Record<string, { vars?: Record<string, unknown> }>;
            const works = sys['works']?.vars as Record<string, Record<string, unknown>> | undefined;
            const entry = Object.values(works ?? {})[0] ?? {};
            expect(entry['workDir']).toBe(workDir);
            expect(entry['brief']).toBe('工作定义：先读我');
            expect(entry['files']).toEqual(['brief.md', 'notes/ (1)']);
        } finally {
            store.db.close();
        }
    });

    it('dir bot 房的 vars.journal 汇总进行中 Work 的日志（去聚焦后没有单一 Work 可读）', async () => {
        /*
         * 2026-12-28 u80 去聚焦后没有「当前聚焦 Work」：以前 vars.journal 读聚焦 Work 的日志，
         * 去聚焦后要汇总所有进行中 Work 的最近日志（归档 Work 的不进）。
         */
        const dir = tmp();
        const store = openTestStore();
        store.saveProject({ id: TEST_PROJECT_ID, name: '项目', dir, createdAt: 1 });
        for (const [id, status] of [
            ['w-a', 'open'],
            ['w-b', 'open'],
            ['w-c', 'closed'],
        ] as const) {
            store.saveWork({
                id,
                title: `Work ${id}`,
                projectId: TEST_PROJECT_ID,
                dir: null,
                status,
                closedAt: status === 'closed' ? 100 : null,
            });
        }
        store.appendJournal('w-a', { kind: 'decision', text: '甲的决策' });
        store.appendJournal('w-b', { kind: 'progress', text: '乙的进展' });
        store.appendJournal('w-c', { kind: 'decision', text: '归档里的日志' });
        const spec: Chat = { id: TEST_PROJECT_ID, type: 'project', botId: BOT_A.id, data: { name: '项目', dir } };
        store.saveChat(spec as never);
        const h = await makeChat({ spec, store, cwd: dir, skillsRoot: join(dir, 'skills') });
        const estimate = await h.chat.nextRequestEstimate();
        const body = JSON.parse(estimate.text) as { system?: string };
        const sys = JSON.parse(body.system ?? '{}') as Record<string, { vars?: Record<string, unknown> }>;
        const journal = JSON.stringify(sys['journal']?.vars ?? {});
        expect(journal).toContain('甲的决策');
        expect(journal).toContain('乙的进展');
        expect(journal).not.toContain('归档里的日志');
    });
});
