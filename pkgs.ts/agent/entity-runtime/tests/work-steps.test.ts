// work-steps.test.ts —— 动态步骤（work_steps / Work #283 试验）的存储层 + 纯规则契约。
//
// 钉：
//   1. 迁移 163 建表 work_steps + work_events.step_id；
//   2. add：type+data 严格校验（未知键即错）、默认 open/rev=1、step.created 事件带 step_id；
//   3. update：rev++、waiting 退回 open、attempts 归零、旧 request_id 的回执 stale 不改状态；
//   4. notify/scan：wait 的通知计数 / 下个催办时刻 / 到上限 escalate 后不刷屏；
//   5. 纯规则：after 依赖满足才可做、阻塞归档、回执匹配；
//   6. 删除 Work 时清理 work_steps。

import { describe, expect, it } from 'vitest';

import {
    canStartStep,
    createWorkStepSupervisor,
    isStepBlockingWork,
    parseWorkStepData,
    requestIdOf,
    stepScanAction,
    worksContextValue,
    type WorkStepRecord,
} from '@diy-agent/work';

import { buildWorkTools } from '../../work-tools/src/index';
import { TEST_PROJECT_ID, openTestStore } from './test-store';

type Executable = { execute: (input: unknown) => Promise<unknown> };
function toolOf(tools: ReturnType<typeof buildWorkTools>, name: string): Executable {
    return tools[name] as unknown as Executable;
}

function setup() {
    const store = openTestStore(':memory:');
    store.saveWork({
        id: 'w1',
        title: '动态步骤试验',
        projectId: TEST_PROJECT_ID,
        dir: null,
        status: 'open',
        closedAt: null,
    });
    return store;
}

describe('work_steps：表与 add 校验', () => {
    it('迁移 163：有 work_steps 表与 work_events.step_id', () => {
        const store = setup();
        const table = store.db
            .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='work_steps'")
            .get() as { name?: string } | undefined;
        expect(table?.name).toBe('work_steps');
        const cols = (store.db.prepare('PRAGMA table_info(work_events)').all() as Array<{ name: string }>).map(
            (col) => col.name,
        );
        expect(cols).toContain('step_id');
    });

    it('add：默认 open / rev=1；step.created 事件带 step_id；id 用可读 slug', () => {
        const store = setup();
        const step = store.addWorkStep({
            workId: 'w1',
            id: 'edit',
            title: '改登录超时逻辑',
            type: 'do',
            data: { verify: 'diff 已落盘' },
        });
        expect(step).toMatchObject({
            workId: 'w1',
            id: 'edit',
            type: 'do',
            status: 'open',
            after: [],
            rev: 1,
            dueAt: null,
        });
        expect(step.data).toEqual({ verify: 'diff 已落盘' });

        const events = store.listStepEvents('w1', 'edit');
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ kind: 'step.created', stepId: 'edit' });
        expect(events[0]?.data).toMatchObject({ type: 'do', rev: 1 });
    });

    it('type+data 严格校验：未知键 / 缺必填 / 坏 retry / 坏 id 都拒', () => {
        const store = setup();
        expect(() =>
            store.addWorkStep({ workId: 'w1', id: 'a', title: 'x', type: 'do', data: { foo: 1 } }),
        ).toThrow(/未知字段/);
        expect(() => store.addWorkStep({ workId: 'w1', id: 'a', title: 'x', type: 'wait', data: {} })).toThrow(/to/);
        expect(() =>
            store.addWorkStep({
                workId: 'w1',
                id: 'a',
                title: 'x',
                type: 'wait',
                data: { to: 'reviewer', retry: { attempts: 0, max: 0 } },
            }),
        ).toThrow(/max/);
        expect(() => store.addWorkStep({ workId: 'w1', id: 'bad id!', title: 'x', type: 'do' })).toThrow(/id/);
        expect(() =>
            store.addWorkStep({ workId: 'no-such-work', id: 'a', title: 'x', type: 'do' }),
        ).toThrow(/Work 不存在/);
        expect(() =>
            store.addWorkStep({ workId: 'w1', id: 'a', title: 'x', type: 'do', after: ['a'] }),
        ).toThrow(/依赖自己/);

        store.addWorkStep({ workId: 'w1', id: 'a', title: 'x', type: 'do' });
        expect(() => store.addWorkStep({ workId: 'w1', id: 'a', title: 'y', type: 'do' })).toThrow(/已存在/);
    });

    it('parseWorkStepData 归一 & 无未知键', () => {
        expect(parseWorkStepData('do', { acceptBy: 'human' })).toEqual({ acceptBy: 'human' });
        expect(parseWorkStepData('wait', { to: 'dev', expect: 'review' })).toEqual({ to: 'dev', expect: 'review' });
        expect(() => parseWorkStepData('wait', { to: 'dev', retry: { attempts: 0, max: 3, foo: 1 } })).toThrow(
            /未知字段/,
        );
    });
});

