// 工作台模型的单测：页模板校验 / 偏好载入容错 / 视图归属与兜底。
//
// 这些都是「错了不报错，只表现成某块看不见或偏好悄悄丢失」的纯函数，所以边界钉住。
// 渲染（骨架位置、单击 / 双击手势）不在这里 —— 那是 lab 里点出来的（见 PR 描述）。

import { describe, expect, it } from 'vitest';

import {
    activeOf,
    area,
    definePage,
    defineView,
    initialState,
    loadState,
    MODES,
    modeOf,
    saveState,
    setActivePreference,
    sizeOf,
    stateKey,
    viewsIn,
    type PageState,
} from '@diy-agent/workbench-shell';
import { AREA_SLOTS } from '../src/workbench/App';
import { genericPage, pageFor, wbViews } from '../src/workbench/pages';
import { combineWindow } from '@diy-agent/workbench-shell';
import { GLOBAL_ACTIVITY_IDS, globalContributions } from '../src/workbench/global';

/** 最小可用的假 Storage：能种数据、也能模拟「隐私模式 / 配额满」 */
function fakeStorage(seed: Record<string, string> = {}, throwOn?: 'get' | 'set'): Storage {
    const data = new Map(Object.entries(seed));
    return {
        get length() {
            return data.size;
        },
        clear: () => {
            data.clear();
        },
        getItem: (key: string) => {
            if (throwOn === 'get') throw new Error('storage denied');
            return data.get(key) ?? null;
        },
        key: (index: number) => [...data.keys()][index] ?? null,
        removeItem: (key: string) => {
            data.delete(key);
        },
        setItem: (key: string, value: string) => {
            if (throwOn === 'set') throw new Error('quota exceeded');
            data.set(key, value);
        },
    };
}

const page = definePage({
    type: 'task',
    title: '任务',
    center: area('conversation', { slot: 'center', title: '对话', size: 'fr' }),
    sides: [
        area('detail', { slot: 'left', title: '详情', size: 320 }),
        area('assets', { slot: 'right', title: '资产', size: 320, initial: 'collapsed' }),
    ],
});

const view = (id: string, placement: Record<string, { area: string }>) =>
    defineView({ id, title: id, placement, render: () => null });

// ##43：这里原来是「自造一份活动清单，断言 combineWindow 能拼」—— 降着，但壳里那颗 Bot
// 已经丢了两回。自造的清单测不到 App.tsx 到底注册了什么，所以改测**真清单**：
// `globalContributions` 就是壳交给标题栏的东西，它少了谁这里就红。
describe('标题栏的活动入口', () => {
    const parts = combineWindow(
        globalContributions({
            nav: { open: true, onToggle: () => undefined },
            settings: { on: false },
            status: { on: false },
            usage: { on: false },
            onOpenJobs: () => undefined,
        }),
    );

    it('活动入口 = 房间状态 + 后台任务 + 设置（顺序与 id 都不许被重写时顺手丢掉）', () => {
        expect(parts.activity.map((item) => item.id)).toEqual([...GLOBAL_ACTIVITY_IDS]);
        // 2026-11-29 起标题栏按 **room** 计数（用户：「投递状态 / bot 都太小太细了」），
        // 原来那两颗 `bot` / `bot-status` 被这一组替代
        expect(GLOBAL_ACTIVITY_IDS).toContain('room-status');
        // 「所有房间」页入口：与设置齿轮同一套「代表当前页」的表达（进了就高亮）
        expect(GLOBAL_ACTIVITY_IDS).toContain('status');
        expect(GLOBAL_ACTIVITY_IDS).toContain('jobs');
    });

    it('房间状态那颗自带交互（四颗下拉），后台任务那颗点得开面板', () => {
        const status = parts.activity.find((item) => item.id === 'room-status');
        expect(status?.label).toContain('房间状态');
        expect(status?.label).toContain('等你回答');
        // 自带 Popover 的 glyph 不能再套一层 button
        expect(status?.standalone).toBe(true);
    });

    it('后台任务那颗点得开面板', () => {
        const jobs = parts.activity.find((item) => item.id === 'jobs');
        expect(typeof jobs?.onClick).toBe('function');
        expect(jobs?.label).toContain('后台任务');
    });

    it('每颗都带 glyph（缺 glyph = 标题栏里一个空按钮）', () => {
        expect(parts.activity.every((item) => item.glyph !== undefined && item.glyph !== null)).toBe(true);
    });
});

