// event-kinds.test.ts —— 事件类型的登记表（2026-12-10，u235 步 E-2）。
//
// 判据（用户 2026-12-10）：「**有读端才许落**」—— 会话里要看见的才是事件。
// 一个 kind 进事件流就得有人读它；没人读的只是历史噪声，而且会让「事件流到底是几张账」
// 这件事一天比一天模糊。所以这里钉两件事：登记表里每条都写了读端；代码当前能产出的 kind
// 全部登记过（多加一个 kind 忘了登记，这条就红）。

import { describe, expect, it, vi } from 'vitest';

import { EVENT_KINDS, isKnownEventKind, unknownKindsOf } from '../src/event-kinds';
import { TEST_PROJECT_ID, openTestStore } from './test-store';

/** 代码当前能产出的全部 kind（改生产者就改这里 —— 它是这份清单的第二份，故意如此） */
const PRODUCED: readonly string[] = [
    'delivery.failed',
    'delivery.cancelled',
    'ask.asked',
    'ask.answered',
    'ask.cancelled',
    'task.unit.added',
    'task.unit.updated',
    'task.unit.dropped',
    'task.journal',
    'project.journal',
    'workflow.journal',
];

describe('事件类型登记表', () => {
    it('每条都写了「谁读它」—— 写不出读端就不该登记，也不该落', () => {
        for (const [kind, reader] of Object.entries(EVENT_KINDS)) {
            expect(reader.trim(), `${kind} 的读端是空的`).not.toBe('');
        }
    });

    it('代码能产出的 kind 全部登记过（多一个没登记的会在这里红）', () => {
        expect(unknownKindsOf(PRODUCED)).toEqual([]);
    });

    it('投递只有异常终态在名单里（queued / working / delivered 不是事件）', () => {
        expect(isKnownEventKind('delivery.failed')).toBe(true);
        expect(isKnownEventKind('delivery.cancelled')).toBe(true);
        for (const kind of ['delivery.queued', 'delivery.working', 'delivery.delivered']) {
            expect(isKnownEventKind(kind), `${kind} 不该是已登记事件`).toBe(false);
        }
    });
});

describe('未登记 kind：照写，但念一句', () => {
    it('写进事件流的同时 warn 一次（同一 kind 只念一次）', () => {
        const store = openTestStore(':memory:');
        store.saveProject({ id: 'proj:x', name: 'x', workspace: null });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            store.appendEvent({ event: 'foo.bar', subject: TEST_PROJECT_ID });
            store.appendEvent({ event: 'foo.bar', subject: TEST_PROJECT_ID });
            const told = warn.mock.calls.filter((call) => String(call[0]).includes('未登记的事件类型'));
            expect(told).toHaveLength(1);
            expect(String(told[0]?.[0])).toContain('foo.bar');
        } finally {
            warn.mockRestore();
        }
        // 守卫不吃数据：事件照写
        expect(store.eventsOf(TEST_PROJECT_ID).map((row) => row.event)).toContain('foo.bar');
    });

    it('已登记的 kind 不吭声', () => {
        const store = openTestStore(':memory:');
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            store.appendEvent({ event: 'task.unit.added', subject: TEST_PROJECT_ID });
            expect(warn.mock.calls.filter((call) => String(call[0]).includes('未登记'))).toHaveLength(0);
        } finally {
            warn.mockRestore();
        }
    });
});