describe('work_steps：update / rev / 回执校验', () => {
    it('update：rev++、waiting 退回 open、attempts 归零、旧 request_id 回执 stale', () => {
        const store = setup();
        store.addWorkStep({
            workId: 'w1',
            id: 'review',
            title: '请 reviewer 审',
            type: 'wait',
            data: { to: 'reviewer', expect: 'review-result', retry: { attempts: 0, max: 3 } },
        });
        const sent = store.notifyWorkStep({ workId: 'w1', id: 'review', reason: 'sent', nextAt: 1000 });
        expect(sent.status).toBe('waiting');
        expect(requestIdOf(sent)).toBe('w1:review@r1');
        expect((sent.data as { retry: { attempts: number } }).retry.attempts).toBe(1);

        const updated = store.updateWorkStep({ workId: 'w1', id: 'review', title: '请 reviewer 审 v2' });
        expect(updated.rev).toBe(2);
        expect(updated.status).toBe('open');
        expect(requestIdOf(updated)).toBe('w1:review@r2');
        expect((updated.data as { retry: { attempts: number } }).retry.attempts).toBe(0);

        // 再发（新 rev）→ waiting
        const resent = store.notifyWorkStep({ workId: 'w1', id: 'review', reason: 'sent', nextAt: 2000 });
        expect(resent.status).toBe('waiting');

        // 旧 rev 回执：只记 stale，不改状态
        const stale = store.recordWorkStepReceipt({ workId: 'w1', id: 'review', requestId: 'w1:review@r1' });
        expect(stale.accepted).toBe(false);
        expect(store.workStepOf('w1', 'review')?.status).toBe('waiting');

        // 新 rev 回执：accepted，标 done
        const ok = store.recordWorkStepReceipt({
            workId: 'w1',
            id: 'review',
            requestId: 'w1:review@r2',
            replyTo: 'msg-1',
            artifactVersion: 5,
        });
        expect(ok.accepted).toBe(true);
        expect(store.workStepOf('w1', 'review')?.status).toBe('done');

        const kinds = store.listStepEvents('w1', 'review').map((event) => event.kind);
        expect(kinds).toEqual([
            'step.created',
            'step.notified',
            'step.updated',
            'step.notified',
            'step.receipt',
            'step.receipt',
            'step.done',
        ]);
        const receiptEvents = store.listStepEvents('w1', 'review').filter((e) => e.kind === 'step.receipt');
        expect(receiptEvents.map((e) => e.data?.['accepted'])).toEqual([false, true]);
        expect(receiptEvents[1]).toMatchObject({ replyTo: 'msg-1', artifactVersion: 5 });
    });

    it('update 传入相同值不误伤：rev / waiting / attempts 都不动', () => {
        const store = setup();
        store.addWorkStep({
            workId: 'w1',
            id: 'review',
            title: '等回执',
            type: 'wait',
            data: { to: 'dev', expect: 'ok', retry: { attempts: 0, max: 3 } },
        });
        const sent = store.notifyWorkStep({ workId: 'w1', id: 'review', reason: 'sent', nextAt: 1000 });
        const eventsBefore = store.listStepEvents('w1', 'review').length;

        const same = store.updateWorkStep({
            workId: 'w1',
            id: 'review',
            title: '等回执',
            after: [],
            data: sent.data,
        });
        expect(same.rev).toBe(sent.rev);
        expect(same.status).toBe('waiting');
        expect((same.data as { retry: { attempts: number } }).retry.attempts).toBe(1);
        expect(store.listStepEvents('w1', 'review').length).toBe(eventsBefore);

        const changed = store.updateWorkStep({ workId: 'w1', id: 'review', title: '换了个标题' });
        expect(changed.rev).toBe(sent.rev + 1);
        expect(changed.status).toBe('open');
    });

    it('同 requestId 回执重投幂等：只记一条 receipt / 一条 done', () => {
        const store = setup();
        store.addWorkStep({
            workId: 'w1',
            id: 'review',
            title: '等回执',
            type: 'wait',
            data: { to: 'dev', retry: { attempts: 0, max: 3 } },
        });
        const sent = store.notifyWorkStep({ workId: 'w1', id: 'review', reason: 'sent', nextAt: 1000 });
        const requestId = requestIdOf(sent);
        const first = store.recordWorkStepReceipt({ workId: 'w1', id: 'review', requestId });
        const second = store.recordWorkStepReceipt({ workId: 'w1', id: 'review', requestId });
        expect(first.accepted).toBe(true);
        expect(second.accepted).toBe(true);
        const receipts = store.listStepEvents('w1', 'review').filter((e) => e.kind === 'step.receipt');
        const dones = store.listStepEvents('w1', 'review').filter((e) => e.kind === 'step.done');
        expect(receipts).toHaveLength(1);
        expect(dones).toHaveLength(1);
    });

    it('after 环检测与存在性：A→B→A 拒绝；指向不存在的 step 拒（add / update 都拒）', () => {
        const store = setup();
        // 前置必须已存在：指向不存在 id 直接拒
        expect(() =>
            store.addWorkStep({ workId: 'w1', id: 'future', title: 'future', type: 'do', after: ['not-yet'] }),
        ).toThrow(/不存在的 step/);
        store.addWorkStep({ workId: 'w1', id: 'a', title: 'a', type: 'do' });
        store.addWorkStep({ workId: 'w1', id: 'b', title: 'b', type: 'do', after: ['a'] });
        // 更新成环（a after b，而 b after a）→ 拒
        expect(() => store.updateWorkStep({ workId: 'w1', id: 'a', after: ['b'] })).toThrow(/循环依赖/);
        // 更新指向不存在 → 拒
        expect(() => store.updateWorkStep({ workId: 'w1', id: 'a', after: ['nope'] })).toThrow(/不存在的 step/);
        const all = Object.fromEntries(store.listWorkSteps('w1').map((s) => [s.id, s]));
        expect(canStartStep(all['a']!, all)).toBe(true);
        expect(canStartStep(all['b']!, all)).toBe(false);
    });

    it('done/cancelled 不能再改；done 不能取消；cancelled 软取消可选择不放行 after', () => {
        const store = setup();
        store.addWorkStep({ workId: 'w1', id: 'a', title: 'a', type: 'do' });
        store.completeWorkStep({ workId: 'w1', id: 'a', evidence: 'ok' });
        expect(store.workStepOf('w1', 'a')?.status).toBe('done');
        expect(() => store.updateWorkStep({ workId: 'w1', id: 'a', title: 'x' })).toThrow(/不能.*改/);
        expect(() => store.cancelWorkStep({ workId: 'w1', id: 'a' })).toThrow(/不能取消/);

        store.addWorkStep({ workId: 'w1', id: 'b', title: 'b', type: 'do' });
        const cancelled = store.cancelWorkStep({ workId: 'w1', id: 'b', reason: '不需要了' });
        expect(cancelled.status).toBe('cancelled');
        expect(store.listStepEvents('w1', 'b').at(-1)?.kind).toBe('step.cancelled');
    });
});

