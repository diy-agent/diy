// bot-display-name.test.ts —— u71：所有 bot 在对话里显示自己的名字（不再一律「bot」）。
import { describe, expect, it } from 'vitest';

import { botDisplayName } from '../src/timeline';

const bots = {
    'bot-diy': { id: 'bot-diy', name: 'diy', homeChatId: 'proj:diy' },
    'worker-1': { id: 'worker-1', name: 'worker·核对账本', homeChatId: 'sess-1' },
} as never;

describe('botDisplayName', () => {
    it('本房 bot 显示自己的名字（不是「bot」）', () => {
        expect(botDisplayName(bots, 'bot-diy', 'proj:diy')).toBe('diy');
    });

    it('worker 会话显示 worker 名', () => {
        expect(botDisplayName(bots, 'worker-1', 'sess-1')).toBe('worker·核对账本');
    });

    it('未知 bot 退回 fallback / id', () => {
        expect(botDisplayName(bots, 'nope', 'x', '某作者')).toBe('某作者');
        expect(botDisplayName(bots, 'nope', 'x')).toBe('nope');
    });
});