describe('definePage：模板硬约束在定义期就检掉', () => {
    it('合法模板的 areas = [center, ...sides]', () => {
        expect(page.areas.map((def) => def.id)).toEqual(['conversation', 'detail', 'assets']);
        expect(page.center.slot).toBe('center');
    });

    it('center 的 slot 写错 → 抛', () => {
        expect(() =>
            definePage({
                type: 'x',
                title: 'x',
                center: area('main', { slot: 'left', size: 'fr' }),
            }),
        ).toThrow(/必须声明 slot/);
    });

    it('sides 里出现 center → 抛', () => {
        expect(() =>
            definePage({
                type: 'x',
                title: 'x',
                center: area('main', { slot: 'center', size: 'fr' }),
                sides: [area('boom', { slot: 'center', size: 100 })],
            }),
        ).toThrow(/sides 里却声明 slot/);
    });

    it('id 重复 → 抛', () => {
        expect(() =>
            definePage({
                type: 'x',
                title: 'x',
                center: area('conversation', { slot: 'center', size: 'fr' }),
                sides: [area('conversation', { slot: 'left', size: 100 })],
            }),
        ).toThrow(/id 重复/);
    });

    it('同一个槽位两个区域 → 抛', () => {
        expect(() =>
            definePage({
                type: 'x',
                title: 'x',
                center: area('main', { slot: 'center', size: 'fr' }),
                sides: [area('a', { slot: 'left', size: 100 }), area('b', { slot: 'left', size: 100 })],
            }),
        ).toThrow(/两个区域/);
    });
});

describe('偏好载入：坏数据不许把布局带歪', () => {
    it('没存过 → null（与「存过空状态」区分）', () => {
        expect(loadState('task', fakeStorage())).toBeNull();
    });

    it('键名按页类型分：workbench:<pageType>', () => {
        expect(stateKey('task')).toBe('workbench:task');
    });

    it('round-trip 且 maximized 不落盘', () => {
        const storage = fakeStorage();
        const state: PageState = {
            collapsed: { assets: true },
            maximized: 'detail',
            modes: { assets: 'grid' },
            active: { detail: 'detail' },
            sizes: { detail: 400 },
        };
        saveState('task', state, storage);
        expect(storage.getItem('workbench:task')).not.toContain('maximized');

        const back = loadState('task', storage);
        expect(back).toEqual({
            collapsed: { assets: true },
            modes: { assets: 'grid' },
            active: { detail: 'detail' },
            sizes: { detail: 400 },
        });
    });

    it('坏 JSON / 字段形状不对 → 该字段当没有', () => {
        expect(loadState('task', fakeStorage({ 'workbench:task': '{not json' }))).toBeNull();

        const weird = loadState(
            'task',
            fakeStorage({
                'workbench:task': JSON.stringify({ collapsed: 'oops', modes: [1, 2], active: null, sizes: 7 }),
            }),
        );
        expect(weird).toEqual({ collapsed: {}, modes: {}, active: {}, sizes: {} });
    });

    it('存储不可用（隐私模式 / 配额满）不抛', () => {
        expect(loadState('task', fakeStorage({}, 'get'))).toBeNull();
        expect(() => {
            saveState('task', initialState(page), fakeStorage({}, 'set'));
        }).not.toThrow();
    });

    it('setActivePreference 只改目标页那份偏好的 active，其余字段保留（面包屑「工作流」用）', () => {
        const storage = fakeStorage({
            'workbench:task': JSON.stringify({
                collapsed: { assets: true },
                active: { detail: 'detail' },
                // 旧版本留下的运行时 tab（2026-12-12 删掉那套机制）：这条写路径要顺手抹掉它
                opened: [{ id: 'unit-detail:task-1:u197', kind: 'unit-detail', title: '需求 u197', area: 'conversation' }],
            }),
        });
        setActivePreference('task', 'detail', 'task-workflows', storage);
        const raw = JSON.parse(storage.getItem('workbench:task') ?? '{}') as Record<string, unknown>;
        expect(raw['active']).toEqual({ detail: 'task-workflows' });
        // 别的偏好不能被这次写覆盖
        expect(raw['collapsed']).toEqual({ assets: true });
        // 死 tab 的残留跟着被抹掉
        expect(raw['opened']).toBeUndefined();
        // 目标页挂载时读到的就是它
        expect(loadState('task', storage)?.active).toEqual({ detail: 'task-workflows' });
        // 坏数据 / 存储不可用不抛（导航照常，只是不预选 tab）
        expect(() => {
            setActivePreference('task', 'detail', 'x', fakeStorage({ 'workbench:task': '[1]' }));
        }).not.toThrow();
        expect(() => {
            setActivePreference('task', 'detail', 'x', fakeStorage({}, 'set'));
        }).not.toThrow();
    });

    it('initialState 只收模板标记了 collapsed 的四边（center 收不起来）', () => {
        expect(initialState(page).collapsed).toEqual({ assets: true });
    });
});

