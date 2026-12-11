// 任务状态两态（open / closed）的判据：树里该不该出现、已关闭表怎么排。
//
// 这几个函数是侧栏两处的**同一份真相**（项目树只留 open 的、导航底部「历史任务」按关闭时间倒序），
// 所以在这里锁行为。
//
// **读取侧不再归一**（2026-12-06）：以前这里把 todo/doing/done 折成两态，等于让库里
// 可以有任意脏值而永远不报错。归一现在在迁移 040（存量）+ `writeTask`（写入只认两态）+
// 表上的 CHECK。所以这里的用例改成「非法值 = 库/协议坏了：按 open 显示，但有声音」。

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { StatusGlyph } from '../src/components/RoomName';
import {
    closedAtOf,
    closedTasksOf,
    formatClosedAgo,
    formatClosedAtAbsolute,
    isClosed,
    taskStatusOf,
    toggleTaskStatus,
    visibleInTree,
} from '../src/model';
import type { Room } from '../src/model';

/** 一行房间的夹具：域字段直接摊在行上（2026-12-11 u248：行上不再有 `data` 这一层） */
function room(id: string, type: string, fields: Record<string, unknown> = {}): Room {
    return { id, type, name: id, ...fields, members: [], modelKey: 'm' };
}

describe('StatusGlyph —— 任务状态图标与运行提示分开表达', () => {
    it('open/closed 是状态形状；运行时只附加呼吸点，不替换状态图标', () => {
        const open = renderToStaticMarkup(
            createElement(StatusGlyph, { room: room('open', 'task', { status: 'open' }), running: true }),
        );
        const closed = renderToStaticMarkup(
            createElement(StatusGlyph, { room: room('closed', 'task', { status: 'closed' }), running: true }),
        );

        expect(open).toContain('lucide-circle-dot');
        // 呼吸 = 扩散光晕（animate-ping）+ 一颗带背景环的点；两者都在，且不动状态图标的形状
        expect(open).toContain('animate-ping');
        expect(open).toContain('aria-label="正在运行"');
        expect(closed).toContain('lucide-circle-check');
        expect(closed).toContain('animate-ping');
        const idle = renderToStaticMarkup(
            createElement(StatusGlyph, { room: room('idle', 'task', { status: 'open' }) }),
        );
        expect(idle).not.toContain('animate-ping');
        expect(idle).not.toContain('aria-label="正在运行"');
    });
});

describe('导航行图标颜色 —— 三种容器同构（2026-12-06 用户裁）', () => {
    it('默认都是本色（次要色）：项目 / 任务 open / 任务 closed / 运行中的工作流都不上色', () => {
        const project = renderToStaticMarkup(createElement(StatusGlyph, { room: room('p', 'project') }));
        const open = renderToStaticMarkup(createElement(StatusGlyph, { room: room('o', 'task', { status: 'open' }) }));
        const closed = renderToStaticMarkup(
            createElement(StatusGlyph, { room: room('c', 'task', { status: 'closed' }) }),
        );
        const running = renderToStaticMarkup(
            createElement(StatusGlyph, {
                room: room('w', 'workflow', { status: 'running' }),
                running: true,
            }),
        );
        for (const html of [project, open, closed, running]) {
            expect(html).toContain('text-muted-foreground');
            // 老的四色（天蓝 / 紫 / 琥珀 / 灰绿）一个都不该再出现
            expect(html).not.toMatch(/text-(sky|violet|amber|emerald|green)-/u);
        }
    });

    it('只有「要人管」才上色：出错 = 问题色；等你处理 / 失败也各有自己的色', () => {
        const broken = renderToStaticMarkup(
            createElement(StatusGlyph, { room: room('b', 'task', { status: 'open' }), broken: true }),
        );
        expect(broken).toContain('text-rose-400');

        const failed = renderToStaticMarkup(createElement(StatusGlyph, { room: room('f', 'workflow', { status: 'failed' }) }));
        expect(failed).toContain('text-rose-400');

        const waiting = renderToStaticMarkup(
            createElement(StatusGlyph, {
                room: room('h', 'workflow', { status: 'pending', reason: 'human_stage' }),
            }),
        );
        expect(waiting).toContain('text-amber-400');

        // 「在处理中」不是要人管：本色
        const busy = renderToStaticMarkup(
            createElement(StatusGlyph, {
                room: room('r', 'workflow', { status: 'pending', reason: 'bot_running' }),
            }),
        );
        expect(busy).toContain('text-muted-foreground');
    });
});

describe('taskStatusOf —— 只认两态，非法值不再静默归一', () => {
    it('历史三态不再在读取侧折：那不是「已归一」，是库该修（迁移 040）', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            // 以前这里会读成 closed（done）/ open（todo、doing）而不出声 —— 那让「库里还有
            // 三态」这件事看不出来。现在读到非法值就按 open 显示，但必须留一声警告。
            expect(taskStatusOf(room('c', 'task', { status: 'done' }))).toBe('open');
            expect(warn).toHaveBeenCalled();
        } finally {
            warn.mockRestore();
        }
    });

    it('新值原样返回；没有 status / 乱填的都当 open', () => {
        expect(taskStatusOf(room('a', 'task', { status: 'open' }))).toBe('open');
        expect(taskStatusOf(room('b', 'task', { status: 'closed' }))).toBe('closed');
        expect(taskStatusOf(room('c', 'task'))).toBe('open');
        expect(taskStatusOf(room('d', 'task', { status: '先放着吧' }))).toBe('open');
        expect(taskStatusOf(room('e', 'task', { status: 42 }))).toBe('open');
    });
});

