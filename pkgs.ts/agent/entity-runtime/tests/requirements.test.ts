// requirements.test.ts —— 需求账本的派生量（`requirementBoard`）：平铺清单、状态分流、行文本。
//
// 2026-12-09 用户裁「只有一级」：父子（`parent` / 容器 / 由子派生状态 / 悬空父 / 成环）整体退役，
// 于是这一层没有分支可测了 —— 只钉三件事：
//   · 顺序 = 书写顺序（seq，同 seq 用 id 兜底保证稳定）
//   · ready / closed 两档按 status 分流 + 任务级聚焦（`focus`）把它们错开（一级之后没有「叶子 / 容器」之分）
//   · 行文本：状态标记 + 号 + 标题 + 行尾注释（待改 / 待复查）——plan / todo 属于批次，不在这里
import { describe, expect, it } from 'vitest';

import type { BatchRecord } from '../src/db';
import { requirementBoard, requirementPoolLines, type RequirementFacts } from '@diy-agent/work';

/** 造一条工作（board 只用 id / title / status / seq / accept；其余字段有缺省） */
function requirement(id: string, status: RequirementFacts['status'] = 'open', seq = Number(id.replace(/\D/g, '') || 0)): RequirementFacts {
    // 验收口径缺省给一个：`requirementTreeLines` 会给「缺验收」的行加行尾标记，
    // 不带的用例请显式传 ''（见「缺验收」那条）
    return { id, requirement: `标题 ${id}`, status, seq, accept: '验收：能指出一个具体行为' };
}

describe('requirementBoard：一本平铺的账本', () => {
    it('顺序 = 书写顺序（seq），与输入顺序无关', async () => {
        const board = requirementBoard([requirement('u3'), requirement('u1'), requirement('u2')]);
        expect(board.rows.map((row) => row.id)).toEqual(['u1', 'u2', 'u3']);
    });

    it('ready = open 且不在当前批里（账本没有前置判定，还没做的就能挑）', async () => {
        const board = requirementBoard([requirement('u1'), requirement('u2')]);
        expect(board.ready).toEqual(['u1', 'u2']);
        expect(board.closed).toEqual([]);
        // 单条焦点已退役：board 上不再有 focus 这个键
        expect('focus' in board).toBe(false);
    });

    it('进了当前批的条目只在 batch 里列：池子行里不再出现它（同一条不在两处）', async () => {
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
        const board = requirementBoard(
            [
                { id: 'a', requirement: 'A', status: 'open', seq: 1 },
                { id: 'b', requirement: 'B', status: 'open', seq: 2 },
                { id: 'c', requirement: 'C', status: 'open', seq: 3 },
            ],
            batch,
        );
        expect(board.batch?.id).toBe('1');
        // 只留池子里的那条能挑；批内两条在 batch.requirements 里
        expect(board.ready).toEqual(['c']);
        expect(requirementPoolLines(board)).toEqual(['- [>] C (c)']);
        // requirement 行上不再有 plan / todo 尾巴（批级内容归批次）
        expect(requirementPoolLines(board).join('\n')).not.toContain('plan:');
    });

    it('closed 自己说了算：没有「由子派生」—— 落库什么就是什么', async () => {
        const board = requirementBoard([requirement('u1', 'closed'), requirement('u2', 'open', 2)]);
        expect(board.closed).toEqual(['u1']);
        expect(board.rows[0]!.status).toBe('closed');
    });

    it('行上只有「要什么」：没有 accept / plan / todos / reviewNotes / batch 这些格（u14 删列后）', async () => {
        const board = requirementBoard([{ id: 'u1', requirement: 'A', status: 'open', seq: 1 }]);
        const row = board.rows[0]! as Record<string, unknown>;
        for (const gone of ['accept', 'plan', 'todos', 'reviewNotes', 'batch', 'owner']) {
            expect(Object.prototype.hasOwnProperty.call(row, gone)).toBe(false);
        }
        expect(row['requirement']).toBe('A');
    });
});

describe('requirementPoolLines：模型读到的待选池', () => {
    it('只列 open 的（已关闭的只进 counts）', async () => {
        const board = requirementBoard([requirement('a', 'closed'), requirement('b', 'open', 2), requirement('c', 'open', 3)]);
        expect(requirementPoolLines(board)).toEqual(['- [>] 标题 b (b)', '- [>] 标题 c (c)']);
    });

    it('行尾不接任何东西：意见只在批次上（`batch.notes`），池子里的条目没有可说的批注', async () => {
        const board = requirementBoard([
            {
                id: 'a',
                requirement: 'A',
                status: 'open',
                seq: 1,
                // 老数据里这些列还在 —— 但 2026-12-13 起批注归批次、plan/todo 归批次，都不是行上的内容
                plan: '背景：用户报的导出缺失',
                reviewNotes: [{ id: 'n1', text: '这条要改', botDone: false, resolved: false, reply: '', at: 0 }],
            },
        ]);
        expect(requirementPoolLines(board)).toEqual(['- [>] A (a)']);
    });
});

describe('历史顺序：按最后关闭时间倒序（2026-12-10 用户：「一完成/取消就找不到了」）', () => {
    it('后关的排最前，与书写顺序无关', async () => {
        const board = requirementBoard([
            { id: 'a', requirement: 'A', status: 'closed', seq: 1, updatedAt: 100 },
            { id: 'b', requirement: 'B', status: 'closed', seq: 2, updatedAt: 300 },
            { id: 'c', requirement: 'C', status: 'closed', seq: 3, updatedAt: 200 },
        ]);
        expect(board.closed).toEqual(['b', 'c', 'a']);
    });
});
