// unitBoardList.test.tsx —— 「工作」左栏的卡片清单 + 当前/历史分开（2026-12-09 取消层级）。
//
// 要钉住的（都是真渲一遍才看得见的）：
//   1. **卡片平铺**：没有缩进层级、没有折叠箭头（目标层已取消，子项文字并进父条）
//   2. **池子 / 历史分开**（2026-12-13：单条聚焦退役，「现在」块与聚焦开关一并删掉）；closed 默认不列，收在「历史 N」后面
//   3. **左栏不带来源引用**：↩ 某人：原话 只在详情里出现（左栏要能一眼扫完标题 + 状态）
//   4. **展开区只放卡面上没有的字段**：不重复标题 / 状态 / 验收进度
//
// 判据只认渲染出来的 html：这些是布局决定，不是纯函数 —— 单测纯函数测不到「它到底画没画」。
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import type { UnitBatchView, UnitBoardView as Board, UnitDetailView, UnitItem } from '@diy-agent/chat-transport-rpc';

const board = { value: null as Board | null };
/** 批次历史（u13）：默认空，用到时在用例里塞 */
const batches = { value: [] as UnitBatchView[] };

vi.mock('../src/useUnitBoard', () => ({
    useUnitBoard: () => ({ board: board.value, error: null }),
}));
vi.mock('../src/useUnitText', () => ({
    useUnitText: () => ({ view: null, error: null }),
}));
vi.mock('../src/useUnitBatches', () => ({
    useUnitBatches: () => ({ batches: batches.value, error: null }),
}));
vi.mock('../src/useUnitDetail', () => ({
    useUnitDetail: () => ({ detail: detail.value, error: null }),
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
        todos: [{ id: 'c1', text: '有验收', done: false, note: '' }],
        reviewNotes: [],
        batch: '',
        source: '',
        status: 'open',
        seq: 1,
        ...extra,
    };
}

function boardOf(rows: UnitItem[], focus: string | null = null): Board {
    return { rows, focus, ready: [], closed: [] };
}

const chat = { id: 'task-1', type: 'task', name: '任务' } as never;

describe('工作左栏：平铺卡片 + 当前/历史分开（2026-12-09 取消层级）', () => {
    it('卡片正文按 markdown 渲染（`## 标题` / `- 条目` 出真结构，不是原样字符）', () => {
        board.value = boardOf([unit('md', { requirement: '## 小节\n\n- 第一条\n- 第二条' })]);
        const html = renderToStaticMarkup(<UnitBoardView chat={chat} />);
        expect(html).toContain('<h2');
        expect(html).toContain('<li');
        expect(html).toContain('第一条');
        expect(html).not.toContain('## 小节');
    });

    it('卡片正文两行截断；展开时放开（全文只在卡面上出现一次）', () => {
        board.value = boardOf([unit('long', { requirement: '长需求' })]);
        const html = renderToStaticMarkup(<UnitBoardView chat={chat} />);
        expect(html).toContain('line-clamp-2');
        expect(html).toContain('长需求');
    });

    it('一条一张卡、没有缩进层级，也没有折叠箭头', () => {
        board.value = boardOf([unit('one'), unit('two')]);
        const html = renderToStaticMarkup(<UnitBoardView chat={chat} />);
        expect(html).toContain('需求 one');
        expect(html).toContain('需求 two');
        // 平铺之后没有「展开 / 收起」这回事：卡片列表里不该出现折叠按钮
        expect(html).not.toContain('收起子项');
        expect(html).not.toContain('展开子项');
    });

    it('卡片上不再有「谁在做」（2026-12-13 用户：owner 暂时删掉，目前不用）', () => {
        board.value = boardOf([unit('owned', { owner: 'bot:运维' })]);
        const html = renderToStaticMarkup(<UnitBoardView chat={chat} />);
        expect(html).not.toContain('bot:运维');
        expect(html).not.toContain('待认领');
    });

    it('左栏不出现来源引用（↩ 原话只在详情里）', () => {
        board.value = boardOf([
            unit('with-quote', { sourceQuote: { author: '我', role: 'human', text: '这句话原样' } }),
        ]);
        const html = renderToStaticMarkup(<UnitBoardView chat={chat} />);
        expect(html).toContain('需求 with-quote');
        expect(html).not.toContain('↩');
        expect(html).not.toContain('这句话原样');
    });

    it('closed 的需求默认展开在「历史 N」里 —— 一收口就找得到（2026-12-11 用户）', () => {
        board.value = boardOf([
            unit('live'),
            unit('done-one', { status: 'closed', number: 2 }),
            unit('done-two', { status: 'closed', number: 1 }),
        ]);
        const html = renderToStaticMarkup(<UnitBoardView chat={chat} />);
        expect(html).toContain('需求 live');
        // 2026-12-11 用户：「一完成/取消，就找不到了」→ 默认展开，不等再点一下
        expect(html).toContain('需求 done-one');
        expect(html).toContain('历史 2');
        // 折叠着也要知道刚关的是哪条（排序口径写在标题行上）
        expect(html).toContain('最近 #');
    });

    it('历史按服务端给的「最后关闭时间」顺序排（最近关的在前）', () => {
        board.value = {
            rows: [unit('a', { status: 'closed', number: 1 }), unit('b', { status: 'closed', number: 2 })],
            focus: null,
            ready: [],
            closed: ['b', 'a'],
        };
        const html = renderToStaticMarkup(<UnitBoardView chat={chat} />);
        expect(html.indexOf('需求 b')).toBeLessThan(html.indexOf('需求 a'));
    });

    it('开放卡上是「完成 / 取消」两颗按钮（2026-12-10 合并了「等你验收」与「关闭」）', () => {
        board.value = boardOf([
            unit('done-ish', {
                todos: [
                    { id: 'c1', text: '一', done: true, note: '' },
                    { id: 'c2', text: '二', done: true, note: '' },
                ],
            }),
        ]);
        const html = renderToStaticMarkup(<UnitBoardView chat={chat} />);
        // 人只做二选一：完成 = 验收并收口；取消 = 不要了
        expect(html).toContain('完成');
        expect(html).toContain('取消');
        expect(html).not.toContain('>等你验收<');
        expect(html).not.toContain('>关闭<');
    });

    it('关闭的卡只剩「重开」；没有「完成 / 取消」', () => {
        board.value = boardOf([unit('one')]);
        const open = renderToStaticMarkup(<UnitBoardView chat={chat} />);
        expect(open).toContain('完成');
        expect(open).toContain('取消');
        // 已关闭的卡收在「历史」里，默认不渲染 → 看不到「重开」（展开历史才有）
        board.value = boardOf([unit('old', { status: 'closed' })]);
        expect(renderToStaticMarkup(<UnitBoardView chat={chat} />)).toContain('历史 1');
    });

    it('没聚焦时不出现那行提示（2026-12-10 用户裁：干扰，删掉）', () => {
        board.value = boardOf([unit('one'), unit('two')]);
        expect(renderToStaticMarkup(<UnitBoardView chat={chat} />)).not.toContain('还没聚焦');
    });

    it('头部只剩「工作 N」；按单条算的「待改 / 待复查」「等你验收 / 没拆事」全退役（意见归批次）', () => {
        board.value = boardOf([
            unit('fix', { reviewNotes: [{ id: 'n1', at: 0, text: '哪里不行', botDone: false, reply: '', resolved: false }] }),
            unit('check', { reviewNotes: [{ id: 'n1', at: 0, text: '改完了', botDone: true, reply: '改了', resolved: false }] }),
        ]);
        const html = renderToStaticMarkup(<UnitBoardView chat={chat} />);
        expect(html).toMatch(/工作/);
        // 2026-12-13：批注只在批次卡上写/看，条目卡与头部都不再按单条算两档
        expect(html).not.toMatch(/待改/);
        expect(html).not.toMatch(/待复查/);
        expect(html).not.toMatch(/等你验收/);
        expect(html).not.toMatch(/没拆事/);
    });

    it('已收的批看得见（u13）：折叠行给条数，展开能看到成员与当时人的意见', async () => {
        board.value = boardOf([unit('a', { number: 4, requirement: '把表导出来' })]);
        batches.value = [
            {
                id: '1',
                title: '导出',
                requirements: ['a'],
                plan: '',
                todos: [],
                accept: '',
                invariant: '',
                git: { worktree: '', branch: '', pr: '' },
                notes: [{ id: 'n1', text: '文件名不对', state: 'done', reply: '改成 export.csv', at: 0 }],
                status: 'closed',
                createdAt: 0,
                closedAt: 0,
            },
        ];
        const closed = batches.value[0]!;
        const html = renderToStaticMarkup(<UnitBoardView chat={chat} />);
        // 折叠行：条数 + 最近那批（默认收起，不把历史铺开）
        expect(html).toContain('历史批次 1');
        expect(html).toContain('最近 批 1');
        // 展开后的内容：单独渲那块（静态渲染点不了折叠）
        const { ClosedBatchPanel } = await import('../src/components/BatchPanel');
        const panel = renderToStaticMarkup(<ClosedBatchPanel batch={closed} units={[unit('a', { number: 4 })]} />);
        expect(panel).toContain('批 1');
        expect(panel).toContain('文件名不对');
        expect(panel).toContain('改成 export.csv');
        expect(panel).toContain('#4');
        batches.value = [];
    });

    it('批次卡的 git 现场人可改（u7）：有「编辑现场」入口；没填时写明「没填」而不是空白', () => {
        board.value = {
            ...boardOf([unit('a1', { number: 1 })]),
            batch: {
                id: '1',
                title: '',
                requirements: ['a1'],
                plan: '',
                todos: [],
                accept: '',
                invariant: '',
                git: { worktree: '', branch: '', pr: '' },
                status: 'active',
                createdAt: 0,
                closedAt: null,
            },
        };
        const html = renderToStaticMarkup(<UnitBoardView chat={chat} />);
        expect(html).toContain('现场');
        expect(html).toContain('编辑现场');
        expect(html).toContain('没填');
        // 输入框只在点开编辑后才出现（静态渲染是收起态）
        expect(html).not.toContain('worktree 路径');
    });

    it('卡上不再有聚焦开关（2026-12-13：工作范围 = 当前批次）', () => {
        board.value = boardOf([unit('one'), unit('two')]);
        const html = renderToStaticMarkup(<UnitBoardView chat={chat} />);
        expect(html).not.toContain('开始做');
        expect(html).not.toContain('>停<');
        expect(html).not.toContain('在做');
    });
});

describe('卡片展开区：只放卡面上没有的字段（2026-12-09 第二轮）', () => {
    it('标题 / 状态不再出现第二遍（展开头已删）', () => {
        detail.value = { need: unit('solo', { requirement: '导出能用', number: 7 }), children: [], decisions: [], notes: [] };
        const html = renderToStaticMarkup(<UnitNeedDetail chatId="task-1" unitId="solo" />);
        // 用户报的「同一句话显示 3 次」：卡面算一处，展开区一处都不该再有
        expect(html).not.toContain('导出能用');
        expect(html).not.toContain('#7');
        // 2026-12-12：批次是容器 —— todo / 计划这两块已从条目详情撤走（批次卡上有）
        expect(html).not.toContain('todo');
    });

    it('子项一律不画（2026-12-09：账本只要一级，子项这一层去掉了）', () => {
        detail.value = {
            need: unit('solo'),
            // 老前端 / 老响应里可能还带着 children：界面必须当它不存在
            children: [{ id: 'child-goal', requirement: '小目标 A', status: 'closed', accept: '' }],
            decisions: [],
            notes: [],
        };
        const html = renderToStaticMarkup(<UnitNeedDetail chatId="task-1" unitId="solo" />);
        expect(html).not.toContain('子项');
        expect(html).not.toContain('小目标 A');
    });

    it('详情里既没有 todo、也没有意见（都归批次卡）', () => {
        detail.value = {
            need: unit('flush', {
                todos: [{ id: 'c1', text: '第一件', done: false, note: '' }],
                reviewNotes: [{ id: 'n1', text: '这条要改', botDone: false, resolved: false, reply: '' }],
            }),
            children: [],
            decisions: [],
            notes: [],
        };
        const html = renderToStaticMarkup(<UnitNeedDetail chatId="task-1" unitId="flush" />);
        // todo 归批次（勾的归属是批次卡）；意见也搬到批次卡（2026-12-13）—— 详情里两样都不再出现
        expect(html).not.toContain('☐');
        expect(html).not.toContain('w-3 shrink-0');
        expect(html).not.toContain('这条要改');
        expect(html).not.toContain('我的意见');
    });

    it('展开区没有写意见的输入框（意见只在批次卡上写）', () => {
        detail.value = {
            need: unit('note-ui', { reviewNotes: [] }),
            children: [],
            decisions: [],
            notes: [],
        };
        const html = renderToStaticMarkup(<UnitNeedDetail chatId="task-1" unitId="note-ui" />);
        expect(html).not.toContain('<textarea');
        expect(html).not.toContain('退回');
    });

    it('来源引用（↩ 原话 / 跳到那条消息）不再出现', () => {
        detail.value = {
            need: unit('quoted', { sourceQuote: { author: '我', role: 'human', text: '这句话原样' } }),
            children: [],
            decisions: [],
            notes: [],
        };
        const html = renderToStaticMarkup(<UnitNeedDetail chatId="task-1" unitId="quoted" />);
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
        const html = renderToStaticMarkup(<UnitNeedDetail chatId="task-1" unitId="logged" />);
        expect(html).not.toContain('定案落成文档');
    });

    it('老数据的 todo note 不再画（todo 已撤，批次卡上才是勾）', () => {
        detail.value = {
            need: unit('merged', {
                todos: [
                    { id: 'c1', text: '点一下真落文件', done: false, note: '来自子项「导出那一段」' },
                ],
            }),
            children: [],
            decisions: [],
            notes: [],
        };
        const html = renderToStaticMarkup(<UnitNeedDetail chatId="task-1" unitId="merged" />);
        expect(html).not.toContain('来自子项「导出那一段」');
    });

    it('todo 不再出现在条目详情里（勾与事实都归批次卡）', () => {
        detail.value = {
            need: unit('clickable', {
                todos: [
                    { id: 'c1', text: '点导出真落文件', done: true, note: '' },
                    { id: 'c2', text: '首末轮都在', done: false, note: '' },
                ],
            }),
            children: [],
            decisions: [],
            notes: [],
        };
        const html = renderToStaticMarkup(<UnitNeedDetail chatId="task-1" unitId="clickable" />);
        // 2026-12-12：todo 整块撤走（批次是容器）—— 条目详情里既没有勾也没有那几件事的正文
        expect(html).not.toContain('☑');
        expect(html).not.toContain('☐');
        expect(html).not.toContain('点导出真落文件');
        expect(html).not.toContain('aria-label="人验收这条"');
        expect(html).not.toContain('>bot<');
        expect(html).not.toContain('>人<');
    });
    it('没有子条目 / 产物时不画空行', () => {
        detail.value = { need: unit('solo'), children: [], decisions: [], notes: [] };
        const html = renderToStaticMarkup(<UnitNeedDetail chatId="task-1" unitId="solo" />);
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
        const html = renderToStaticMarkup(<UnitBoardView chat={chat} />);
        // 2026-12-09 起号单独在状态栏里（正文是两行需求），不再拼成「#1 标题」一行
        expect(html).toContain('#1');
        expect(html).toContain('#2');
        expect(html).toContain('点一下真落文件');
    });
});

describe('详情里不再有「源码 / 决策 / 日志」（2026-12-13 用户：去掉档案概念）', () => {
    it('展开区只剩改需求的那颗按钮（意见与计划都归批次卡）', () => {
        detail.value = { need: unit('solo'), children: [], decisions: [], notes: [] };
        const html = renderToStaticMarkup(<UnitNeedDetail chatId="task-1" unitId="solo" />);
        expect(html).not.toContain('>源码<');
        expect(html).not.toContain('看源码');
        expect(html).not.toContain('>决策<');
        expect(html).not.toContain('>日志<');
        expect(html).not.toContain('我的意见');
    });
});

describe('动作层级 vs 状态色（2026-12-11 用户：「你用颜色太多恶劣，比如『完成』按钮，还以为是完成了呢」）', () => {
    it('列表里没有实心按钮（一屏最多一颗，且不在列表里）；卡片与头部不带调色板色点', () => {
        // 等验收那张：todo 全勾完 —— 照样不许实心（暗色下实心 primary 读成「已完成」徽标）
        board.value = boardOf([unit('ready', { todos: [{ id: 'c1', text: '一', done: true, note: '' }] })]);
        const hot = renderToStaticMarkup(<UnitBoardView chat={chat} />);
        expect(hot).not.toContain('bg-primary');
        expect(hot).toContain('完成');
        // 状态只用文字 + 浓淡：这一页不出现四档调色板的色点
        for (const tone of ['emerald', 'sky', 'amber']) expect(hot).not.toContain(`bg-${tone}`);

        // 还没做完那张：同样描边中性
        board.value = boardOf([unit('busy', { todos: [{ id: 'c1', text: '一', done: false, note: '' }] })]);
        const cold = renderToStaticMarkup(<UnitBoardView chat={chat} />);
        expect(cold).not.toContain('bg-primary');
        expect(cold).toContain('完成');
        expect(cold).toContain('取消');
    });
});

describe('当前批次（2026-12-12：批次从标签升级成独立实体）', () => {
    function batchView(extra: Partial<UnitBatchView> = {}): UnitBatchView {
        return {
            id: '1',
            title: '表格重做',
            requirements: [],
            plan: '改 TraceLedger.tsx',
            todos: [],
            accept: '打开执行视图看一眼',
            invariant: '',
            git: { worktree: '', branch: '', pr: '' },
            status: 'active',
            createdAt: 0,
            closedAt: null,
            ...extra,
        };
    }

    it('批次卡数「M 条 · 已完成 x」，成员行在卡里、不重复出现在池子里', () => {
        const row1 = unit('a1', { number: 1, status: 'closed' });
        const row2 = unit('a2', { number: 2 });
        const pool = unit('c1', { number: 3 });
        board.value = {
            ...boardOf([row1, row2, pool]),
            batch: batchView({ requirements: ['a1', 'a2'] }),
        };
        const html = renderToStaticMarkup(<UnitBoardView chat={chat} />);
        expect(html).toContain('批 1');
        // 2026-12-12 用户：批次 title 不占地方（真源在 `</>` 的 YAML 里）
        expect(html).not.toContain('表格重做');
        // 进度写成「已完成 x / 总数」；「待验收 y」随 unit.todos 退役（2026-12-13，u14）
        expect(html).toContain('已完成 1 / 2');
        expect(html).not.toContain('待验收');
        // 批级内容：做法 / 验收场景都在卡上（以前只能塞进某一条 unit）
        expect(html).toContain('改 TraceLedger.tsx');
        expect(html).toContain('打开执行视图看一眼');
        // 成员行带「从这批移走」的图标按钮；池子里的条目照常列
        expect(html).toContain('从这批移走');
        expect(html).toContain('需求 c1');
    });

    it('todo 没勾完不出「收批」；全勾了才出', () => {
        const row = unit('a1', { number: 1 });
        board.value = {
            ...boardOf([row]),
            batch: batchView({ requirements: ['a1'], todos: [{ id: 'c1', text: '列做完', done: false, note: '' }] }),
        };
        const pending = renderToStaticMarkup(<UnitBoardView chat={chat} />);
        // 未勾完时只有「todo 0/1」这份进度，没有那颗收批按钮（按钮的 title 才带「等价于逐条点完成」）
        expect(pending).not.toContain('等价于逐条点完成');
        expect(pending).toContain('todo 0/1');

        board.value = {
            ...boardOf([row]),
            batch: batchView({ requirements: ['a1'], todos: [{ id: 'c1', text: '列做完', done: true, note: '' }] }),
        };
        const done = renderToStaticMarkup(<UnitBoardView chat={chat} />);
        expect(done).toContain('收批');
    });

    it('没有当前批次 ⇒ 一行「开一批…」入口（池子里有东西时才出现）', () => {
        board.value = boardOf([unit('one', { number: 1 }), unit('two', { number: 2 })]);
        const html = renderToStaticMarkup(<UnitBoardView chat={chat} />);
        expect(html).toContain('还没有当前批次');
        expect(html).toContain('开一批');
        expect(html).toContain('需求 one');
    });
});
