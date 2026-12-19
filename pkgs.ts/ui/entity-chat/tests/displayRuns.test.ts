// displayOf.test.ts —— 一轮回复 → 展示块（文本直接露出 + 相邻思考/工具归组）。
//
// 2026-12-18 用户（参照 dsh）：去掉「执行了 N 步」那层总折叠 —— 它会藏住 LLM 的重要文本。
// 现在文本输出直接显示，只有文本之间相邻的多个思考 / 工具事件归成一组（展开看事件列表，
// 再展开单个事件看详情）。
//
// 钉住五件：
//   1. 纯文本轮不被折叠；
//   2. 「文本 + 工具」交替：文本各自直接露出，工具单独归成过程组（不吞文本）；
//   3. 相邻多个思考 / 工具归同一个组；
//   4. ask 独立成块、且把过程段切断（提问卡不能被折进组里看不到）；
//   5. error 独立成块、且停在原位（失败不能被排版吃掉）。

import { describe, expect, it } from 'vitest';

import { displayOf, runsOf } from '@diy-agent/agent-ui-shadcn';
import type { TimelinePart } from '@diy-agent/chat-core';

function text(t: string): TimelinePart {
    return { kind: 'text', text: t };
}
function tool(name: string): TimelinePart {
    return { kind: 'tool', id: `tool-${name}-${Math.random()}`, name, state: 'ok' };
}
function reasoning(t: string): TimelinePart {
    return { kind: 'reasoning', text: t, chars: t.length };
}
function ask(id: string): TimelinePart {
    return { kind: 'ask', request: { askId: id } } as TimelinePart;
}
function err(msg: string): TimelinePart {
    return { kind: 'error', message: msg };
}

describe('displayOf —— 文本直接露出 + 相邻过程归组', () => {
    it('纯文本轮不折叠：全部原样露出为 text 块', () => {
        const blocks = displayOf(runsOf([text('第一段'), text('第二段')]));
        // 连续 text 被 runsOf 合成一段
        expect(blocks).toEqual([{ kind: 'text', text: '第一段\n\n第二段' }]);
    });

    it('「说一句 + 跑一个工具」交替：文本各自直接露出，工具归过程组', () => {
        const blocks = displayOf(
            runsOf([text('先看看'), tool('bash'), text('再看看'), tool('read'), text('结论来了')]),
        );
        expect(blocks.map((b) => b.kind)).toEqual(['text', 'process', 'text', 'process', 'text']);
        expect(blocks[0]).toEqual({ kind: 'text', text: '先看看' });
        expect(blocks[2]).toEqual({ kind: 'text', text: '再看看' });
        expect(blocks[4]).toEqual({ kind: 'text', text: '结论来了' });
    });

    it('相邻多个思考 / 工具归同一个组：展开后是事件列表', () => {
        const blocks = displayOf(
            runsOf([text('开始'), reasoning('先想一下'), tool('bash'), reasoning('再想想'), tool('read'), text('好了')]),
        );
        expect(blocks.map((b) => b.kind)).toEqual(['text', 'process', 'text']);
        const process = blocks[1];
        if (process?.kind !== 'process') return;
        expect(process.runs.map((r) => r.kind)).toEqual(['reasoning', 'tool', 'reasoning', 'tool']);
        expect(blocks[2]).toEqual({ kind: 'text', text: '好了' });
    });

    it('中间夹空文本（流式占位 / 纯空白）不切开过程组：多个单步合成一块', () => {
        const blocks = displayOf(
            runsOf([
                reasoning('一'),
                tool('bash'),
                text(''),
                reasoning('二'),
                tool('read'),
                text('   \n'),
                reasoning('三'),
                tool('grep'),
            ]),
        );
        expect(blocks.map((b) => b.kind)).toEqual(['process']);
        const process = blocks[0];
        if (process?.kind !== 'process') return;
        expect(process.runs.map((r) => r.kind)).toEqual(['reasoning', 'tool', 'reasoning', 'tool', 'reasoning', 'tool']);
        // 空文本也不应该被 runsOf 当成一段正文 rip 出来
        expect(runsOf([text(''), tool('bash'), text('  ')]).map((r) => r.kind)).toEqual(['tool']);
    });

    it('以工具结尾（没有收尾正文）：文本单独露出，后面的工具成组', () => {
        const blocks = displayOf(runsOf([text('开始'), tool('bash'), tool('read')]));
        expect(blocks.map((b) => b.kind)).toEqual(['text', 'process']);
        const process = blocks[1];
        if (process?.kind !== 'process') return;
        // runsOf 把连续同类工具并成一个 run；组内仍是两条工具事件
        expect(process.runs.flatMap((r) => (r.kind === 'tool' ? r.tools : [])).map((t) => t.name)).toEqual([
            'bash',
            'read',
        ]);
    });

    it('ask 独立成块、且切断过程段（过程段在它前后各自收口，文本照常露出）', () => {
        const blocks = displayOf(runsOf([text('动手前'), tool('bash'), ask('q1'), text('继续'), tool('read')]));
        expect(blocks.map((b) => b.kind)).toEqual(['text', 'process', 'ask', 'text', 'process']);
    });

    it('压缩结论卡算过程里的一步：与相邻工具归进过程组（2026-12-16）', () => {
        const compact: TimelinePart = {
            kind: 'compact',
            compact: {
                kind: 'result',
                dropped: 1,
                before: { entries: 3, chars: 100 },
                after: { entries: 2, chars: 80 },
                keepTurns: 2,
                at: 0,
            },
        };
        const blocks = displayOf(runsOf([text('读历史'), tool('compress'), compact, text('压完了')]));
        // 文本直接露出；压缩卡在过程组里
        expect(blocks.map((b) => b.kind)).toEqual(['text', 'process', 'text']);
        const process = blocks[1];
        if (process?.kind !== 'process') return;
        expect(process.runs.map((r) => r.kind)).toEqual(['tool', 'compact']);
        // 无工具的纯压缩轮（轮首压缩 + 一句话答复）：压缩也成组，不能把「压缩过」吞掉
        const plain = displayOf(runsOf([compact, text('好了')]));
        expect(plain.map((b) => b.kind)).toEqual(['process', 'text']);
    });

    it('error 独立成块、停在原位', () => {
        const blocks = displayOf(runsOf([tool('bash'), err('失败原因'), text('换条路')]));
        expect(blocks.map((b) => b.kind)).toEqual(['process', 'error', 'text']);
        expect(blocks[1]).toEqual({ kind: 'error', message: '失败原因' });
    });

    it('空输入 → 空输出', () => {
        expect(displayOf([])).toEqual([]);
    });
});