describe('work_steps：after 依赖 / 扫描 / 阻塞', () => {
    it('after：前置都 done/cancelled 才可做；complete 前置未满足拒绝（force 可必须放行）', () => {
        const store = setup();
        store.addWorkStep({ workId: 'w1', id: 'edit', title: '改代码', type: 'do' });
        store.addWorkStep({ workId: 'w1', id: 'test', title: '跑测试', type: 'do', after: ['edit'] });
        // 指向不存在的 after：add 就拒（不再允许先建后补）
        expect(() =>
            store.addWorkStep({ workId: 'w1', id: 'ghost', title: '等不存在', type: 'do', after: ['nope'] }),
        ).toThrow(/不存在的 step/);

        const byId = Object.fromEntries(store.listWorkSteps('w1').map((s) => [s.id, s]));
        expect(canStartStep(byId['test']!, byId)).toBe(false);
        expect(canStartStep(byId['edit']!, byId)).toBe(true);

        // 前置未满足：complete 被拒
        expect(() => store.completeWorkStep({ workId: 'w1', id: 'test' })).toThrow(/前置未完成.*edit/);
        // force=true（如 escalate ask 的「跳过」）→ 放行
        store.completeWorkStep({ workId: 'w1', id: 'test', force: true });
        expect(store.workStepOf('w1', 'test')?.status).toBe('done');

        // 正常路径：edit done 后 test 才可 complete
        store.addWorkStep({ workId: 'w1', id: 'test2', title: '再测', type: 'do', after: ['edit'] });
        expect(() => store.completeWorkStep({ workId: 'w1', id: 'test2' })).toThrow(/前置未完成/);
        store.completeWorkStep({ workId: 'w1', id: 'edit' });
        const byId2 = Object.fromEntries(store.listWorkSteps('w1').map((s) => [s.id, s]));
        expect(canStartStep(byId2['test2']!, byId2)).toBe(true);
        store.completeWorkStep({ workId: 'w1', id: 'test2' });
        expect(store.workStepOf('w1', 'test2')?.status).toBe('done');

        expect(isStepBlockingWork({ status: 'open' })).toBe(true);
        expect(isStepBlockingWork({ status: 'waiting' })).toBe(true);
        expect(isStepBlockingWork({ status: 'done' })).toBe(false);
        expect(isStepBlockingWork({ status: 'cancelled' })).toBe(false);
    });

    it('scan：到 nextAt → nudge；attempts 到 max → escalate；escalate 清 nextAt 后不再刷', () => {
        const store = setup();
        store.addWorkStep({
            workId: 'w1',
            id: 'review',
            title: '等回执',
            type: 'wait',
            data: { to: 'dev', retry: { attempts: 0, max: 2 } },
        });
        store.notifyWorkStep({ workId: 'w1', id: 'review', reason: 'sent', nextAt: 100 });
        expect(store.scanWorkSteps(99)).toHaveLength(0);
        expect(store.scanWorkSteps(100)).toMatchObject([{ action: 'nudge' }]);

        // nudge 后 attempts=2（=max）→ 下一次到期 escalate
        store.notifyWorkStep({ workId: 'w1', id: 'review', reason: 'nudge', nextAt: 200 });
        expect(store.scanWorkSteps(200)).toMatchObject([{ action: 'escalate' }]);
        store.notifyWorkStep({ workId: 'w1', id: 'review', reason: 'escalate' });
        expect(store.workStepOf('w1', 'review')?.status).toBe('waiting');
        const data = store.workStepOf('w1', 'review')?.data as { retry: { attempts: number; nextAt?: number } };
        expect(data.retry.attempts).toBe(2);
        expect(data.retry.nextAt).toBeUndefined();
        expect(store.scanWorkSteps(9999)).toHaveLength(0);
        expect(store.listStepEvents('w1', 'review').at(-1)?.data).toMatchObject({ reason: 'escalate' });
    });

    it('stepScanAction：只看 wait+waiting，且受 nextAt 约束', () => {
        const base = (over: Partial<WorkStepRecord>): WorkStepRecord => ({
            workId: 'w',
            id: 's',
            title: 's',
            type: 'wait',
            status: 'waiting',
            after: [],
            dueAt: null,
            rev: 1,
            data: { to: 'x', retry: { attempts: 0, max: 2, nextAt: 10 } },
            createdAt: 0,
            updatedAt: 0,
            ...over,
        });
        expect(stepScanAction(base({}), 9)).toBe('none');
        expect(stepScanAction(base({}), 10)).toBe('nudge');
        expect(stepScanAction(base({ data: { to: 'x', retry: { attempts: 2, max: 2, nextAt: 10 } } }), 10)).toBe(
            'escalate',
        );
        // open：没有 dueAt 不扫；dueAt 到 → escalate（do / wait 一样）
        expect(stepScanAction(base({ status: 'open' }), 10)).toBe('none');
        expect(stepScanAction(base({ status: 'open', dueAt: 10 }), 9)).toBe('none');
        expect(stepScanAction(base({ status: 'open', dueAt: 10 }), 10)).toBe('escalate');
        expect(stepScanAction(base({ status: 'open', dueAt: 10, type: 'do', data: {} }), 10)).toBe('escalate');
        expect(stepScanAction(base({ type: 'do' }), 10)).toBe('none');
    });

    it('open + dueAt 过期 → escalate（只一次）；do 不改变状态；新窗口后可再次 escalate', async () => {
        const store = setup();
        store.addWorkStep({ workId: 'w1', id: 'a', title: '做一件事', type: 'do', dueAt: 100 });
        expect(store.scanWorkSteps(99)).toEqual([]);
        expect(store.scanWorkSteps(100)).toMatchObject([{ step: { id: 'a' }, action: 'escalate' }]);
        // escalate 记录：do 只记事件，状态仍 open
        store.notifyWorkStep({ workId: 'w1', id: 'a', reason: 'escalate', note: '过期升级' });
        expect(store.workStepOf('w1', 'a')?.status).toBe('open');
        expect(store.listStepEvents('w1', 'a').at(-1)).toMatchObject({
            kind: 'step.notified',
            data: { reason: 'escalate' },
        });
        // 同一窗口不重复 escalate
        expect(store.scanWorkSteps(1_000_000)).toEqual([]);
        // 改了 dueAt（新窗口）→ 重新可扫（updated_at 晚于上次 escalate 事件）
        await new Promise((resolve) => setTimeout(resolve, 5));
        store.updateWorkStep({ workId: 'w1', id: 'a', dueAt: 2_000_000 });
        expect(store.scanWorkSteps(2_000_000)).toMatchObject([{ step: { id: 'a' }, action: 'escalate' }]);
    });

    it('worksContextValue：每条 Work 带未结 steps 摘要（waiting 带 requestId；已结的过滤）', () => {
        const store = setup();
        store.addWorkStep({ workId: 'w1', id: 'plan', title: '拆计划', type: 'do' });
        store.addWorkStep({
            workId: 'w1',
            id: 'review',
            title: '等审',
            type: 'wait',
            after: ['plan'],
            data: { to: 'dev', retry: { attempts: 0, max: 2 } },
        });
        store.notifyWorkStep({ workId: 'w1', id: 'review', reason: 'sent', nextAt: 123 });
        store.addWorkStep({ workId: 'w1', id: 'later', title: '收尾', type: 'do' });
        store.completeWorkStep({ workId: 'w1', id: 'later' });
        const value = worksContextValue({
            works: [
                {
                    id: 'w1',
                    number: 1,
                    title: 'T',
                    status: 'open',
                    workItems: [],
                    steps: store.listWorkSteps('w1'),
                },
            ],
        });
        const entry = value?.['1'];
        expect(entry?.steps).toEqual([
            'plan (do/open): 拆计划',
            'review (wait/waiting after=plan): 等审 → dev · requestId=w1:review@r1',
        ]);
    });

    it('删除 Work 时清理 work_steps', () => {
        const store = setup();
        store.addWorkStep({ workId: 'w1', id: 'a', title: 'a', type: 'do' });
        store.deleteChat('w1');
        const n = store.db.prepare('SELECT COUNT(*) AS n FROM work_steps WHERE work_id = ?').get('w1') as {
            n: number;
        };
        expect(Number(n.n)).toBe(0);
    });
});

