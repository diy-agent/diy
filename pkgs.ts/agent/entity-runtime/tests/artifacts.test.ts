// artifacts.test.ts —— 产物识别 + 落库 + 归属（2026-11-28）
//
// 为什么要这些断言：这套东西是**自动**跑的（每落一条消息扫一次），错了没人会当场看见 ——
// 要么把一堆没用的链接塞满详情，要么漏掉真正要给的 lab 地址。两个方向都得钉住：
//   · 认得出：localhost 带端口 = 服务，docs/plans/*.md = 文档，PR = 证据，截图 = 图
//   · 不误认：普通句子里的数字 / 半个括号 / 结尾标点不该被当成地址的一部分
//   · 归属对：单条焦点退役后不再猜归属 —— 自动识别只按任务记（`workitem_id = ''`）；
//     要挂到具体条目上，agent 显式用 `work_artifact`（2026-12-13）
import { describe, expect, it } from 'vitest';

import { ARTIFACT_KINDS, artifactLabel, detectArtifacts } from '@diy-agent/work';
import { TEST_PROJECT_ID, openTestStore } from './test-store';
import { workArtifactTool } from '../../work-tools/src/index';

/** 建任务的最小输入（字段与 store.saveWork 的 WorkInput 一致） */
function work(id: string) {
    return {
        id,
        title: id,
        projectId: TEST_PROJECT_ID,
        dir: null,
        status: 'open',
        closedAt: null,
        modelKey: 'm',
    };
}

/** 建/改一条 workitem（`saveWorkItem` 是 upsert） */
function workitem(workId: string, id: string, parent: string | null, status: 'open' | 'closed' = 'open') {
    // allowNewId：测试要固定 id（真实写入由 workitem_upsert 走 counters 分配）
    return { workId, id, workitem: id, status, allowNewId: true };
}

describe('detectArtifacts', () => {
    it('带端口的本地地址认成服务，路径与 query 原样保留', async () => {
        const found = detectArtifacts('开好了：http://127.0.0.1:58062/chat/01a20ae7?x=1 你看下');
        expect(found).toEqual([{ kind: 'service', url: 'http://127.0.0.1:58062/chat/01a20ae7?x=1' }]);
    });

    it('仓库相对路径的文档认成文档（这是「分支一删就失效」的那类）', async () => {
        const found = detectArtifacts('阶段文档在 docs/plans/2026-11-28-bot-session-domain.html');
        expect(found).toEqual([{ kind: 'doc', url: 'docs/plans/2026-11-28-bot-session-domain.html' }]);
    });

    it('PR / commit 认成证据（「它落成什么了」要能点）', async () => {
        const found = detectArtifacts('已经提了 https://github.com/diy-agent/diy/pull/655 等评审');
        expect(found).toEqual([{ kind: 'evidence', url: 'https://github.com/diy-agent/diy/pull/655' }]);
    });

    it('截图 / PDF 分开认（界面按种类分组）', async () => {
        const found = detectArtifacts('看 http://127.0.0.1:5192/a.png 和 http://127.0.0.1:5192/b.pdf');
        expect(found.map((item) => item.kind)).toEqual(['image', 'report']);
    });

    it('同一地址只说一次（正文里重复出现不重复记）', async () => {
        const found = detectArtifacts('http://127.0.0.1:5192 然后 http://127.0.0.1:5192 又一次');
        expect(found).toHaveLength(1);
    });

    it('句尾标点不算地址的一部分（否则点开 404）', async () => {
        const found = detectArtifacts('看这个 http://127.0.0.1:8428/vmui/。');
        expect(found[0]?.url).toBe('http://127.0.0.1:8428/vmui/');
    });
});

describe('artifactLabel', () => {
    it('服务给 host + path，文档给文件名（左栏一行放得下）', async () => {
        expect(artifactLabel('service', 'http://127.0.0.1:58062/chat/x')).toBe('127.0.0.1:58062/chat/x');
        expect(artifactLabel('doc', 'docs/plans/2026-11-28-doc-lifecycle.md')).toBe('2026-11-28-doc-lifecycle.md');
    });
});

