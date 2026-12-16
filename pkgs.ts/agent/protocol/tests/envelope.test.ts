// envelope.test.ts —— 事件信封（source / scope / target）的类型与兼容派生。
//
// 锁两件事：
//   1. 新条目自己写了字段 ⇒ 原样返回（派生函数不许覆盖发送方的决定）；
//   2. 老条目没有字段 ⇒ 按**今天的行为**派生 —— 这份表就是把隐式规则显式化，
//      哪天行为要变（比如 interrupted 改 self），必须改这一行并同时改数据，不能只改消费方。

import { describe, expect, it } from 'vitest';

import { eventScopeOf, eventTargetOf, type Item } from '../src/types';

function chat(text: string): Item {
    return {
        id: 'u-1',
        seq: 1,
        turnId: 't1',
        at: 1,
        status: 'done',
        type: 'chat',
        data: { text },
    };
}

function notice(kind: string, botId?: string): Item {
    return {
        id: 'n-1',
        seq: 2,
        turnId: 't1',
        at: 1,
        status: 'done',
        type: 'notice',
        data: { text: '…', kind, ...(botId === undefined ? {} : { botId }) },
    };
}

describe('eventScopeOf', () => {
    it('老条目按今天的行为派生：chat=public、tool=trace、error=ui', () => {
        expect(eventScopeOf(chat('你好'))).toBe('public');
        expect(
            eventScopeOf({
                id: 'tool-1',
                seq: 3,
                turnId: 't1',
                at: 1,
                status: 'done',
                type: 'tool',
                data: { name: 'bash', state: 'ok' },
            }),
        ).toBe('trace');
        expect(
            eventScopeOf({
                id: 'e-1',
                seq: 4,
                turnId: 't1',
                at: 1,
                status: 'done',
                type: 'error',
                data: { message: '失败' },
            }),
        ).toBe('ui');
    });

    it('旧数据里 scope: room（Room → Chat 改名前的落库值）读作 public', () => {
        expect(eventScopeOf({ ...chat('你好'), scope: 'room' as never })).toBe('public');
    });

    it('notice：只有作业收口进「只有它自己」，其余都是「只有人」', () => {
        // 今天真正会 session.post 给某个 bot 的只有 job-done
        expect(eventScopeOf(notice('job-done', 'bot-a'))).toBe('self');
        expect(eventScopeOf(notice('stalled'))).toBe('ui');
        expect(eventScopeOf(notice('interrupted', 'bot-a'))).toBe('ui');
        expect(eventScopeOf(notice('max-tokens'))).toBe('ui');
    });

    it('新条目自己写了 scope ⇒ 原样返回（派生不许覆盖发送方）', () => {
        expect(eventScopeOf({ ...chat('你好'), scope: 'ui' })).toBe('ui');
        expect(eventScopeOf({ ...notice('stalled'), scope: 'self' })).toBe('self');
    });
});

describe('eventTargetOf', () => {
    it('chat：名单为空 = 没 @ 谁，正文当原文留下', () => {
        expect(eventTargetOf(chat('@小满 看下'))).toEqual({ how: 'mention', text: '@小满 看下', recipients: [] });
    });

    it('job-done：定向给它的 owner（今天的行为）', () => {
        expect(eventTargetOf(notice('job-done', 'bot-a'))).toEqual({
            how: 'explicit',
            recipients: ['bot-a'],
            reason: 'owner',
        });
    });

    it('其余条目不叫醒任何人', () => {
        expect(eventTargetOf(notice('stalled'))).toEqual({ how: 'explicit', recipients: [] });
    });

    it('新条目自己写了 target ⇒ 原样返回', () => {
        const target = { how: 'explicit' as const, recipients: ['bot-b'], reason: '订阅' };
        expect(eventTargetOf({ ...chat('…'), target })).toEqual(target);
    });

    it('旧数据：target 里还是 members 键 → eventTargetOf 归一成 recipients（2026-12-16 改名前的落库形状）', () => {
        const legacy = { ...chat('…'), target: { how: 'explicit', members: ['bot-b'], reason: '订阅' } };
        const target = eventTargetOf(legacy as never);
        expect(target.recipients).toEqual(['bot-b']);
        expect(target.how).toBe('explicit');
        expect(target.reason).toBe('订阅');
        // 两键都在时以 recipients 为准
        const both = { ...chat('…'), target: { how: 'explicit', recipients: ['new'], members: ['old'] } };
        expect(eventTargetOf(both as never).recipients).toEqual(['new']);
    });
});