describe('查表：归属 / 形态 / 选中 / 尺寸的兜底', () => {
    const views = [
        view('detail', { task: { area: 'detail' } }),
        view('chat', { task: { area: 'conversation' }, project: { area: 'conversation' } }),
        view('assets', { task: { area: 'assets' } }),
    ];

    it('viewsIn 按页类型 + 区域概念 id 归属', () => {
        expect(viewsIn(views, 'task', 'detail').map((item) => item.id)).toEqual(['detail']);
        expect(viewsIn(views, 'task', 'conversation').map((item) => item.id)).toEqual(['chat']);
        // 这一页没声明就不出现（assets 在 project 页不存在）
        expect(viewsIn(views, 'project', 'assets')).toEqual([]);
    });

    it('modeOf：用户选的优先，失效回模板默认，再失效回第一个允许的', () => {
        const def = page.sides[0]!; // detail：没写 mode / modes
        expect(modeOf(def, { ...baseState(), modes: { detail: 'grid' } })).toBe('grid');
        expect(modeOf(def, { ...baseState(), modes: { detail: 'bogus' as never } })).toBe('tab');

        const locked = area('only', { slot: 'left', size: 100, mode: 'grid', modes: ['tab'] });
        expect(modeOf(locked, baseState())).toBe('tab');
        expect(MODES).toContain(modeOf(locked, baseState()));
    });

    it('activeOf：选中的失效就回第一个；没有 view 就是 undefined', () => {
        expect(
            activeOf('detail', viewsIn(views, 'task', 'detail'), { ...baseState(), active: { detail: 'gone' } }),
        ).toBe('detail');
        expect(activeOf('detail', viewsIn(views, 'task', 'detail'), baseState())).toBe('detail');
        expect(activeOf('detail', [], baseState())).toBeUndefined();
    });

    it('sizeOf：拖过的优先；坏值当没拖过', () => {
        const def = page.sides[0]!; // 模板 320
        expect(sizeOf(def, baseState())).toBe(320);
        expect(sizeOf(def, { ...baseState(), sizes: { detail: 400 } })).toBe(400);
        expect(sizeOf(def, { ...baseState(), sizes: { detail: 0 } })).toBe(320);
        expect(sizeOf(def, { ...baseState(), sizes: { detail: Number.NaN } })).toBe(320);
    });
});

function baseState(): PageState {
    return { collapsed: {}, modes: {}, active: {}, sizes: {} };
}

