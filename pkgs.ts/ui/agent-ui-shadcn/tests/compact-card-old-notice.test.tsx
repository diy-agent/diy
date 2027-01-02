// compact-card-old-notice.test.tsx —— 压缩卡旧形通知兜底（Work #354 u1）。
//
// 生产库里有 #1454 之前写的 compact-result 通知：data.compact = { kind:'result', dropped, before,
// after, keepTurns, reasonCode, at }（没有 trigger / strategy / origin）。时间线不认它（退回纯文本），
// 压缩卡本身遇缺字段也不崩（不出现 undefined）。

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { CompactResultCard, isCompactionNotice } from '../src/compact-card';
import { agentSnapshotToTimeline } from '../src/chat-view/agent-timeline';

const OLD_NOTICE = {
    kind: 'result',
    dropped: 3,
    before: { entries: 8, chars: 9000 },
    after: { entries: 5, chars: 6000 },
    keepTurns: 2,
    auto: true,
    reasonCode: 'context-watermark',
    at: 12,
};

const NEW_NOTICE = {
    kind: 'compaction',
    origin: 'manual',
    trigger: { kind: 'manual', label: '手动压缩' },
    strategy: 'recall',
    keepTurns: 2,
    dropped: 1,
    before: { entries: 6, chars: 4000 },
    after: { entries: 5, chars: 3000 },
    at: 2,
};

describe('压缩卡旧形兜底（#1454 之前 compact-result 无 trigger）', () => {
    it('isCompactionNotice：只认新形 kind:compaction + trigger.label', () => {
        expect(isCompactionNotice(OLD_NOTICE)).toBe(false);
        expect(isCompactionNotice(NEW_NOTICE)).toBe(true);
        expect(isCompactionNotice({ kind: 'compaction' })).toBe(false);
        expect(isCompactionNotice(null)).toBe(false);
    });

    it('旧形 / 缺字段 notice 也渲染不崩：不出现 undefined，用 reasonCode 兜底', () => {
        const html = renderToStaticMarkup(<CompactResultCard notice={OLD_NOTICE as never} />);
        expect(html).toContain('压缩完成');
        expect(html).toContain('context-watermark');
        expect(html).not.toContain('undefined');
    });

    it('agent-timeline：旧形 notice 退回纯文本（不带 compact）；新形才带', () => {
        const entries = agentSnapshotToTimeline({
            items: [
                { id: 'n1', at: 1, type: 'notice', text: '压缩完成', data: { turnId: 't1', compact: OLD_NOTICE } },
                { id: 'n2', at: 2, type: 'notice', text: '压缩完成', data: { turnId: 't2', compact: NEW_NOTICE } },
            ],
        });
        const old = entries.find((entry) => entry.key === 'n1');
        expect(old?.compact).toBeUndefined();
        expect(old?.parts).toEqual([{ kind: 'text', text: '压缩完成' }]);
        expect(entries.find((entry) => entry.key === 'n2')?.compact?.trigger.label).toBe('手动压缩');
    });
});
