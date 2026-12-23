// pin.test.ts —— 置顶的判据与排布（`data.pinnedAt`）。
//
// 置顶这件事有三处读同一份真相：侧栏顶部那块（`pinnedTasksOf`）、项目树的过滤
// （`visibleInProjectTree`）、行尾那颗按钮的图标与文案（`isPinned`）。三条口径在这里锁住：
//   · 值 = 时刻（不是布尔），后 pin 的在最上面；
//   · 只收任务，已关闭的不算（关掉 = 取消置顶，见 `setChatStatus`）；
//   · 置顶的任务从项目树 / 未归属里**挪走**（去重），归属改由行上的项目 tag 认。

import { describe, expect, it } from 'vitest';

import { isDelegatedChild, isPinned, pinnedAtOf, pinnedTasksOf, visibleInProjectTree } from '../src/model';
import type { Chat } from '../src/model';

/** 一行房间的夹具：域字段直接摊在行上（2026-12-11 u248：行上不再有 `data` 这一层） */
function chat(id: string, type: string, fields: Record<string, unknown> = {}): Chat {
    return { id, type, name: id, ...fields, members: [], modelKey: 'm' };
}

describe('pinnedAtOf / isPinned —— 时刻就是状态', () => {
    it('正数时刻算置顶，值原样返回', () => {
        expect(pinnedAtOf(chat('a', 'task', { pinnedAt: 1000 }))).toBe(1000);
        expect(isPinned(chat('a', 'task', { pinnedAt: 1000 }))).toBe(true);
    });

    it('没有 / 0 / 负数 / 非数 / 布尔 true 都不算置顶（老数据与手改库的兜底）', () => {
        for (const value of [undefined, null, 0, -1, Number.NaN, '1000', true]) {
            const task = chat('a', 'task', value === undefined ? {} : { pinnedAt: value });
            expect(pinnedAtOf(task)).toBeUndefined();
            expect(isPinned(task)).toBe(false);
        }
    });
});

describe('pinnedTasksOf —— 只列任务、未关闭、后 pin 的在最上面', () => {
    it('按 pinnedAt 倒序', () => {
        const chats = [
            chat('old', 'task', { status: 'open', pinnedAt: 100 }),
            chat('new', 'task', { status: 'open', pinnedAt: 300 }),
            chat('mid', 'task', { status: 'open', pinnedAt: 200 }),
        ];
        expect(pinnedTasksOf(chats).map((item) => item.id)).toEqual(['new', 'mid', 'old']);
    });

    it('已关闭的不进置顶区（归历史任务区）', () => {
        const chats = [
            chat('open', 'task', { status: 'open', pinnedAt: 200 }),
            chat('closed', 'task', { status: 'closed', pinnedAt: 300, closedAt: 400 }),
        ];
        expect(pinnedTasksOf(chats).map((item) => item.id)).toEqual(['open']);
    });

    it('非任务不进来：项目 / 插件容器哪怕 data 里有 pinnedAt 也不算', () => {
        const chats = [
            chat('proj', 'project', { name: 'p', pinnedAt: 500 }),
            chat('stock', 'stock', { name: 's', pinnedAt: 400 }),
            chat('task', 'task', { status: 'open', pinnedAt: 100 }),
        ];
        expect(pinnedTasksOf(chats).map((item) => item.id)).toEqual(['task']);
    });

    it('没有 pin / 空列表都是空数组（分组整块不渲染）', () => {
        expect(pinnedTasksOf([])).toEqual([]);
        expect(pinnedTasksOf([chat('a', 'task', { status: 'open' })])).toEqual([]);
    });
});

describe('visibleInProjectTree —— 置顶的任务从原位挪走', () => {
    it('未关闭、没 pin 的任务照常留在树里', () => {
        expect(visibleInProjectTree(chat('a', 'task', { status: 'open' }))).toBe(true);
    });

    it('已关闭 / 已置顶都不在树里（两处各有一块去处）', () => {
        expect(visibleInProjectTree(chat('a', 'task', { status: 'closed' }))).toBe(false);
        expect(visibleInProjectTree(chat('a', 'task', { status: 'open', pinnedAt: 1000 }))).toBe(false);
    });

    it('项目 / 其它容器不受影响（pin 只对任务）', () => {
        expect(visibleInProjectTree(chat('p', 'project', { name: 'p' }))).toBe(true);
        expect(visibleInProjectTree(chat('s', 'stock', { name: 's' }))).toBe(true);
    });
});

describe('委派子任务：生命期 / 置顶都随父', () => {
    it('子任务即使带着 pinnedAt 也不进置顶区（父 pin 时子任务归在父行下）', () => {
        const chats = [
            chat('parent', 'task', { status: 'open', pinnedAt: 200 }),
            chat('child', 'task', { status: 'open', pinnedAt: 300, delegatedBy: 'parent' }),
        ];
        expect(pinnedTasksOf(chats).map((item) => item.id)).toEqual(['parent']);
    });

    it('父任务被 pin 时整棵子树挪出项目树；没 pin 时子任务照常留在树里', () => {
        const chats = [
            chat('parent', 'task', { status: 'open', pinnedAt: 200 }),
            chat('child', 'task', { status: 'open', delegatedBy: 'parent' }),
            chat('grandchild', 'task', { status: 'open', delegatedBy: 'child' }),
            chat('other', 'task', { status: 'open' }),
        ];
        expect(visibleInProjectTree(chats[0]!, chats)).toBe(false);
        expect(visibleInProjectTree(chats[1]!, chats)).toBe(false);
        expect(visibleInProjectTree(chats[2]!, chats)).toBe(false);
        expect(visibleInProjectTree(chats[3]!, chats)).toBe(true);

        const unpinned = chats.map((item) => (item.id === 'parent' ? { ...item, pinnedAt: undefined } : item));
        expect(visibleInProjectTree(unpinned[1]!, unpinned)).toBe(true);
        expect(visibleInProjectTree(unpinned[2]!, unpinned)).toBe(true);
    });

    it('子任务带了旧 pinnedAt 也留在树里（不能两头都不见）', () => {
        const chats = [
            chat('parent', 'task', { status: 'open' }),
            chat('child', 'task', { status: 'open', pinnedAt: 300, delegatedBy: 'parent' }),
        ];
        expect(visibleInProjectTree(chats[1]!, chats)).toBe(true);
    });

    it('isDelegatedChild 只看 delegatedBy 有没有值', () => {
        expect(isDelegatedChild(chat('a', 'task', { status: 'open' }))).toBe(false);
        expect(isDelegatedChild(chat('b', 'task', { status: 'open', delegatedBy: 'a' }))).toBe(true);
    });
});