describe('work_step_* 工具面', () => {
    function setupTools() {
        const store = setup();
        const calls: unknown[] = [];
        const tools = buildWorkTools({
            steps: {
                store,
                botId: 'bot-x',
                workIdOf: (input: unknown) => {
                    calls.push(input);
                    return String(input);
                },
                requestIdOf,
            },
        });
        return { store, tools, calls };
    }

    it('没传 steps 宿主就没这些工具；传了齐 7 个', () => {
        expect(Object.keys(buildWorkTools({})).filter((n) => n.startsWith('work_step_'))).toEqual([]);
        const { tools } = setupTools();
        expect(
            Object.keys(tools)
                .filter((n) => n.startsWith('work_step_'))
                .sort(),
        ).toEqual([
            'work_step_add',
            'work_step_cancel',
            'work_step_complete',
            'work_step_list',
            'work_step_notify',
            'work_step_receipt',
            'work_step_update',
        ]);
    });

    it('add / list / update / complete / cancel 走通（actor 绑 botId；workIdOf 被调）', async () => {
        const { store, tools, calls } = setupTools();
        const added = (await toolOf(tools, 'work_step_add').execute({
            workId: 'w1',
            id: 'edit',
            title: '改代码',
            type: 'do',
            data: { verify: 'diff' },
        })) as WorkStepRecord;
        expect(added.status).toBe('open');
        expect(calls).toEqual(['w1']);

        const list = (await toolOf(tools, 'work_step_list').execute({ workId: 'w1' })) as {
            steps: WorkStepRecord[];
        };
        expect(list.steps.map((s) => s.id)).toEqual(['edit']);

        const updated = (await toolOf(tools, 'work_step_update').execute({
            workId: 'w1',
            id: 'edit',
            title: '改代码 v2',
        })) as WorkStepRecord;
        expect(updated.rev).toBe(2);

        const completed = (await toolOf(tools, 'work_step_complete').execute({
            workId: 'w1',
            id: 'edit',
            evidence: 'commit abc',
        })) as WorkStepRecord;
        expect(completed.status).toBe('done');
        const doneEvent = store.listStepEvents('w1', 'edit').at(-1);
        expect(doneEvent?.actor).toBe('bot-x');
        expect(doneEvent?.data).toMatchObject({ by: 'manual', evidence: 'commit abc' });

        await toolOf(tools, 'work_step_add').execute({ workId: 'w1', id: 'x', title: 'x', type: 'do' });
        const cancelled = (await toolOf(tools, 'work_step_cancel').execute({
            workId: 'w1',
            id: 'x',
            reason: '不要了',
        })) as WorkStepRecord;
        expect(cancelled.status).toBe('cancelled');
    });

    it('wait：notify sent → receipt 匹配当前 requestId → done（重投幂等）', async () => {
        const { store, tools } = setupTools();
        await toolOf(tools, 'work_step_add').execute({
            workId: 'w1',
            id: 'review',
            title: '请审',
            type: 'wait',
            data: { to: 'reviewer', retry: { attempts: 0, max: 3 } },
        });
        const sent = (await toolOf(tools, 'work_step_notify').execute({
            workId: 'w1',
            id: 'review',
            reason: 'sent',
            nextAt: 1000,
        })) as WorkStepRecord;
        expect(sent.status).toBe('waiting');
        expect(sent.rev).toBe(1);

        const rec = (await toolOf(tools, 'work_step_receipt').execute({
            workId: 'w1',
            id: 'review',
            requestId: requestIdOf(sent),
            replyTo: 'msg-1',
        })) as { step: WorkStepRecord; accepted: boolean };
        expect(rec.accepted).toBe(true);
        expect(store.workStepOf('w1', 'review')?.status).toBe('done');
    });

    it('wait：receipt 的 requestId 可省（缺省 = 当前 rev 派生的那个）', async () => {
        const { store, tools } = setupTools();
        await toolOf(tools, 'work_step_add').execute({
            workId: 'w1',
            id: 'review',
            title: '请审',
            type: 'wait',
            data: { to: 'reviewer', retry: { attempts: 0, max: 1 } },
        });
        await toolOf(tools, 'work_step_notify').execute({ workId: 'w1', id: 'review', reason: 'sent', nextAt: 1 });
        const rec = (await toolOf(tools, 'work_step_receipt').execute({ workId: 'w1', id: 'review' })) as {
            accepted: boolean;
        };
        expect(rec.accepted).toBe(true);
        expect(store.workStepOf('w1', 'review')?.status).toBe('done');
    });
});

