// displayOf.test.ts —— 一轮回复 → 展示块（过程折叠组 + 答复正文）。
//
// 这是「对话碎片化」的修复口径（2026-11-29）：一轮 agent 回复里 text / tool 交替，
// 老的 runsOf 只合并连续同类，于是「说一句 + 跑一个工具」反复 = 40+ 块碎片。
// displayOf 用位置规则把「过程」（中间叙述 + 全部工具）收进一个折叠组，只露出末尾答复。
//
// 钉住五件：
//   1. 纯文本轮（无工具）不被折叠 —— 普通对话不受影响；
//   2. 「工具结尾」的轮整段进过程组（没有答复正文露出）；
//   3. 「正文结尾」的轮：前面全进过程组、最后那段正文露出；
//   4. ask 独立成块、且把过程段切断（提问卡不能被折进组里看不到）；
//   5. error 独立成块、且停在原位（失败不能被排版吃掉）。

import { describe, expect, it } from 'vitest';

import { displayOf, runsOf } from '../src/surfaces/shared';
import type { TimelinePart } from '@diy-agent/chat-core';

function text(t: string): TimelinePart {
    return { kind: 'text', text: t };
}
function tool(name: string): TimelinePart {
    return { kind: 'tool', id: `tool-${name}-${Math.random()}`, name, state: 'ok' };
}
function ask(id: string): TimelinePart {
    return { kind: 'ask', request: { askId: id } } as TimelinePart;
}
function err(msg: string): TimelinePart {
    return { kind: 'error', message: msg };
}

describe('displayOf —— 过程折叠 + 答复露出', () => {
    it('纯文本轮不折叠：全部原样露出为 text 块', () => {
        const blocks = displayOf(runsOf([text('第一段'), text('第二段')]));
        // 连续 text 被 runsOf 合成一段
        expect(blocks).toEqual([{ kind: 'text', text: '第一段\n\n第二段' }]);
    });

    it('「说一句 + 跑一个工具」交替：全进一个过程组，只露最后答复', () => {
        const blocks = displayOf(
            runsOf([text('先看看'), tool('bash'), text('再看看'), tool('read'), text('结论来了')]),
        );
        expect(blocks.map((b) => b.kind)).toEqual(['process', 'text']);
        const last = blocks[1];
        expect(last).toEqual({ kind: 'text', text: '结论来了' });
    });

    it('以工具结尾（没有收尾正文）：整段进过程组，无露出正文', () => {
        const blocks = displayOf(runsOf([text('开始'), tool('bash'), tool('read')]));
        expect(blocks.map((b) => b.kind)).toEqual(['process']);
    });

    it('单工具 + 单句正文：一句进过程组、工具进过程组、正文露出', () => {
        const blocks = displayOf(runsOf([text('跑一下'), tool('bash'), text('好了')]));
        expect(blocks.map((b) => b.kind)).toEqual(['process', 'text']);
    });

    it('ask 独立成块、且切断过程段（过程段在它前后各自收口）', () => {
        const blocks = displayOf(runsOf([text('动手前'), tool('bash'), ask('q1'), text('继续'), tool('read')]));
        expect(blocks.map((b) => b.kind)).toEqual(['process', 'ask', 'process']);
    });

    it('压缩结论卡算过程里的一步：折进过程组（不单独成块，2026-12-16）', () => {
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
        // 只剩「过程组 + 答复」：压缩卡在过程组里
        expect(blocks.map((b) => b.kind)).toEqual(['process', 'text']);
        const process = blocks[0];
        if (process?.kind !== 'process') return;
        expect(process.runs.map((r) => r.kind)).toEqual(['text', 'tool', 'compact']);
        // 无工具的纯压缩轮（轮首压缩 + 一句话答复）：也得有过程组，不能把「压缩过」吞掉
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
