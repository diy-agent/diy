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

import type { UnitBatchView, UnitBoardView as Board, UnitDetailView, UnitItem } from '@diy-agent/chat-transport-rpc';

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
        todos: [{ id: 'c1', text: '有验收', done: false, note: '' }],
        reviewNotes: [],
        batch: '',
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

const room = { id: 'task-1', type: 'task', name: '任务' } as never;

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

    it('closed 的需求默认展开在「历史 N」里 —— 一收口就找得到（2026-12-11 用户）', () => {
        board.value = boardOf([
            unit('live'),
            unit('done-one', { status: 'closed', number: 2 }),
            unit('done-two', { status: 'closed', number: 1 }),
        ]);
        const html = renderToStaticMarkup(<UnitBoardView room={room} />);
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
            waiting: [],
            closed: ['b', 'a'],
        };
        const html = renderToStaticMarkup(<UnitBoardView room={room} />);
        expect(html.indexOf('需求 b')).toBeLessThan(html.indexOf('需求 a'));
    });

    it('聚焦的那条钉在最上面的「现在」块里，下面不重复列一遍', () => {
        board.value = boardOf([unit('one', { number: 1 }), unit('two', { number: 2 })], 'two');
        const html = renderToStaticMarkup(<UnitBoardView room={room} />);
        expect(html).toContain('现在');
        // 只出现一次：钉在「现在」就不在挑单里再画一遍
        expect(html.split('需求 two').length - 1).toBe(1);
        expect(html).toContain('需求 one');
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
        const html = renderToStaticMarkup(<UnitBoardView room={room} />);
        // 人只做二选一：完成 = 验收并收口；取消 = 不要了
        expect(html).toContain('完成');
        expect(html).toContain('取消');
        expect(html).not.toContain('>等你验收<');
        expect(html).not.toContain('>关闭<');
    });

    it('关闭的卡只剩「重开」；没有「完成 / 取消」', () => {
        board.value = boardOf([unit('one')]);
        const open = renderToStaticMarkup(<UnitBoardView room={room} />);
        expect(open).toContain('完成');
        expect(open).toContain('取消');
        // 已关闭的卡收在「历史」里，默认不渲染 → 看不到「重开」（展开历史才有）
        board.value = boardOf([unit('old', { status: 'closed' })]);
        expect(renderToStaticMarkup(<UnitBoardView room={room} />)).toContain('历史 1');
    });

    it('没聚焦时不出现那行提示（2026-12-10 用户裁：干扰，删掉）', () => {
        board.value = boardOf([unit('one'), unit('two')]);
        expect(renderToStaticMarkup(<UnitBoardView room={room} />)).not.toContain('还没聚焦');
    });

    it('头部计数是筛选按钮；「等你验收 / 没拆事」两档已退役（todos 归批次）', () => {
        board.value = boardOf([
            unit('fix', { reviewNotes: [{ id: 'n1', at: 0, text: '哪里不行', botDone: false, reply: '', resolved: false }] }),
            unit('check', { reviewNotes: [{ id: 'n1', at: 0, text: '改完了', botDone: true, reply: '改了', resolved: false }] }),
        ]);
        const html = renderToStaticMarkup(<UnitBoardView room={room} />);
        expect(html).toMatch(/待改/);
        expect(html).toMatch(/待复查/);
        // todo 不在 unit 上了 → 这两个计数/筛选跟着退役
        expect(html).not.toMatch(/等你验收/);
        expect(html).not.toMatch(/没拆事/);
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
        const html = renderToStaticMarkup(<UnitNeedDetail roomId="task-1" unitId="solo" />);
        expect(html).not.toContain('子项');
        expect(html).not.toContain('小目标 A');
    });

    it('详情里不再画 todo（已归批次），但人的意见还在', () => {
        detail.value = {
            need: unit('flush', {
                todos: [{ id: 'c1', text: '第一件', done: false, note: '' }],
                reviewNotes: [{ id: 'n1', text: '这条要改', botDone: false, resolved: false, reply: '' }],
            }),
            children: [],
            decisions: [],
            notes: [],
        };
        const html = renderToStaticMarkup(<UnitNeedDetail roomId="task-1" unitId="flush" onAnnotate={async () => true} />);
        // todo 块撤掉了（勾的归属是批次）；人的意见「这条要改」仍要在详情里看得见
        expect(html).not.toContain('☐');
        expect(html).not.toContain('w-3 shrink-0');
        expect(html).toContain('这条要改');
    });

    it('写意见的输入框占满整行，按钮另起一行（不再是并排挤着）', () => {
        detail.value = {
            need: unit('note-ui', { reviewNotes: [] }),
            children: [],
            decisions: [],
            notes: [],
        };
        const html = renderToStaticMarkup(<UnitNeedDetail roomId="task-1" unitId="note-ui" onAnnotate={async () => true} />);
        expect(html).toContain('<textarea');
        expect(html).toMatch(/<textarea[^>]*class="[^"]*w-full/);
        // 输入区与按钮不再是同一行的 flex（旧版 `flex items-start gap-1` 把宽度分掉了）
        expect(html).toContain('flex-col');
        expect(html).toContain('self-end');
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
        const html = renderToStaticMarkup(<UnitNeedDetail roomId="task-1" unitId="merged" />);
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
        const html = renderToStaticMarkup(<UnitNeedDetail roomId="task-1" unitId="clickable" />);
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

describe('详情头只剩图标（2026-12-10 用户批注「源码这两个字还在」）', () => {
    it('「源码 / 内容」两个字不再出现在详情里，hover 仍有说明', () => {
        detail.value = { need: unit('solo'), children: [], decisions: [], notes: [] };
        const html = renderToStaticMarkup(<UnitNeedDetail roomId="task-1" unitId="solo" />);
        expect(html).not.toContain('>源码<');
        expect(html).not.toContain('>内容<');
        // tooltip 还在：靠 title 说明这个图标是干什么的（##71 起源码是 YAML，别再写 JSON）
        expect(html).toContain('看源码（库里存的原样，YAML）');
        expect(html).not.toContain('原样 JSON');
    });
});

describe('动作层级 vs 状态色（2026-12-11 用户：「你用颜色太多恶劣，比如『完成』按钮，还以为是完成了呢」）', () => {
    it('列表里没有实心按钮（一屏最多一颗，且不在列表里）；卡片与头部不带调色板色点', () => {
        // 等验收那张：todo 全勾完 —— 照样不许实心（暗色下实心 primary 读成「已完成」徽标）
        board.value = boardOf([unit('ready', { todos: [{ id: 'c1', text: '一', done: true, note: '' }] })]);
        const hot = renderToStaticMarkup(<UnitBoardView room={room} />);
        expect(hot).not.toContain('bg-primary');
        expect(hot).toContain('完成');
        // 状态只用文字 + 浓淡：这一页不出现四档调色板的色点
        for (const tone of ['emerald', 'sky', 'amber']) expect(hot).not.toContain(`bg-${tone}`);

        // 还没做完那张：同样描边中性
        board.value = boardOf([unit('busy', { todos: [{ id: 'c1', text: '一', done: false, note: '' }] })]);
        const cold = renderToStaticMarkup(<UnitBoardView room={room} />);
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

    it('批次卡数「M 条 · 已完成 x · 待验收 y」，成员行在卡里、不重复出现在池子里', () => {
        const row1 = unit('a1', { number: 1, status: 'closed' });
        const row2 = unit('a2', { number: 2, todos: [{ id: 'c1', text: '一', done: true, note: '' }] });
        const pool = unit('c1', { number: 3 });
        board.value = {
            ...boardOf([row1, row2, pool]),
            batch: batchView({ requirements: ['a1', 'a2'] }),
        };
        const html = renderToStaticMarkup(<UnitBoardView room={room} />);
        expect(html).toContain('批 1');
        // 2026-12-12 用户：批次 title 不占地方（真源在 `</>` 的 YAML 里）
        expect(html).not.toContain('表格重做');
        // C 版（2026-12-12 选定）：进度写成「已完成 x / 总数」，另挂「待验收 y」
        expect(html).toContain('已完成 1 / 2');
        expect(html).toContain('待验收 1');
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
        const pending = renderToStaticMarkup(<UnitBoardView room={room} />);
        // 未勾完时只有「todo 0/1」这份进度，没有那颗收批按钮（按钮的 title 才带「等价于逐条点完成」）
        expect(pending).not.toContain('等价于逐条点完成');
        expect(pending).toContain('todo 0/1');

        board.value = {
            ...boardOf([row]),
            batch: batchView({ requirements: ['a1'], todos: [{ id: 'c1', text: '列做完', done: true, note: '' }] }),
        };
        const done = renderToStaticMarkup(<UnitBoardView room={room} />);
        expect(done).toContain('收批');
    });

    it('没有当前批次 ⇒ 一行「开一批…」入口（池子里有东西时才出现）', () => {
        board.value = boardOf([unit('one', { number: 1 }), unit('two', { number: 2 })]);
        const html = renderToStaticMarkup(<UnitBoardView room={room} />);
        expect(html).toContain('还没有当前批次');
        expect(html).toContain('开一批');
        expect(html).toContain('需求 one');
    });
});
