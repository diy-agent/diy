import { describe, expect, it } from 'vitest';

import { retryTextOf } from '../src/retry';
import type { TimelineEntry } from '../src/timeline';

function entry(kind: TimelineEntry['kind'], key: string, text: string): TimelineEntry {
    return {
        key,
        kind,
        turnId: key,
        parts: text === '' ? [] : [{ kind: 'text', text }],
        streaming: false,
        deliveries: [],
        at: 0,
    };
}

describe('retryTextOf', () => {
    it('取这一轮人说的话（往前最近一条 user）', () => {
        const entries = [entry('user', 'u1', '第一句'), entry('assistant', 'a1', '答'), entry('user', 'u2', '第二句')];
        expect(retryTextOf(entries, 'a1')).toBe('第一句');
    });

    it('只回退到最近一条 user，不跨轮', () => {
        const entries = [
            entry('user', 'u1', '旧的'),
            entry('assistant', 'a1', '答一'),
            entry('user', 'u2', '新的'),
            entry('assistant', 'a2', '答二'),
        ];
        expect(retryTextOf(entries, 'a2')).toBe('新的');
    });

    it('没有前置人话 / 只有附件的那一轮 → undefined（不给点了没反应的按钮）', () => {
        expect(retryTextOf([entry('assistant', 'a1', '答')], 'a1')).toBeUndefined();
        expect(retryTextOf([entry('user', 'u1', ''), entry('assistant', 'a1', '答')], 'a1')).toBeUndefined();
        expect(retryTextOf([], 'a1')).toBeUndefined();
    });
});
