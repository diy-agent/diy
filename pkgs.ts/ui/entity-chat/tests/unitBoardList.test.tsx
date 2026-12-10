// unitBoardList.test.tsx —— 「工作」左栏的卡片清单 + 当前/历史分开（2026-12-09 取消层级）。
//
// 要钉住的（都是真渲一遍才看得见的）：
//   1. **卡片平铺**：没有缩进层级、没有折叠箭头（目标层已取消，子项文字并进父条）
//   2. **现在 / 其余 / 历史分开**：聚焦的那条钉在最上面「现在」块；closed 默认不列，收在「历史 N」后面
//   3. **左栏不带来源引用**：↩ 某人：原话 只在详情里出现（左栏要能一眼扫完标题 + 状态）
//   4. **展开区只放卡面上没有的字段**：不重复标题 / 状态 / 验收进度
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
        requirement: `需求 ${id}`,
        body: '',
        accept: '有验收',
        plan: '',
        checks: [{ id: 'c1', text: '有验收', botDone: false, humanDone: false, note: '' }],
        source: '',
        status: 'open',
        owner: '',
        seq: 1,
        ...extra,
    };
}

function boardOf(rows: UnitItem[], focus: string | null = null): Board {
    return { rows, focus, ready: [], waiting: [], closed: [] };
}

const room = { id: 'task-1', type: 'task', name: '任务', data: {} } as never;

