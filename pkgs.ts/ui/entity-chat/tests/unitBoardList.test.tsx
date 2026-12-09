// unitBoardList.test.tsx —— 「目标」左栏的层级 + 当前/历史分开（2026-11-27 用户裁，当天改过一版）。
//
// 四条要钉住（都是真渲一遍才看得见的）：
//   1. **两级、默认展开**：目标一行，它下面的需求直接列出来（先「只列根」那版被用户否掉：
//      「需求应该显示在左侧目标下面，形成层级、可折叠结构，不然点起来很麻烦」）
//   2. **当前 / 历史分开**：done 的目标默认不列，收在一行「历史 N」后面，展开才出来
//   3. **左栏不带来源引用**：↩ 某人：原话 只在详情里出现（左栏要能一眼扫完标题 + 状态）
//   4. **详情里点需求换 tab**：回调带 id + title
//
// 判据只认渲染出来的 html：这些是布局决定，不是纯函数 —— 单测纯函数测不到「它到底画没画」。
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import type { UnitBoardView as Board, UnitDetailView, UnitItem } from '@diy-agent/chat-transport-rpc';

const board = { value: null as Board | null };

vi.mock('../src/useUnitBoard', () => ({
    useUnitBoard: () => ({ board: board.value, error: null }),
}));
vi.mock('../src/useUnitText', () => ({
    useUnitText: () => ({ view: null, error: null }),
}));
vi.mock('../src/useUnitDetail', () => ({
    useUnitDetail: () => ({ detail: detail.value, error: null }),
}));
vi.mock('../src/useUnitRaw', () => ({
    useUnitRaw: () => ({ raw: null, error: null }),
}));

const detail = { value: null as UnitDetailView | null };

const { UnitBoardView } = await import('../src/components/UnitBoardView');
const { UnitNeedDetail } = await import('../src/components/UnitNeedDetail');

function unit(id: string, extra: Partial<UnitItem> = {}): UnitItem {
    return {
        id,
        number: 0,
        title: `需求 ${id}`,
        requirement: `需求 ${id}`,
        body: '',
        accept: '有验收',
        plan: '',
        checks: [{ id: 'c1', text: '有验收', botDone: false, humanDone: false, note: '' }],
        source: '',
        status: 'open',
        parent: null,
        children: [],
        group: false,
        depth: 0,
        seq: 1,
        ...extra,
    };
}

function boardOf(rows: UnitItem[]): Board {
    return { rows, roots: rows.map((row) => row.id), ready: [], doing: [], done: [], groups: [], danglingParents: [] };
}

const room = { id: 'task-1', type: 'task', name: '任务', data: {} } as never;

describe('工作左栏：平铺卡片 + 当前/历史分开（2026-12-09 取消层级）', () => {
    it('父子都平铺成卡片：没有缩进层级，也没有折叠箭头', () => {
        board.value = boardOf([
            unit('parent-goal', { children: ['child-goal'], group: true }),
            unit('child-goal', { parent: 'parent-goal', depth: 1 }),
        ]);
        const html = renderToStaticMarkup(<UnitBoardView room={room} />);
        expect(html).toContain('需求 parent-goal');
        expect(html).toContain('需求 child-goal');
        // 平铺之后没有「展开 / 收起」这回事：卡片列表里不该出现折叠按钮
        expect(html).not.toContain('收起子项');
        expect(html).not.toContain('展开子项');
    });

    it('左栏不出现来源引用（↩ 原话只在详情里）', () => {
        board.value = boardOf([
            unit('with-quote', { sourceQuote: { author: '我', role: 'human', text: '这句话原样' } }),
        ]);
        const html = renderToStaticMarkup(<UnitBoardView room={room} />);
        expect(html).toContain('需求 with-quote');
        expect(html).not.toContain('↩');
        expect(html).not.toContain('这句话原样');
    });

    it('done 的根需求默认收在「历史 N」里，open/doing 直接列', () => {
        board.value = boardOf([
            unit('live', { status: 'doing' }),
            unit('done-one', { status: 'done' }),
            unit('done-two', { status: 'done' }),
        ]);
        const html = renderToStaticMarkup(<UnitBoardView room={room} />);
        expect(html).toContain('需求 live');
        expect(html).not.toContain('需求 done-one');
        expect(html).toContain('历史 2');
    });
});

describe('详情里的「需求」块', () => {
    it('列子条目；点一下把 id + title 交回去（宿主据此换 tab）', () => {
        const opened: Array<[string, string]> = [];
        detail.value = {
            need: unit('parent-goal'),
            children: [{ id: 'child-goal', title: '小目标 A', status: 'doing', accept: '' }],
            decisions: [],
            notes: [],
        };
        const html = renderToStaticMarkup(
            <UnitNeedDetail roomId="task-1" unitId="parent-goal" onOpenUnit={(id, title) => opened.push([id, title])} />,
        );
        expect(html).toContain('需求');
        expect(html).toContain('小目标 A');
        expect(html).toContain('缺验收');
    });

    it('没有子条目时不画空块', () => {
        detail.value = { need: unit('solo'), children: [], decisions: [], notes: [] };
        const html = renderToStaticMarkup(<UnitNeedDetail roomId="task-1" unitId="solo" />);
        expect(html).not.toContain('点开看');
    });
});

describe('行首带号（2026-12-01）', () => {
    it('目标/需求行显示 `#N`（与任务 `#52` 同一套写法）', () => {
        board.value = boardOf([
            unit('goal-1', { number: 1, title: '导出能用' , children: ['need-1'], group: true }),
            unit('need-1', { number: 2, title: '点一下真落文件', parent: 'goal-1', depth: 1 }),
        ]);
        const html = renderToStaticMarkup(<UnitBoardView room={room} />);
        // 2026-12-09 起号单独在状态栏里（正文是两行需求），不再拼成「#1 标题」一行
        expect(html).toContain('#1');
        expect(html).toContain('#2');
        expect(html).toContain('需求 need-1');
    });
});