// 真模板的单测（import 真实装配，不是另造一份）—— 兜底错了的后果是「启一个非任务房间
// 会拿到一个可写面板」，静默改脏别的容器的 data，所以必须在单测里钉住。
describe('pageFor：未知类型不许掉进任务页', () => {
    it('task / project 各自认领', () => {
        expect(pageFor('task').type).toBe('task');
        expect(pageFor('project').type).toBe('project');
    });

    it('其它类型（Room.type 是开放字符串）→ generic', () => {
        for (const type of ['stock', 'doc', '', 'TASK', 'taskx', 'task ']) {
            expect(pageFor(type).type).toBe('generic');
        }
    });

    it('generic 页只给对话 + 信息卡 + 诊断，没有资产区', () => {
        expect(genericPage.areas.map((def) => def.id)).toEqual(['conversation', 'detail', 'diag']);
        expect(genericPage.center.id).toBe('conversation');
    });

    it('任务页的左栏（detail）：目标 / 详情 / Bot / 工作流', () => {
        // 需求账本树是任务本体的一部分（与正文同级），而「详情」已经在那；
        // 两个 view 同一区域 = 界面自己长 tab，不需要新增区域 / 改模板约束。
        // 「目标」在前（默认选中 = 数组首位）：账本是这一页最常看的东西。
        // 依赖图（units-dag）随「不记执行规划」删掉；「文本」并进了「目标」做成源码开关
        // （2026-11-25 裁：同一份数据的两种读法，不该摆成两个并列 tab）。
        expect(viewsIn(wbViews, 'task', 'detail').map((item) => item.id)).toEqual([
            'units',
            'detail',
            'task-bots',
            'task-workflows',
        ]);
        // 项目没有内部拆分（unit 是 task 私有的轻实体），但有工作流列表
        expect(viewsIn(wbViews, 'project', 'detail').map((item) => item.id)).toEqual([
            'detail',
            'task-workflows',
        ]);
    });

    it('工作流列表在**左栏**（任务与项目都在），右侧只剩资产', () => {
        // 2026-12-06 用户第五、六条：列表挪回左栏、对话开在中间。
        //
        // 这条与 12-05 的方向相反，写清为什么改：12-05 的判据是「左栏答容器是什么、
        // 右侧答它跑出过什么」；但工作流**对话**要开在中间 viewset，入口（列表）必须就在
        // 旁边 —— 左右各一边时点一条 run 得横跨整页，而右侧那一列同时还要放资产。
        //
        // 区域 id 仍然要对得上（`assets` / `detail` 都在 AREA_SLOTS 里）：标题栏那排开关
        // 按 id 找区域，改了 id 就会说「「资产」不属于这一页」、右侧永远打不开（真机踩过）。
        const sidesOf = (type: 'task' | 'project'): { right: string[] } => ({
            right: pageFor(type)
                .areas.filter((item) => item.slot === 'right')
                .map((item) => item.id),
        });
        // 任务页右侧是「资产」；项目页**没有右侧**了 —— 它那块唯一的内容（工作流列表）
        // 搬去了左栏，空区域会渲染成永远的空白列（2026-12-06）
        expect(sidesOf('task').right).toEqual(['assets']);
        expect(sidesOf('project').right).toEqual([]);

        for (const type of ['task', 'project'] as const) {
            expect(viewsIn(wbViews, type, 'detail').map((item) => item.id), type).toContain('task-workflows');
            // 而且不能还留在右侧（两处都出现 = 用户会在两个地方看到同一份列表）
            expect(viewsIn(wbViews, type, 'assets').map((item) => item.id), type).not.toContain('task-workflows');
        }
        // 任务页右侧只剩「资产」一个 view（`artifacts` 那个是「产物」，仍在对话区，别混了）
        expect(viewsIn(wbViews, 'task', 'assets').map((item) => item.id)).toEqual(['assets']);
    });

    it('每个模板的每个区域都有 view 落进去（否则那块永远是空白，且单 view 区域不给 ⋯）', () => {
        for (const def of [pageFor('task'), pageFor('project'), genericPage]) {
            for (const side of def.areas) {
                expect(viewsIn(wbViews, def.type, side.id).length, `${def.type} / ${side.id}`).toBeGreaterThan(0);
            }
        }
    });
});

describe('区域 id 与标题栏开关对得上（2026-12-05 真机踩到的坑）', () => {
    // 症状：项目页右侧区域改了 id（`workflows`），而标题栏那排开关是**跨页固定清单**
    // （`App.tsx` 的 AREA_SLOTS，按 id 找区域）—— 于是那颗按钮显示
    // 「「资产」不属于这一页」，点了没反应，右侧区域永远打不开。
    //
    // 锁法：页模板的**四边**（sides）里每个区域 id，都必须能在标题栏找到同名开关。
    // center 不算：它永远是中间那块，没有开关。
    // 反过来不要求（开关可以给「这一页没有」留灰按钮，那是设计好的降级）。
    it('每个页模板的四边区域都能在 AREA_SLOTS 里找到同名开关', () => {
        // `Set<string>`：`AREA_SLOTS` 是 as const（字面量联合），而区域 id 来自运行时的页模板
        const slots = new Set<string>(AREA_SLOTS.map((item) => item.id));
        for (const type of ['task', 'project', 'generic'] as const) {
            for (const area of pageFor(type).sides) {
                expect(slots.has(area.id), `${type} 的区域「${area.id}」在标题栏没有对应开关`).toBe(true);
            }
        }
    });
});
