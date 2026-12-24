// requirementBoardList.test.tsx —— 账本页「批次中心」渲染（2026-12-16 u18 / u19）。
//
// 要钉住的（都是真渲一遍才看得见的）：
//   1. 批次来自 `batches.list`（状态派生：未开始 / 进行中 / 待验收 / 已收），不靠旧的 `board.batch`
//   2. 头部计数是「未完成批次 N」（不是「工作 N」）
//   3. 内部记录（待办 / 做法 / 现场）默认折叠
//   4. 需求全部打勾 → 卡上「验收」可点（不再另画一套横幅）；未打完 → 按钮禁用
//   5. 历史批次折叠在最下面
//   6. 修改要求区：默认只列已有修改要求（输入框收起），点「提修改要求」才开；不写「我的修改要求」标签；内部记录放在卡片最下面
//
// 判据只认渲染出来的 html：这些是布局决定，不是纯函数。
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import type { RequirementBatchView, RequirementBoardView as Board, RequirementItem } from '@diy-agent/chat-transport-rpc';

const board = { value: null as Board | null };
const batches = { value: [] as RequirementBatchView[] };

vi.mock('../src/useRequirementBoard', () => ({
    useRequirementBoard: () => ({
        board: board.value,
        error: null,
        flowTypes: [],
        setClosed: () => undefined,
        acceptBatch: async () => true,
        rejectBatch: async () => true,
        closeBatch: async () => true,
        restoreBatch: async () => true,
        annotate: async () => true,
        resolveNote: async () => true,
        removeNote: async () => true,
        saveBatch: async () => true,
        saveRequirement: async () => true,
    }),
}));
vi.mock('../src/useRequirementText', () => ({
    useRequirementText: () => ({ view: null, error: null }),
}));
vi.mock('../src/useRequirementBatches', () => ({
    useRequirementBatches: () => ({ batches: batches.value, error: null, reload: () => undefined }),
}));
const { RequirementBoardView } = await import('../src/components/RequirementBoardView');

function requirement(id: string, extra: Partial<RequirementItem> = {}): RequirementItem {
    return {
        id,
        number: 0,
        requirement: `需求 ${id}`,
        source: '',
        status: 'open',
        seq: 1,
        ...extra,
    };
}

function batchFull(extra: Partial<RequirementBatchView> = {}): RequirementBatchView {
    return {
        id: '1',
        title: '',
        requirements: [],
        plan: '',
        todos: [],
        git: [],
        notes: [],
        status: 'in_progress',
        createdAt: 0,
        updatedAt: 0,
        closedAt: null,
        ...extra,
    };
}

function boardOf(rows: RequirementItem[]): Board {
    return { rows, ready: [], toFix: [], toCheck: [], closed: [] };
}

const chat = { id: 'task-1', type: 'task', name: '任务' } as never;

