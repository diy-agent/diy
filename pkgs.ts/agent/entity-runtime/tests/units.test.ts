// units.test.ts —— 需求账本的派生量（`unitBoard`）：平铺清单、状态分流、行文本。
//
// 2026-12-09 用户裁「只有一级」：父子（`parent` / 容器 / 由子派生状态 / 悬空父 / 成环）整体退役，
// 于是这一层没有分支可测了 —— 只钉三件事：
//   · 顺序 = 书写顺序（seq，同 seq 用 id 兜底保证稳定）
//   · ready / closed 两档按 status 分流 + 任务级聚焦（`focus`）把它们错开（一级之后没有「叶子 / 容器」之分）
//   · 行文本：状态标记 + 号 + 标题 + 行尾注释（待改 / 待复查）——plan / todo 属于批次，不在这里
import { describe, expect, it } from 'vitest';

import type { BatchRecord } from '../src/db';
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

    it('进了当前批的条目只在 batch 里列：ready 与池子行都不再出现它（同一条不在两处）', () => {
        const batch: BatchRecord = {
            taskId: 't',
            id: '1',
            title: '一批',
            requirements: ['a', 'b'],
            plan: '改数据层',
            todos: [{ id: 'c1', text: '表建好', done: false, note: '' }],
            accept: '',
            invariant: '',
            git: { worktree: '', branch: '', pr: '' },
            status: 'active',
            createdAt: 0,
            closedAt: null,
        };
        const board = unitBoard(
            [
                { id: 'a', requirement: 'A', status: 'open', seq: 1 },
                { id: 'b', requirement: 'B', status: 'open', seq: 2 },
                { id: 'c', requirement: 'C', status: 'open', seq: 3 },
            ],
            null,
            batch,
        );
        expect(board.batch?.id).toBe('1');
        // 只留池子里的那条能挑；批内两条在 batch.requirements 里
        expect(board.ready).toEqual(['c']);
        expect(unitTreeLines(board)).toEqual(['- [>] C (c)']);
        // unit 行上不再有 plan / todo 尾巴（批级内容归批次）
        expect(unitTreeLines(board).join('\n')).not.toContain('plan:');
    });

    it('closed 自己说了算：没有「由子派生」—— 落库什么就是什么', () => {
        const board = unitBoard([unit('u1', 'closed'), unit('u2', 'open', 2)]);
        expect(board.closed).toEqual(['u1']);
        expect(board.rows[0]!.status).toBe('closed');
    });

    it('老数据的 accept / plan / todos 不再进派生量（批级内容归批次，不读老列）', () => {
        const board = unitBoard([
            {
                id: 'u1',
                requirement: 'A',
                status: 'open',
                seq: 1,
                accept: '导出点一下真落文件',
                plan: '先改导出',
                todos: [{ id: 'c1', text: '导出真落文件', done: true, note: '' }],
            },
        ]);
        expect(board.rows[0]!.todos).toEqual([]);
        expect(board.rows[0]!.plan).toBe('');
        expect(board.rows[0]!.accept).toBe('');
    });
});

describe('unitTreeLines：模型读到的那份清单', () => {
    it('一行一条：标记 x / ~ / >，没有缩进', () => {
        const board = unitBoard([unit('a', 'closed'), unit('b', 'open', 2), unit('c', 'open', 3)], 'b');
        expect(unitTreeLines(board)).toEqual(['- [x] 标题 a (a)', '- [~] 标题 b (b)', '- [>] 标题 c (c)']);
    });

    it('行尾只有人的批注（待改 / 待复查）：plan / todo 属于批次，不再接在行上', () => {
        const board = unitBoard([
            {
                id: 'a',
                requirement: 'A',
                status: 'open',
                seq: 1,
                // 老数据里这三列还在 —— 但 2026-12-12 起它们不是行上的内容了
                plan: '背景：用户报的导出缺失',
                accept: '导出点一下真落文件',
                todos: [{ id: 'c1', text: '一', done: true, note: '' }],
                reviewNotes: [{ id: 'n1', at: 1, text: '文件名不对', botDone: false, reply: '', resolved: false }],
            },
        ]);
        expect(unitTreeLines(board)).toEqual(['- [>] A (a)  待改 1']);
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