describe('工作左栏：平铺卡片 + 当前/历史分开（2026-12-09 取消层级）', () => {
    it('卡片正文按 markdown 渲染（`## 标题` / `- 条目` 出真结构，不是原样字符）', () => {
        board.value = boardOf([unit('md', { requirement: '## 小节\n\n- 第一条\n- 第二条' })]);
        const html = renderToStaticMarkup(<UnitBoardView room={room} />);
        expect(html).toContain('<h2');
        expect(html).toContain('<li');
        expect(html).toContain('第一条');
        expect(html).not.toContain('## 小节');
    });

    it('卡片正文两行截断；展开时放开（全文只在卡面上出现一次）', () => {
        board.value = boardOf([unit('long', { requirement: '长需求' })]);
        const html = renderToStaticMarkup(<UnitBoardView room={room} />);
        expect(html).toContain('line-clamp-2');
        expect(html).toContain('长需求');
    });

    it('一条一张卡、没有缩进层级，也没有折叠箭头', () => {
        board.value = boardOf([unit('one'), unit('two')]);
        const html = renderToStaticMarkup(<UnitBoardView room={room} />);
        expect(html).toContain('需求 one');
        expect(html).toContain('需求 two');
        // 平铺之后没有「展开 / 收起」这回事：卡片列表里不该出现折叠按钮
        expect(html).not.toContain('收起子项');
        expect(html).not.toContain('展开子项');
    });

    it('认领人写在状态栏里；没人认领就不画（不造一个空的「待认领」标签）', () => {
        board.value = boardOf([unit('owned', { owner: 'bot:运维' }), unit('free')]);
        const html = renderToStaticMarkup(<UnitBoardView room={room} />);
        expect(html).toContain('bot:运维');
        expect(html).not.toContain('待认领');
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

    it('closed 的需求默认收在「历史 N」里，open 直接列', () => {
        board.value = boardOf([
            unit('live'),
            unit('done-one', { status: 'closed' }),
            unit('done-two', { status: 'closed' }),
        ]);
        const html = renderToStaticMarkup(<UnitBoardView room={room} />);
        expect(html).toContain('需求 live');
        expect(html).not.toContain('需求 done-one');
        expect(html).toContain('历史 2');
    });

    it('聚焦的那条钉在最上面的「现在」块里，下面不重复列一遍', () => {
        board.value = boardOf([unit('one', { number: 1 }), unit('two', { number: 2 })], 'two');
        const html = renderToStaticMarkup(<UnitBoardView room={room} />);
        expect(html).toContain('现在');
        // 只出现一次：钉在「现在」就不在挑单里再画一遍
        expect(html.split('需求 two').length - 1).toBe(1);
        expect(html).toContain('需求 one');
    });

    it('bot 全勾完、人没勾 ⇒ 卡上长「等你验收」（一次勾满并关闭）', () => {
        board.value = boardOf([
            unit('done-ish', {
                checks: [
                    { id: 'c1', text: '一', botDone: true, humanDone: false, note: '' },
                    { id: 'c2', text: '二', botDone: true, humanDone: false, note: '' },
                ],
            }),
        ]);
        expect(renderToStaticMarkup(<UnitBoardView room={room} />)).toContain('等你验收');

        // 人已经勾过 / bot 还没勾完 ⇒ 不出现
        board.value = boardOf([
            unit('half', { checks: [{ id: 'c1', text: '一', botDone: true, humanDone: true, note: '' }] }),
        ]);
        expect(renderToStaticMarkup(<UnitBoardView room={room} />)).not.toContain('等你验收');
    });

    it('卡上有人自己的「关闭」（关闭权在人）', () => {
        board.value = boardOf([unit('one')]);
        const open = renderToStaticMarkup(<UnitBoardView room={room} />);
        expect(open).toContain('关闭');
        // 已关闭的卡收在「历史」里，默认不渲染 → 看不到「重开」（展开历史才有）
        board.value = boardOf([unit('old', { status: 'closed' })]);
        expect(renderToStaticMarkup(<UnitBoardView room={room} />)).toContain('历史 1');
    });

    it('没聚焦时不出现那行提示（2026-12-10 用户裁：干扰，删掉）', () => {
        board.value = boardOf([unit('one'), unit('two')]);
        expect(renderToStaticMarkup(<UnitBoardView room={room} />)).not.toContain('还没聚焦');
    });

    it('头部计数是筛选按钮：点「等你验收」只剩那批，再点恢复；「缺验收」同理', () => {
        board.value = boardOf([
            unit('wait', { checks: [{ id: 'c1', text: '一', botDone: true, humanDone: false, note: '' }] }),
            unit('bare', { checks: [] }),
            unit('plain', { checks: [{ id: 'c1', text: '一', botDone: false, humanDone: false, note: '' }] }),
        ]);
        const html = renderToStaticMarkup(<UnitBoardView room={room} />);
        // 三颗计数都是 button（可筛），不是纯文字
        expect(html).toMatch(/等你验收/);
        expect(html).toMatch(/缺验收/);
        expect(html.match(/aria-current="true"/g)?.length).toBe(1);
    });

    it('聚焦开关是一个箭头 toggle：未开始 ⇄ 在做（不是「状态词 + 按钮」两个控件）', () => {
        board.value = boardOf([unit('one'), unit('two')], 'two');
        const html = renderToStaticMarkup(<UnitBoardView room={room} />);
        // 一个 toggle 两态：未聚焦写「未开始」、聚焦写「在做」（只有聚焦那张是 pressed）
        expect(html).toContain('未开始');
        expect(html).toContain('在做');
        expect(html.match(/aria-pressed="true"/g)?.length).toBe(1);
        // 旧的两个控件都该没了（「开始做」按钮与「停」）
        expect(html).not.toContain('开始做');
        expect(html).not.toContain('>停<');
    });
});

describe('卡片展开区：只放卡面上没有的字段（2026-12-09 第二轮）', () => {
    it('标题 / 状态不再出现第二遍（展开头已删）', () => {
        detail.value = { need: unit('solo', { requirement: '导出能用', number: 7 }), children: [], decisions: [], notes: [] };
        const html = renderToStaticMarkup(<UnitNeedDetail roomId="task-1" unitId="solo" />);
        // 用户报的「同一句话显示 3 次」：卡面算一处，展开区一处都不该再有
        expect(html).not.toContain('导出能用');
        expect(html).not.toContain('#7');
        expect(html).toContain('验收（怎么算完）');
    });

    it('子项一律不画（2026-12-09：账本只要一级，子项这一层去掉了）', () => {
        detail.value = {
            need: unit('solo'),
            // 老前端 / 老响应里可能还带着 children：界面必须当它不存在
            children: [{ id: 'child-goal', requirement: '小目标 A', status: 'closed', accept: '' }],
            decisions: [],
            notes: [],
        };
        const html = renderToStaticMarkup(<UnitNeedDetail roomId="task-1" unitId="solo" />);
        expect(html).not.toContain('子项');
        expect(html).not.toContain('小目标 A');
    });

    it('来源引用（↩ 原话 / 跳到那条消息）不再出现', () => {
        detail.value = {
            need: unit('quoted', { sourceQuote: { author: '我', role: 'human', text: '这句话原样' } }),
            children: [],
            decisions: [],
            notes: [],
        };
        const html = renderToStaticMarkup(<UnitNeedDetail roomId="task-1" unitId="quoted" />);
        expect(html).not.toContain('↩');
        expect(html).not.toContain('跳到那条消息');
        expect(html).not.toContain('这句话原样');
    });

    it('验收块只放 checks：journal 的 progress 行不混进来', () => {
        detail.value = {
            need: unit('logged'),
            children: [],
            decisions: [],
            notes: [{ seq: 1, at: Date.now(), kind: 'progress', text: '定案落成文档' }],
        };
        const html = renderToStaticMarkup(<UnitNeedDetail roomId="task-1" unitId="logged" />);
        expect(html).not.toContain('定案落成文档');
    });

    it('验收的 note（迁移留下的「来自子项「标题」」）要画出来，不能只存在数据里', () => {
        detail.value = {
            need: unit('merged', {
                checks: [
                    { id: 'c1', text: '点一下真落文件', botDone: false, humanDone: false, note: '来自子项「导出那一段」' },
                ],
            }),
            children: [],
            decisions: [],
            notes: [],
        };
        const html = renderToStaticMarkup(<UnitNeedDetail roomId="task-1" unitId="merged" />);
        expect(html).toContain('来自子项「导出那一段」');
    });

    it('验收仍是**多条**，每条单独一行，两个勾各自可读（bot 勾的 ≠ 人验收的）', () => {
        detail.value = {
            need: unit('multi', {
                checks: [
                    { id: 'c1', text: '点导出真落文件', botDone: true, humanDone: true, note: '' },
                    { id: 'c2', text: '首末轮都在', botDone: true, humanDone: false, note: '' },
                ],
            }),
            children: [],
            decisions: [],
            notes: [],
        };
        const html = renderToStaticMarkup(<UnitNeedDetail roomId="task-1" unitId="multi" />);
        // 两条都在、各自一行：验收口径没被压成一句
        expect(html).toContain('点导出真落文件');
        expect(html).toContain('首末轮都在');
        expect(html.match(/<li/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
        // 两个勾分开显示（不是合成一个「已验收 / 未验收」）
        expect(html).toContain('bot');
        expect(html).toContain('人');
    });

    it('验收行：文本在左、两个标记在右；「人」是可点的按钮，「bot」只是只读标记', () => {
        detail.value = {
            need: unit('clickable', {
                checks: [{ id: 'c1', text: '点导出真落文件', botDone: true, humanDone: false, note: '' }],
            }),
            children: [],
            decisions: [],
            notes: [],
        };
        const html = renderToStaticMarkup(<UnitNeedDetail roomId="task-1" unitId="clickable" />);
        // 顺序：文本 → bot → 人（人那颗是 button，带 aria-pressed 表示当前勾没勾）
        const textAt = html.indexOf('点导出真落文件');
        const botAt = html.indexOf('>bot<');
        const humanAt = html.indexOf('aria-label="人验收这条"');
        expect(textAt).toBeGreaterThan(-1);
        expect(botAt).toBeGreaterThan(textAt);
        expect(humanAt).toBeGreaterThan(botAt);
        // 文本先出现且占满（flex-1 + 左对齐）
        expect(html).toContain('flex-1 text-left');
        // bot 那个只是一段文字，不是按钮：人不能替 bot 勾
        expect(html).not.toContain('aria-label="bot');
    });

    it('没有子条目 / 产物时不画空行', () => {
        detail.value = { need: unit('solo'), children: [], decisions: [], notes: [] };
        const html = renderToStaticMarkup(<UnitNeedDetail roomId="task-1" unitId="solo" />);
        expect(html).not.toContain('子项');
        expect(html).not.toContain('产物');
    });
});

describe('行首带号（2026-12-01）', () => {
    it('卡片行显示 `#N`（与任务 `#52` 同一套写法）', () => {
        board.value = boardOf([
            unit('goal-1', { number: 1, requirement: '导出能用' }),
            unit('need-1', { number: 2, requirement: '点一下真落文件' }),
        ]);
        const html = renderToStaticMarkup(<UnitBoardView room={room} />);
        // 2026-12-09 起号单独在状态栏里（正文是两行需求），不再拼成「#1 标题」一行
        expect(html).toContain('#1');
        expect(html).toContain('#2');
        expect(html).toContain('点一下真落文件');
    });
});