describe('落库 + 归属', () => {
    it('落消息时自动认产物，按**任务级**记（单条焦点退役后不再猜归属）', async () => {
        const store = openTestStore(':memory:');
        store.saveWork(work('task-a'));
        store.saveWorkItem(workitem('task-a', 'goal-1', null));
        store.saveWorkItem(workitem('task-a', 'need-1', 'goal-1'));

        store.appendItem('task-a', {
            id: 'u-1',
            seq: 0,
            order: 1,
            turn: 1,
            turnId: 'turn-1',
            at: 1_700_000_000_000,
            status: 'done',
            author: { id: 'human:我', name: '我', color: '#000', role: 'human' },
            type: 'chat',
            data: { text: '开好了 http://127.0.0.1:58062/chat/x' },
        } as never);

        const rows = store.listArtifacts('task-a');
        expect(rows).toHaveLength(1);
        expect(rows[0]?.url).toBe('http://127.0.0.1:58062/chat/x');
        expect(rows[0]?.kind).toBe('service');
        expect(rows[0]?.workItemId).toBe('');
    });

    it('外置条目（没有 result，只有 output.preview）也能认产物', async () => {
        // 2026-11-30 起 >120 字的工具结果直接外置，条目里没有 result ——
        // 不拿 preview 兑底的话，`lab` 打印的地址就再也不会被认成产物。
        const store = openTestStore(':memory:');
        store.saveWork(work('task-out'));
        store.appendItem('task-out', {
            id: 'u-tool',
            seq: 0,
            order: 1,
            turn: 1,
            turnId: 'turn-out',
            at: 1_700_000_000_000,
            status: 'done',
            author: { id: 'bot:b', name: 'bot', color: '#000', role: 'bot' },
            type: 'tool',
            data: {
                name: 'lab',
                state: 'ok',
                output: {
                    ref: 'runs/tool/2026-11-30/task-out/call_1.txt',
                    bytes: 40_000,
                    lines: 900,
                    truncated: true,
                    preview: { head: '起好了 http://127.0.0.1:58062/chat/x', tail: '最后一行' },
                },
            },
        } as never);

        const rows = store.listArtifacts('task-out');
        expect(rows.map((row) => row.url)).toEqual(['http://127.0.0.1:58062/chat/x']);
    });

    it('没有当前批 / 焦点时也照记 —— 归到任务级（不再假装知道它属于哪条WorkItem）', async () => {
        const store = openTestStore(':memory:');
        store.saveWork(work('task-b'));
        store.appendItem('task-b', {
            id: 'u-2',
            seq: 0,
            order: 1,
            turn: 1,
            turnId: 'turn-2',
            at: 1_700_000_000_001,
            status: 'done',
            author: { id: 'human:我', name: '我', color: '#000', role: 'human' },
            type: 'chat',
            data: { text: '文档：docs/plans/x.md' },
        } as never);

        // 2026-12-13：不再猜归属 —— 记成任务级（workitem_id = ''），agent 要挂具体条目就显式 work_artifact
        const rows = store.listArtifacts('task-b');
        expect(rows).toHaveLength(1);
        expect(rows[0]?.workItemId).toBe('');
    });

    it('同一地址再来一次不新增行，归属也不被后来的空归属覆盖', async () => {
        const store = openTestStore(':memory:');
        store.saveWork(work('task-c'));
        const item = (id: string, at: number) =>
            ({
                id,
                seq: 0,
                order: 1,
                turn: 1,
                turnId: `turn-${id}`,
                at,
                status: 'done',
                author: { id: 'human:我', name: '我', color: '#000', role: 'human' },
                type: 'chat',
                data: { text: 'http://127.0.0.1:9000/lab' },
            }) as never;
        store.appendItem('task-c', item('u-3', 1_700_000_000_002));
        store.appendItem('task-c', item('u-4', 1_700_000_000_003));
        expect(store.listArtifacts('task-c')).toHaveLength(1);
    });

    it('按WorkItem查时**不**附上任务级（任务级只在任务概览出现一次）', async () => {
        // 2026-11-29 用户报：每个 goal 的详情里都有一样的产物 —— 因为按WorkItem查时把
        // 房间级（workitem_id = ''）的那些也带上了。共用 ≠ 复制。
        const store = openTestStore(':memory:');
        store.saveWork(work('task-d'));
        store.saveWorkItem(workitem('task-d', 'goal-1', null));
        const push = (id: string, text: string, at: number): void =>
            void store.appendItem('task-d', {
                id,
                seq: 0,
                order: 1,
                turn: 1,
                turnId: `turn-${id}`,
                at,
                status: 'done',
                author: { id: 'human:我', name: '我', color: '#000', role: 'human' },
                type: 'chat',
                data: { text },
            } as never);

        store.attachArtifact('task-d', { url: 'docs/plans/task.md' }); // 任务级
        store.attachArtifact('task-d', { url: 'http://127.0.0.1:7000/', workItemId: 'goal-1' }); // 明确挂到WorkItem
        push('u-6', 'lab http://127.0.0.1:7300/', 2); // 自动识别 → 任务级

        expect(store.listArtifacts('task-d')).toHaveLength(3);
        const own = store.listArtifacts('task-d', 'goal-1');
        expect(own).toHaveLength(1);
        expect(own[0]?.workItemId).toBe('goal-1');
    });
});

