// botConfigChipProfile.test.ts —— 底栏模型 chip 改的必须是**本房间 bot 的 profile**。
//
// 2026-12-05 用户报「UI 上改了模型不生效」：当时 chip 按「同类型的第一个 profile」取，
// 而老库里一个类型有多个 profile（任务：任务树与多会话 / 任务助手），第一个不是本房间的
// —— 改完写进了别的 profile，房间的 bot 纹丝不动。这条测试钉住按成员反查。

import { describe, expect, it } from 'vitest';

import type { BotProfile } from '../src/store';
import { middleTruncate, profileOfChat } from '../src/components/BotConfigChip';
import type { Chat } from '../src/model';

function profile(id: string, type: string, modelKey: string): BotProfile {
    return {
        id,
        type,
        name: id,
        color: '#7cc4ff',
        instructions: '',
        modelKey,
        reasoningEffort: null,
        createdAt: 0,
        updatedAt: 0,
    };
}

// 老库顺序：同类型的第一个不是本房间用的那个
const roles = [profile('p-other', 'task', 'other/model'), profile('p-chat', 'task', 'chat/model')];

describe('profileOfChat', () => {
    // 2026-12-14（#73）：成员表删了，一房一 bot —— 直接按 `botId` 取它的 profile。
    // （原先两条按成员反查的用例随「成员」概念一起退役：老库里 botId 就是 profile id，
    //   那条路径现在与下一条等价。）
    it('按 botId 取（容器那个 bot 的 profile）', () => {
        const chat = { id: 'r', type: 'task', botId: 'p-chat' } satisfies Chat;
        expect(profileOfChat(chat, roles)?.id).toBe('p-chat');
    });

    it('没有 bot（空 botId）才退回类型模板', () => {
        const chat = { id: 'r', type: 'task', botId: '' } satisfies Chat;
        expect(profileOfChat(chat, roles)?.id).toBe('p-other');
    });
});

describe('middleTruncate（模型名首尾保留）', () => {
    it('不超长时原样返回', () => {
        expect(middleTruncate('m', 32)).toBe('m');
    });

    it('超长时中间省略：账号（左）与模型名（右）都还在', () => {
        const key = 'gh@commandcode/deepseek/deepseek-v4.1-flash';
        const shown = middleTruncate(key, 24);
        expect(shown.length).toBeLessThanOrEqual(24);
        expect(shown.startsWith('gh@command')).toBe(true);
        expect(shown.endsWith('v4.1-flash')).toBe(true);
        expect(shown).toContain('…');
    });

    it('截出来正好 max 个字符（不因省略号多一个）', () => {
        expect(middleTruncate('abcdefghijklmnopqrstuvwxyz', 10)).toHaveLength(10);
    });
});