describe('work_steps supervisor（扫描器）', () => {
    it('到 nextAt → nudge（记 notified + nextAt）；再到期 → escalate；escalate 后不再命中', async () => {
        const store = setup();
        const calls: string[] = [];
        const supervisor = createWorkStepSupervisor({
            store,
            retryDelayMs: 50,
            notifier: {
                nudge: ({ step }) => {
                    const data = step.data as { retry?: { attempts: number } };
                    calls.push(`nudge:${step.id}:${data.retry?.attempts ?? -1}`);
                },
                escalate: ({ step }) => {
                    calls.push(`escalate:${step.id}`);
                },
            },
        });
        store.addWorkStep({
            workId: 'w1',
            id: 'review',
            title: '等审',
            type: 'wait',
            data: { to: 'dev', retry: { attempts: 0, max: 2 } },
        });
        store.notifyWorkStep({ workId: 'w1', id: 'review', reason: 'sent', nextAt: 100 });

        const first = await supervisor.scan(100);
        expect(first.hits).toBe(1);
        expect(first.applied).toEqual([{ workId: 'w1', stepId: 'review', action: 'nudge' }]);
        expect(calls).toEqual(['nudge:review:2']);
        // nudge 把 nextAt 推到 150
        expect((store.workStepOf('w1', 'review')?.data as { retry?: { nextAt?: number } }).retry?.nextAt).toBe(150);
        expect((await supervisor.scan(149)).hits).toBe(0);

        const second = await supervisor.scan(150);
        expect(second.applied).toEqual([{ workId: 'w1', stepId: 'review', action: 'escalate' }]);
        expect(calls).toEqual(['nudge:review:2', 'escalate:review']);
        expect((await supervisor.scan(9999)).hits).toBe(0);
    });

    it('notifier 抛错进 errors 且不阻断后续步骤', async () => {
        const store = setup();
        const notified: string[] = [];
        const supervisor = createWorkStepSupervisor({
            store,
            notifier: {
                nudge: ({ step }) => {
                    if (step.id === 'bad') throw new Error('boom');
                    notified.push(step.id);
                },
                escalate: () => undefined,
            },
        });
        for (const id of ['bad', 'good']) {
            store.addWorkStep({
                workId: 'w1',
                id,
                title: id,
                type: 'wait',
                data: { to: 'dev', retry: { attempts: 0, max: 3 } },
            });
            store.notifyWorkStep({ workId: 'w1', id, reason: 'sent', nextAt: 10 });
        }
        const result = await supervisor.scan(10);
        expect(result.hits).toBe(2);
        expect(result.applied.map((item) => item.stepId)).toEqual(['good']);
        expect(result.errors).toMatchObject([{ stepId: 'bad', action: 'nudge', message: 'boom' }]);
        expect(notified).toEqual(['good']);
        // notifier 失败 → 状态不推进（attempts 仍 1、nextAt 仍 10；下一轮会重新命中）
        const badData = store.workStepOf('w1', 'bad')?.data as { retry?: { attempts: number; nextAt?: number } };
        expect(badData.retry?.attempts).toBe(1);
        expect(badData.retry?.nextAt).toBe(10);
        expect((await supervisor.scan(10)).errors).toHaveLength(1);
    });

    it('escalate notifier 失败不被静默丢：状态不变，下一轮仍命中 escalate', async () => {
        const store = setup();
        let attempts = 0;
        const supervisor = createWorkStepSupervisor({
            store,
            notifier: {
                nudge: () => undefined,
                escalate: () => {
                    attempts += 1;
                    if (attempts === 1) throw new Error('ask 建失败');
                },
            },
        });
        store.addWorkStep({
            workId: 'w1',
            id: 'review',
            title: '等审',
            type: 'wait',
            data: { to: 'dev', retry: { attempts: 0, max: 1 } },
        });
        store.notifyWorkStep({ workId: 'w1', id: 'review', reason: 'sent', nextAt: 10 });
        const first = await supervisor.scan(10);
        expect(first.errors).toHaveLength(1);
        expect(first.applied).toEqual([]);
        const second = await supervisor.scan(10);
        expect(second.errors).toEqual([]);
        expect(second.applied).toEqual([{ workId: 'w1', stepId: 'review', action: 'escalate' }]);
    });
});