describe('显式维护（artifact 工具的三个动作）', () => {
    const setup = () => {
        const store = openTestStore(':memory:');
        store.saveWork(work('task-e'));
        store.saveWorkItem(workitem('task-e', 'goal-1', null));
        return store;
    };

    it('attach：可指定归属与种类，同地址再来一次就地更新（不新增行）', async () => {
        const store = setup();
        const first = store.attachArtifact('task-e', {
            url: 'http://127.0.0.1:7000/lab',
            kind: 'service',
            workItemId: 'goal-1',
        });
        expect(first.workItemId).toBe('goal-1');
        expect(first.kind).toBe('service');

        // 同一地址改归属 → 还是同一行
        store.attachArtifact('task-e', { url: 'http://127.0.0.1:7000/lab', workItemId: 'goal-1', label: 'demo lab' });
        const rows = store.listArtifacts('task-e');
        expect(rows).toHaveLength(1);
        expect(rows[0]?.label).toBe('demo lab');
    });

    it('update：换地址后旧地址不再存在，新地址顶着同样的归属', async () => {
        const store = setup();
        store.attachArtifact('task-e', { url: 'http://127.0.0.1:7000/', workItemId: 'goal-1' });
        expect(
            store.updateArtifact('task-e', { url: 'http://127.0.0.1:7000/', newUrl: 'http://127.0.0.1:7100/' }),
        ).toBe(true);

        const rows = store.listArtifacts('task-e', 'goal-1');
        expect(rows).toHaveLength(1);
        expect(rows[0]?.url).toBe('http://127.0.0.1:7100/');
        expect(
            store.updateArtifact('task-e', { url: 'http://127.0.0.1:7000/', newUrl: 'http://127.0.0.1:7200/' }),
        ).toBe(false);
    });

    it('update status=gone：记录还在，只是标成失效（能查历史）', async () => {
        const store = setup();
        store.attachArtifact('task-e', { url: 'http://127.0.0.1:7000/x' });
        store.updateArtifact('task-e', { url: 'http://127.0.0.1:7000/x', status: 'gone' });
        const rows = store.listArtifacts('task-e');
        expect(rows).toHaveLength(1);
        expect(rows[0]?.status).toBe('gone');
    });

    it('drop：认错了才删，删完 => 空', async () => {
        const store = setup();
        store.attachArtifact('task-e', { url: 'docs/plans/wrong.md' });
        expect(store.dropArtifact('task-e', 'docs/plans/wrong.md')).toBe(true);
        expect(store.listArtifacts('task-e')).toHaveLength(0);
        expect(store.dropArtifact('task-e', 'docs/plans/wrong.md')).toBe(false);
    });
});