describe('toggleTaskStatus', () => {
    it('两态来回切', () => {
        expect(toggleTaskStatus('open')).toBe('closed');
        expect(toggleTaskStatus('closed')).toBe('open');
    });
});

describe('closedAtOf', () => {
    it('数字才是时刻；缺省 / 0 / 脏值都是 undefined（表里显示「—」）', () => {
        expect(closedAtOf(room('a', 'task', { closedAt: 1700000000000 }))).toBe(1700000000000);
        expect(closedAtOf(room('b', 'task'))).toBeUndefined();
        expect(closedAtOf(room('c', 'task', { closedAt: 0 }))).toBeUndefined();
        expect(closedAtOf(room('d', 'task', { closedAt: '1700000000000' }))).toBeUndefined();
    });
});

describe('visibleInTree —— closed 的任务不進项目树', () => {
    it('关闭的任务藏起来；open 的、以及非任务类型照旧显示', () => {
        expect(visibleInTree(room('a', 'task', { status: 'open' }))).toBe(true);
        // `done` 现在是非法值（读取侧不再归一）：按 open 显示并报警，
        // 所以它留在树上 —— 真正的 closed 才藏。这条用例锁的是「藏的判据是 closed」。
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        expect(visibleInTree(room('b', 'task', { status: 'done' }))).toBe(true);
        expect(visibleInTree(room('b2', 'task', { status: 'closed' }))).toBe(false);
        expect(visibleInTree(room('c', 'project'))).toBe(true);
        expect(visibleInTree(room('d', 'stock'))).toBe(true);
    });
});

describe('closedTasksOf', () => {
    it('只收已关闭的任务，按关闭时刻倒序，没有 closedAt 的老数据垫底', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const rooms = [
            // 没有 closedAt 的已关闭老行：垫底（表里时刻那栏显示「—」）
            room('old', 'task', { status: 'closed' }),
            room('k1', 'task', { status: 'closed', closedAt: 1000 }),
            room('k2', 'task', { status: 'closed', closedAt: 3000 }),
            room('open1', 'task', { status: 'open' }),
            room('proj', 'project', { status: 'closed' }),
        ];
        expect(closedTasksOf(rooms).map((item) => item.id)).toEqual(['k2', 'k1', 'old']);
    });

    it('不改入参顺序（filter 出新数组再排）', () => {
        const rooms = [
            room('a', 'task', { status: 'closed', closedAt: 1 }),
            room('b', 'task', { status: 'closed', closedAt: 2 }),
        ];
        closedTasksOf(rooms);
        expect(rooms.map((item) => item.id)).toEqual(['a', 'b']);
    });
});

describe('isClosed', () => {
    it('只对 task 有意义，非 task 恒 false', () => {
        expect(isClosed(room('a', 'task', { status: 'closed' }))).toBe(true);
        expect(isClosed(room('b', 'task', { status: 'open' }))).toBe(false);
        expect(isClosed(room('c', 'project', { status: 'closed' }))).toBe(false);
    });
});

describe('formatClosedAgo —— 历史行行尾的关闭时间', () => {
    // 固定"现在"：测试不能依赖真实时钟，否则跨分钟就会偶发失败
    const now = new Date(2026, 10, 17, 12, 0, 0).getTime();
    const minutesAgo = (n: number) => now - n * 60_000;

    it('不到一分钟、以及时钟回拨（将来时间），都说「刚刚」', () => {
        expect(formatClosedAgo(minutesAgo(0), now)).toBe('刚刚');
        expect(formatClosedAgo(minutesAgo(0) - 59_000, now)).toBe('刚刚');
        expect(formatClosedAgo(now + 10 * 60_000, now)).toBe('刚刚');
    });

    it('分钟 / 小时 / 天，各自只在自己那档里报数', () => {
        expect(formatClosedAgo(minutesAgo(1), now)).toBe('1 分钟前');
        expect(formatClosedAgo(minutesAgo(59), now)).toBe('59 分钟前');
        expect(formatClosedAgo(minutesAgo(60), now)).toBe('1 小时前');
        expect(formatClosedAgo(minutesAgo(23 * 60 + 59), now)).toBe('23 小时前');
        expect(formatClosedAgo(minutesAgo(24 * 60), now)).toBe('1 天前');
        expect(formatClosedAgo(minutesAgo(6 * 24 * 60 + 60), now)).toBe('6 天前');
    });

    it('超过一周给日期（同年不带年份），跨年才带', () => {
        // 用 Date 自己算「7 天前」，不手写 epoch —— 夏令时下 epoch 差不是整 7*86400000
        const old = new Date(2026, 10, 5, 9, 30).getTime();
        expect(formatClosedAgo(old, now)).toBe('11-05');
        const lastYear = new Date(2025, 11, 30, 9, 30).getTime();
        expect(formatClosedAgo(lastYear, now)).toBe('2025-12-30');
    });

    it('没有 closedAt 的老数据：不显示，而不是显示「刚刚」', () => {
        expect(formatClosedAgo(undefined, now)).toBeUndefined();
    });
});

describe('formatClosedAtAbsolute —— 悬停看的绝对时刻', () => {
    it('本地时区、补零到分钟', () => {
        expect(formatClosedAtAbsolute(new Date(2026, 0, 5, 7, 8).getTime())).toBe('2026-01-05 07:08');
        expect(formatClosedAtAbsolute(undefined)).toBeUndefined();
    });
});
