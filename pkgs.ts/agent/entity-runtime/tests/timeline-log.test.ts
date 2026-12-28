// timeline-log.test.ts —— 公共层：只追加、只存可见条目、按发言人视角映射成消息。

import { describe, expect, it } from 'vitest';

import { TimelineLog, toMessage } from '@diy-agent/agent/timeline-log';
import type { Author } from '@diy-agent/agent';

const HUMAN: Author = { id: 'human:我', name: '我', color: '#999', role: 'human' };
const BOT_A: Author = { id: 'chat:1', name: 'diy', color: '#111', role: 'bot' };

describe('TimelineLog', () => {
    it('seq 单调递增，since 只取之后的条目', async () => {
        const log = new TimelineLog([]);
        const one = log.append({ kind: 'say', author: HUMAN, text: '麻烦修改 bug' });
        const two = log.append({ kind: 'conclusion', botId: 'chat:1', name: 'diy', text: '已提交' });
        const three = log.append({ kind: 'notice', text: 'a 被唤起' });

        expect([one.seq, two.seq, three.seq]).toEqual([1, 2, 3]);
        expect(log.since(1).map((entry) => entry.seq)).toEqual([2, 3]);
        expect(log.all()).toHaveLength(3);
    });

    it('人话按 user 角色进来，别人的结论带 from（chat 信封）', async () => {
        const log = new TimelineLog([]);
        const say = log.append({ kind: 'say', author: HUMAN, text: '麻烦修改 bug' });
        const other = log.append({ kind: 'conclusion', botId: 'bot:b', name: 'notes', text: '缺锁' });

        // 每条 user 消息都是合法 JSON 信封，发言人写在 chat[].from（不是正文前缀）
        expect(toMessage(say, 'chat:1')).toEqual({
            role: 'user',
            content: JSON.stringify({ chat: [{ from: 'human:我', text: '麻烦修改 bug' }] }),
        });
        expect(toMessage(other, 'chat:1')).toEqual({
            role: 'user',
            content: JSON.stringify({ chat: [{ from: 'agent:notes', text: '缺锁' }] }),
        });
    });

    it('自己的结论不进自己的上下文（已在 assistant 产出里），通知不进上下文', async () => {
        const log = new TimelineLog([]);
        const mine = log.append({ kind: 'conclusion', botId: 'chat:1', name: 'diy', text: '已修复' });
        const notice = log.append({ kind: 'notice', text: 'a 被唤起' });

        expect(toMessage(mine, 'chat:1')).toBeNull();
        expect(toMessage(notice, 'chat:1')).toBeNull();
    });

    it('bot 的发言带 agent:<名>，模型分得出是谁说的', async () => {
        const log = new TimelineLog([]);
        const say = log.append({ kind: 'say', author: BOT_A, text: '我看过了' });
        expect(toMessage(say, 'bot:b')).toEqual({
            role: 'user',
            content: JSON.stringify({ chat: [{ from: 'agent:diy', text: '我看过了' }] }),
        });
    });
});