describe('work_artifact（工作产物：模型的那条出口）', () => {
    const setup = () => {
        const store = openTestStore(':memory:');
        store.saveWork(work('task-f'));
        const tool = workArtifactTool(
            {
                store,
                workIdOf: (id) => {
                    const workId = typeof id === 'string' ? id.trim() : '';
                    if (workId === '') throw new Error('workId 必填：传 vars.works 条目里的 id（没有默认 Work）');
                    return workId;
                },
            },
            ARTIFACT_KINDS,
        );
        return { store, tool };
    };

    it('workId 必填：不传 → 可读错误（没有默认 Work）', async () => {
        const { tool } = setup();
        await expect(
            tool.execute?.({ action: 'attach', url: 'http://127.0.0.1:7000/', workitem: 'u1' }, {
                toolCallId: 'c0',
                messages: [],
            } as never),
        ).rejects.toThrow(/workId 必填/);
    });

    it('attach 不传 workitem → 明确拒绝（产物必须属于一个目标/WorkItem）', async () => {
        const { store, tool } = setup();
        const out = (await tool.execute?.({ workId: 'task-f', action: 'attach', url: 'http://127.0.0.1:7000/' }, {
            toolCallId: 'c1',
            messages: [],
        } as never)) as { ok: boolean; error?: string };
        expect(out.ok).toBe(false);
        expect(out.error).toContain('必须挂在某个目标/WorkItem下');
        expect(store.listArtifacts('task-f')).toHaveLength(0);
    });

    it('update 找不到这条就明确报错（而不是假装改好了）', async () => {
        const { tool } = setup();
        const out = (await tool.execute?.({ workId: 'task-f', action: 'update', url: 'http://127.0.0.1:9999/', status: 'gone' }, {
            toolCallId: 'c2',
            messages: [],
        } as never)) as { ok: boolean; error?: string };
        expect(out.ok).toBe(false);
        expect(out.error).toContain('没有地址');
    });

    it('title / 归属标题：写进去能读出来，读时 join 出WorkItem标题与状态', async () => {
        const store = openTestStore(':memory:');
        store.saveWork(work('task-g'));
        store.saveWorkItem(workitem('task-g', 'goal-1', null));
        store.saveWorkItem(workitem('task-g', 'need-1', 'goal-1'));

        store.attachArtifact('task-g', {
            url: 'docs/plans/x.md',
            workItemId: 'need-1',
            title: '四状态 UI：执行中 / 暂停 / 会议 / 完成',
        });

        const [row] = store.listArtifacts('task-g', 'need-1');
        expect(row?.title).toBe('四状态 UI：执行中 / 暂停 / 会议 / 完成');
        // 归属的标题与状态是**读时 join** 出来的（WorkItem改名/改状态，这里立刻跟上，不用回填）
        expect(row?.workItemTitle).toBe('need-1'); // 测试里的 workitem 标题就是 id
        expect(row?.workItemStatus).toBe('open');
    });

    it('update 只改 title 时不动地址与归属', async () => {
        const store = openTestStore(':memory:');
        store.saveWork(work('task-h'));
        store.attachArtifact('task-h', { url: 'http://127.0.0.1:7000/', workItemId: '', label: 'lab' });
        store.updateArtifact('task-h', { url: 'http://127.0.0.1:7000/', title: '这个 lab 是四状态 demo' });
        const [row] = store.listArtifacts('task-h');
        expect(row?.title).toBe('这个 lab 是四状态 demo');
        expect(row?.url).toBe('http://127.0.0.1:7000/');
    });
});