describe('work_steps：重试重置（escalate ask 的「再试一次」）', () => {
    it('resetAttempts：attempts 归零 + nextAt 重排，scan 重新走 nudge 而不是立刻 escalate', () => {
        const store = setup();
        store.addWorkStep({
            workId: 'w1',
            id: 'review',
            title: '等审',
            type: 'wait',
            data: { to: 'dev', retry: { attempts: 0, max: 1 } },
        });
        store.notifyWorkStep({ workId: 'w1', id: 'review', reason: 'sent', nextAt: 10 });
        store.notifyWorkStep({ workId: 'w1', id: 'review', reason: 'nudge', nextAt: 20 });
        expect(store.scanWorkSteps(20).map((hit) => hit.action)).toEqual(['escalate']);
        store.notifyWorkStep({ workId: 'w1', id: 'review', reason: 'escalate' });
        expect(store.scanWorkSteps(1_000_000)).toEqual([]);

        const reset = store.notifyWorkStep({
            workId: 'w1',
            id: 'review',
            reason: 'nudge',
            nextAt: 30,
            resetAttempts: true,
        });
        expect((reset.data as { retry?: unknown }).retry).toEqual({ attempts: 0, max: 1, nextAt: 30 });
        expect(store.scanWorkSteps(30)).toMatchObject([{ step: { id: 'review' }, action: 'nudge' }]);
    });
});