describe('批次中心（2026-12-16）', () => {
    it('顶部条去掉（任务名 / 未完成批次 N）；进度「已完成 x / y」也不画', () => {
        board.value = boardOf([requirement('a', { number: 1, status: 'done' }), requirement('b', { number: 2 })]);
        batches.value = [
            batchFull({ id: '1', requirements: ['a'], status: 'in_progress' }),
            batchFull({ id: '2', requirements: ['b'], status: 'not_started' }),
            batchFull({ id: '3', status: 'closed' }),
        ];
        const html = renderToStaticMarkup(<RequirementBoardView chat={chat} />);
        expect(html).not.toContain('未完成批次');
        expect(html).not.toContain('已完成 1 / 1');
        expect(html).not.toContain('工作 ');
    });

    it('未关闭批次都画出来（状态派生）；按最后更新倒序排', () => {
        board.value = boardOf([requirement('a', { number: 1 }), requirement('b', { number: 2 })]);
        batches.value = [
            batchFull({ id: '1', title: '批次一', requirements: ['a'], status: 'not_started', updatedAt: 100 }),
            batchFull({ id: '2', title: '批次二', requirements: ['b'], status: 'in_progress', updatedAt: 200 }),
            batchFull({ id: '3', title: '批次三', requirements: ['b'], status: 'awaiting_accept', updatedAt: 150 }),
        ];
        const html = renderToStaticMarkup(<RequirementBoardView chat={chat} />);
        expect(html).toContain('#B1');
        expect(html).toContain('#B2');
        expect(html).toContain('#B3');
        expect(html).toContain('未开始');
        expect(html).toContain('进行中');
        expect(html).toContain('待验收');
        // 2026-12-21：去掉「最近在做」焦点标签（卡片上改显示最后更新相对时间）
        expect(html).not.toContain('最近在做');
        // 最近活动（updatedAt 最大）排在最上面
        expect(html.indexOf('#B2')).toBeLessThan(html.indexOf('#B3'));
        expect(html.indexOf('#B3')).toBeLessThan(html.indexOf('#B1'));
        expect(html).not.toContain('已完成 0 / 1');
        expect(html).toContain('需求 a');
        expect(html).toContain('需求 b');
    });

    it('内部记录默认折叠：待办 / 做法都不在折叠外面（标题行给摘要）', () => {
        board.value = boardOf([requirement('a', { number: 1 })]);
        batches.value = [
            batchFull({
                id: '1',
                requirements: ['a'],
                plan: '做法正文不展开',
                todos: [{ id: 'c1', text: '待办一件', done: false, note: '' }],
            }),
        ];
        const html = renderToStaticMarkup(<RequirementBoardView chat={chat} />);
        expect(html).toContain('内部记录');
        expect(html).toContain('待办 0/1');
        expect(html).not.toContain('做法正文不展开');
        expect(html).not.toContain('待办一件');
        // 2026-12-22（u58）：accept / invariant 已并入 plan，卡片不再有这两块
        expect(html).not.toContain('验收场景');
        expect(html).not.toContain('不变量');
        // 「统一的勾」这个词退役了
        expect(html).not.toContain('统一的勾');
    });

    it('验收按钮在标题行（不另占一行）：全打勾可点；未打完禁用（不画横幅）', () => {
        board.value = boardOf([requirement('a', { number: 1, status: 'done' })]);
        batches.value = [batchFull({ id: '1', requirements: ['a'], status: 'in_progress' })];
        const ready = renderToStaticMarkup(<RequirementBoardView chat={chat} />);
        expect(ready).toContain('验收');
        expect(ready).toContain('验收整批：需求全关闭、这批收口');
        expect(ready).not.toContain('需求全部打勾了 ——');
        expect(ready).not.toContain('data-accept-banner');
        expect(ready).not.toContain('等你验收');

        board.value = boardOf([requirement('a', { number: 1, status: 'open' })]);
        batches.value = [batchFull({ id: '1', requirements: ['a'], status: 'in_progress' })];
        const pending = renderToStaticMarkup(<RequirementBoardView chat={chat} />);
        expect(pending).toContain('disabled');
        expect(pending).toContain('还差 1 条需求没打勾');
    });

    it('修改要求区：输入框默认不显示（只列已有修改要求），点「提修改要求」才开；不写「我的修改要求」；内部记录放在卡片最下面', () => {
        board.value = boardOf([requirement('a', { number: 1, status: 'done' })]);
        batches.value = [
            batchFull({
                id: '1',
                requirements: ['a'],
                status: 'in_progress',
                notes: [{ id: 'n1', text: '这里不对', state: 'todo', reply: '', at: 0 }],
            }),
        ];
        const html = renderToStaticMarkup(<RequirementBoardView chat={chat} />);
        expect(html).not.toContain('条没收');
        expect(html).toContain('这里不对');
        expect(html).toContain('提修改要求');
        // 修改要求行不包框、状态不用文字（「已收」/「等 bot 改」/「修改要求没收」都删了）
        expect(html).not.toContain('等 bot 改');
        expect(html).not.toContain('已收');
        expect(html).not.toContain('修改要求没收');
        // 输入框默认收起（没有 textarea）
        expect(html).not.toContain('<textarea');
        // 2026-12-20：未收掉的修改要求有删除按钮（作废了能自己删掉，不再挡验收）
        expect(html).toContain('aria-label="删除修改要求"');
        // 修改要求区域在内部记录之前（内部记录放卡片最下面）
        expect(html).not.toContain('我的修改要求');
        expect(html.indexOf('提修改要求')).toBeLessThan(html.indexOf('内部记录'));
    });

    it('修改要求区：空态提示与「提修改要求」同行；待复查的「收掉」是主行动档（实心 primary）', () => {
        board.value = boardOf([requirement('a', { number: 1, status: 'done' })]);
        batches.value = [batchFull({ id: '1', requirements: ['a'], status: 'in_progress', notes: [] })];
        const empty = renderToStaticMarkup(<RequirementBoardView chat={chat} />);
        const from = empty.indexOf('还没有修改要求');
        expect(from).toBeGreaterThan(-1);
        // 两者之间没有关掉容器 → 同一个 flex 行（2026-12-21 用户：之前分两行）
        expect(empty.slice(from, empty.indexOf('提修改要求', from))).not.toContain('</div>');

        batches.value = [
            batchFull({
                id: '1',
                requirements: ['a'],
                status: 'in_progress',
                notes: [{ id: 'n1', text: '这里不对', state: 'check', reply: '改好了', at: 0 }],
            }),
        ];
        const html = renderToStaticMarkup(<RequirementBoardView chat={chat} />);
        const at = html.indexOf('复查通过');
        expect(at).toBeGreaterThan(-1);
        const button = html.slice(html.lastIndexOf('<button', at), html.indexOf('</button>', at));
        expect(button).toContain('bg-primary'); // 主行动档（variant="default"）
        expect(button).not.toContain('text-muted-foreground');
    });

    it('待验收批也能验收：验收按钮在任何未关闭的批上都有', () => {
        board.value = boardOf([requirement('a', { number: 1, status: 'done' })]);
        batches.value = [batchFull({ id: '1', requirements: ['a'], status: 'awaiting_accept' })];
        const html = renderToStaticMarkup(<RequirementBoardView chat={chat} />);
        expect(html).toContain('验收整批：需求全关闭、这批收口');
        expect(html).toContain('待验收');
        expect(html).not.toContain('>恢复<');
        // 需求没打完时按钮在但禁用
        board.value = boardOf([requirement('a', { number: 1, status: 'open' })]);
        const pending = renderToStaticMarkup(<RequirementBoardView chat={chat} />);
        expect(pending).toContain('还差 1 条需求没打勾');
    });

    it('放弃改叫取消；需求编辑按钮悬浮（opacity-0 + hover 显示），不占一整行', () => {
        board.value = boardOf([requirement('a', { number: 1 })]);
        batches.value = [batchFull({ id: '1', requirements: ['a'], status: 'in_progress' })];
        const html = renderToStaticMarkup(<RequirementBoardView chat={chat} />);
        expect(html).toContain('取消');
        expect(html).not.toContain('放弃');
        expect(html).toContain('aria-label="编辑需求"');
        expect(html).toContain('opacity-0');
    });

    it('已收的批折叠在视图最下面：条数 + 最近批号；历史批与非历史批同构（同一张 BatchCard）+ 有「恢复」', async () => {
        board.value = boardOf([requirement('a', { number: 4, requirement: '把表导出来', status: 'closed' })]);
        batches.value = [
            batchFull({
                id: '1',
                title: '导出',
                requirements: ['a'],
                status: 'closed',
                closedAt: 0,
                notes: [{ id: 'n1', text: '文件名不对', state: 'done', reply: '改成 export.csv', at: 0 }],
            }),
        ];
        const html = renderToStaticMarkup(<RequirementBoardView chat={chat} />);
        expect(html).toContain('历史批次 1');
        expect(html).toContain('最近 #B1');
        // 默认收起，成员与修改要求不在外面
        expect(html).not.toContain('把表导出来');

        const { BatchCard } = await import('../src/components/BatchPanel');
        const noop = (): void => undefined;
        const panel = renderToStaticMarkup(
            <BatchCard
                batch={batches.value[0]!}
                requirements={[requirement('a', { number: 4 })]}
                expanded={new Set()}
                onToggleRequirement={noop}
                editingRequirement={null}
                onEditRequirement={noop}
                onEndEdit={noop}
                onSaveRequirement={async () => true}
                onRemoveRequirement={async () => true}
                onAccept={noop}
                onReject={async () => true}
                typeOptions={[]}
                onChangeType={async () => true}
                onClose={noop}
                onRestore={noop}
                onAnnotate={async () => true}
                onResolveNote={async () => true}
                onRemoveNote={async () => true}
                onSaveGit={async () => true}
            />,
        );
        expect(panel).toContain('#B1');
        expect(panel).toContain('已收');
        expect(panel).toContain('恢复');
        expect(panel).toContain('文件名不对');
        expect(panel).toContain('改成 export.csv');
        expect(panel).toContain('#R4');
        expect(panel).toContain('删除需求');
        expect(panel).not.toContain('我的修改要求');
        expect(panel).toContain('提修改要求');
        expect(panel).toContain('内部记录');
        expect(panel).toContain('line-clamp-2');
        expect(panel).not.toContain('已完成 1 / 1');
        batches.value = [];
    });

    it('未开始的批也可以取消（取消按钮在任何未关闭的批上都有）', () => {
        board.value = boardOf([requirement('a', { number: 1 })]);
        batches.value = [batchFull({ id: '1', requirements: ['a'], status: 'not_started' })];
        const html = renderToStaticMarkup(<RequirementBoardView chat={chat} />);
        expect(html).toContain('未开始');
        expect(html).toContain('取消');
        expect(html).not.toContain('>恢复<');
        // prep 卡也有验收按钮（需求未打完时禁用）
        expect(html).toContain('>验收<');
        expect(html).toContain('disabled');
    });

    it('没进任何批的 open 需求折在「未入批需求 N」里（迁移兜底，不该把它们藏没）', () => {
        board.value = boardOf([requirement('a', { number: 1 }), requirement('b', { number: 2 })]);
        batches.value = [batchFull({ id: '1', requirements: ['a'], status: 'in_progress' })];
        const html = renderToStaticMarkup(<RequirementBoardView chat={chat} />);
        expect(html).toContain('需求 a');
        expect(html).toContain('未入批需求 1');
        // 折叠着：孤儿需求不铺在外面
        expect(html).not.toContain('需求 b');
    });

    it('卡片行显示 `#R1` / 批 `#B1`（带类型前缀）', () => {
        board.value = boardOf([requirement('g', { number: 1, requirement: '导出能用' }), requirement('n', { number: 2 })]);
        batches.value = [batchFull({ id: '1', requirements: ['g', 'n'], status: 'not_started' })];
        const html = renderToStaticMarkup(<RequirementBoardView chat={chat} />);
        expect(html).toContain('#R1');
        expect(html).toContain('#R2');
        expect(html).toContain('#B1');
        expect(html).toContain('导出能用');
    });

    it('卡片正文按 markdown 渲染（`## 标题` / `- 条目` 出真结构）', () => {
        board.value = boardOf([requirement('md', { requirement: '## 小节\n\n- 第一条\n- 第二条' })]);
        batches.value = [batchFull({ id: '1', requirements: ['md'], status: 'not_started' })];
        const html = renderToStaticMarkup(<RequirementBoardView chat={chat} />);
        expect(html).toContain('<h2');
        expect(html).toContain('<li');
        expect(html).toContain('第一条');
        expect(html).not.toContain('## 小节');
    });

    it('批次类型下拉（批 22 / u73）：有类型选项时批卡渲染类型 select；当前在第一步不打回', async () => {
        const flowView = {
            type: { id: 'dev', name: '需求开发' },
            flow: { id: 'dev', name: '需求开发' },
            steps: [
                { id: 'dev', title: '开发', done: false, at: null },
                { id: 'verify', title: '自审', done: false, at: null },
            ],
            current: 'dev',
            done: false,
            doneCount: 0,
            total: 2,
        };
        board.value = boardOf([requirement('a', { number: 1, status: 'done' })]);
        batches.value = [batchFull({ id: '1', type: 'dev', requirements: ['a'], status: 'in_progress', flowView })];
        const { BatchCard } = await import('../src/components/BatchPanel');
        const noop = (): void => undefined;
        const html = renderToStaticMarkup(
            <BatchCard
                batch={batches.value[0]!}
                requirements={[requirement('a', { number: 1, status: 'done' })]}
                expanded={new Set()}
                onToggleRequirement={noop}
                editingRequirement={null}
                onEditRequirement={noop}
                onEndEdit={noop}
                onSaveRequirement={async () => true}
                onAccept={noop}
                onReject={async () => true}
                typeOptions={[
                    { id: 'dev', name: '需求开发' },
                    { id: 'chat', name: '普通聊天' },
                ]}
                onChangeType={async () => true}
                onClose={noop}
                onRestore={noop}
                onAnnotate={async () => true}
                onResolveNote={async () => true}
                onRemoveNote={async () => true}
                onSaveGit={async () => true}
            />,
        );
        expect(html).toContain('aria-label="批次类型"');
        expect(html).toContain('role="combobox"');
        // 当前步是第一步（开发）→ 没有更早阶段可打回：不给打回按钮
        expect(html).not.toContain('>打回<');
        batches.value = [];
    });

    it('flow 汇总行默认收起（批 22 / u85）：只显示 flow N/M · 当前 X + 「步骤」按钮，步骤胶囊不铺开', async () => {
        const flowView = {
            type: { id: 'dev', name: '需求开发' },
            flow: { id: 'dev', name: '需求开发' },
            steps: [
                { id: 'dev', title: '开发', done: true, at: 1 },
                { id: 'verify', title: '自审', done: false, at: null },
            ],
            current: 'verify',
            done: false,
            doneCount: 1,
            total: 2,
        };
        board.value = boardOf([requirement('a', { number: 1, status: 'done' })]);
        batches.value = [batchFull({ id: '1', type: 'dev', requirements: ['a'], status: 'in_progress', flowView })];
        const html = renderToStaticMarkup(<RequirementBoardView chat={chat} />);
        expect(html).toContain('flow 1/2 · 当前 自审');
        expect(html).toContain('>步骤<');
        expect(html).not.toContain('✓ 开发');
        expect(html).not.toContain('○ 自审');
    });

    it('打回（批 22 / u70 / u72）：只有当前步之前有阶段时才有「打回」入口 + 显示最近打回记录；已收的批没有', async () => {
        const flowView = {
            type: { id: 'dev', name: '需求开发' },
            flow: { id: 'dev', name: '需求开发' },
            steps: [
                { id: 'dev', title: '开发', hint: '按需求完成实现', done: true, at: 1 },
                { id: 'verify', title: '自审', done: true, at: 2 },
                { id: 'merge', title: '合入', done: false, at: null },
            ],
            current: 'merge',
            done: false,
            doneCount: 2,
            total: 3,
            reject: { at: 1798000000000, from: null, to: 'dev', reason: '方向不对重做', by: 'bot' as const },
        };
        board.value = boardOf([requirement('a', { number: 1, status: 'done' })]);
        batches.value = [batchFull({ id: '1', requirements: ['a'], status: 'in_progress', flowView })];
        const html = renderToStaticMarkup(<RequirementBoardView chat={chat} />);
        expect(html).toContain('>打回<');
        expect(html).toContain('data-flow-reject="dev"');
        expect(html).toContain('上次打回（bot）：已完成 → 开发');
        expect(html).toContain('方向不对重做');

        // 已收的批不显示打回入口
        const { BatchCard } = await import('../src/components/BatchPanel');
        const noop = (): void => undefined;
        const closedHtml = renderToStaticMarkup(
            <BatchCard
                batch={batchFull({ id: '2', status: 'closed', flowView: { ...flowView, flow: null, done: true } })}
                requirements={[requirement('a', { number: 1, status: 'closed' })]}
                expanded={new Set()}
                onToggleRequirement={noop}
                editingRequirement={null}
                onEditRequirement={noop}
                onEndEdit={noop}
                onSaveRequirement={async () => true}
                onAccept={noop}
                onReject={async () => true}
                typeOptions={[]}
                onChangeType={async () => true}
                onClose={noop}
                onRestore={noop}
                onAnnotate={async () => true}
                onResolveNote={async () => true}
                onRemoveNote={async () => true}
                onSaveGit={async () => true}
            />,
        );
        expect(closedHtml).not.toContain('>打回<');
    });
});

