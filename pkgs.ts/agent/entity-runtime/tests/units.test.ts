// units.test.ts —— 需求账本的派生量（`unitBoard`）：平铺清单、状态分流、行文本。
//
// 2026-12-09 用户裁「只有一级」：父子（`parent` / 容器 / 由子派生状态 / 悬空父 / 成环）整体退役，
// 于是这一层没有分支可测了 —— 只钉三件事：
//   · 顺序 = 书写顺序（seq，同 seq 用 id 兜底保证稳定）
//   · ready / closed 两档按 status 分流 + 任务级聚焦（`focus`）把它们错开（一级之后没有「叶子 / 容器」之分）
//   · 行文本：状态标记 + 号 + 标题 + 行尾注释（plan / 缺验收 / 验收进度）
import { describe, expect, it } from 'vitest';

import { unitBoard, unitTreeLines, type UnitFacts } from '../src/units';

/** 造一条工作（board 只用 id / title / status / seq / accept；其余字段有缺省） */
function unit(id: string, status: UnitFacts['status'] = 'open', seq = Number(id.replace(/\D/g, '') || 0)): UnitFacts {
    // 验收口径缺省给一个：`unitTreeLines` 会给「缺验收」的行加行尾标记，
    // 不带的用例请显式传 ''（见「缺验收」那条）
    return { id, requirement: `标题 ${id}`, status, seq, accept: '验收：能指出一个具体行为' };
}

describe('unitBoard：一本平铺的账本', () => {
    it('顺序 = 书写顺序（seq），与输入顺序无关', () => {
        const board = unitBoard([unit('u3'), unit('u1'), unit('u2')]);
        expect(board.rows.map((row) => row.id)).toEqual(['u1', 'u2', 'u3']);
    });

    it('ready = open 且不是聚焦：账本里没有前置判定，还没做的就能挑', () => {
        const board = unitBoard([unit('u1'), unit('u2')]);
        expect(board.ready).toEqual(['u1', 'u2']);
        expect(board.closed).toEqual([]);
        expect(board.focus).toBeNull();
    });

    it('聚焦是任务级单值：它从 ready 里让开，其余一条不动', () => {
        const board = unitBoard([unit('u1'), unit('u2', 'open', 2)], 'u1');
        expect(board.focus).toBe('u1');
        expect(board.ready).toEqual(['u2']);
    });

    it('聚焦指向已关闭 / 不存在的条 ⇒ 当没聚焦（脏数据不制造幽灵条目）', () => {
        expect(unitBoard([unit('u1', 'closed'), unit('u2', 'open', 2)], 'u1').focus).toBeNull();
        expect(unitBoard([unit('u1')], 'nope').focus).toBeNull();
    });

    it('waiting = todo 全勾完的那些（2026-12-10 起人不再逐条勾，「等验收」只看 todo）', () => {
        const board = unitBoard([
            { id: 'a', requirement: 'A', status: 'open', seq: 1, todos: [
                { id: 'c1', text: '一', done: true, note: '' },
            ] },
            { id: 'b', requirement: 'B', status: 'open', seq: 2, todos: [
                { id: 'c1', text: '一', done: true, note: '' },
            ] },
            { id: 'c', requirement: 'C', status: 'open', seq: 3 },
        ]);
        expect(board.waiting).toEqual(['a', 'b']);
        // 仍留在 ready 里（人打回时 bot 还要接着做），树上的标记是 `!` 不是 `>`
        expect(board.ready).toContain('a');
        expect(unitTreeLines(board)).toContain('- [!] A (a)  做完 1/1');
    });

    it('closed 自己说了算：没有「由子派生」—— 落库什么就是什么', () => {
        const board = unitBoard([unit('u1', 'closed'), unit('u2', 'open', 2)]);
        expect(board.closed).toEqual(['u1']);
        expect(board.rows[0]!.status).toBe('closed');
    });

    it('老数据只给 `accept` 字符串时折算成第一条 check（不出现「缺验收」的假窟窿）', () => {
        const board = unitBoard([{ id: 'u1', requirement: 'A', status: 'open', seq: 1, accept: '导出点一下真落文件' }]);
        expect(board.rows[0]!.todos).toEqual([
            { id: 'c1', text: '导出点一下真落文件', done: false, note: '' },
        ]);
    });
});

describe('unitTreeLines：模型读到的那份清单', () => {
    it('一行一条：标记 x / ~ / >，没有缩进', () => {
        const board = unitBoard([unit('a', 'closed'), unit('b', 'open', 2), unit('c', 'open', 3)], 'b');
        expect(unitTreeLines(board)).toEqual(['- [x] 标题 a (a)', '- [~] 标题 b (b)', '- [>] 标题 c (c)']);
    });

    it('withBody 时把 plan 接在行尾（2026-12-09：body 并入 plan）', () => {
        const board = unitBoard([
            {
                id: 'a',
                requirement: 'A',
                status: 'open',
                seq: 1,
                plan: '背景：用户报的导出缺失',
                accept: '导出点一下真落文件',
            },
        ]);
        expect(unitTreeLines(board, { withBody: true })).toEqual(['- [>] A (a)  plan: 背景：用户报的导出缺失']);
    });

    it('没拆事 ⇒ 行尾标「没拆事」（一级之后每条都要有，没有例外）', () => {
        const board = unitBoard([
            { id: 'a', requirement: 'A', status: 'open', seq: 1, accept: '' },
            { id: 'b', requirement: 'B', status: 'open', seq: 2, accept: '有单测' },
        ]);
        expect(unitTreeLines(board)).toEqual(['- [>] A (a)  没拆事', '- [>] B (b)']);
    });

    it('有人推进过才写进度：0/2 是缺省态，不刷噪音', () => {
        const board = unitBoard([
            {
                id: 'a',
                requirement: 'A',
                status: 'open',
                seq: 1,
                todos: [
                    { id: 'c1', text: '一', done: true, note: '' },
                    { id: 'c2', text: '二', done: false, note: '' },
                ],
            },
        ]);
        expect(unitTreeLines(board)).toEqual(['- [>] A (a)  做完 1/2']);
    });
});

describe('历史顺序：按最后关闭时间倒序（2026-12-10 用户：「一完成/取消就找不到了」）', () => {
    it('后关的排最前，与书写顺序无关', () => {
        const board = unitBoard([
            { id: 'a', requirement: 'A', status: 'closed', seq: 1, updatedAt: 100 },
            { id: 'b', requirement: 'B', status: 'closed', seq: 2, updatedAt: 300 },
            { id: 'c', requirement: 'C', status: 'closed', seq: 3, updatedAt: 200 },
        ]);
        expect(board.closed).toEqual(['b', 'c', 'a']);
    });
});
