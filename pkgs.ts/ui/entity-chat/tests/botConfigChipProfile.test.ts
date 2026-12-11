// botConfigChipProfile.test.ts —— 底栏模型 chip 改的必须是**本房间 bot 的 profile**。
//
// 2026-12-05 用户报「UI 上改了模型不生效」：当时 chip 按「同类型的第一个 profile」取，
// 而老库里一个类型有多个 profile（任务：任务树与多会话 / 任务助手），第一个不是本房间的
// —— 改完写进了别的 profile，房间的 bot 纹丝不动。这条测试钉住按成员反查。

import { describe, expect, it } from 'vitest';

import type { BotProfile } from '../src/store';
import { middleTruncate, profileOfRoom } from '../src/components/BotConfigChip';
import type { Room } from '../src/model';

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
const roles = [profile('p-other', 'task', 'other/model'), profile('p-room', 'task', 'room/model')];

describe('profileOfRoom', () => {
    it('按成员 profileId 取（实例 id 时代）', () => {
        const room = {
            id: 'r',
            type: 'task',
            data: {},
            members: [{ botId: 'bot-r', profileId: 'p-room' }],
        } satisfies Room;
        expect(profileOfRoom(room, roles)?.id).toBe('p-room');
    });

    it('老库成员只有 profile id 时直接命中', () => {
        const room = {
            id: 'r',
            type: 'task',
            data: {},
            members: [{ botId: 'p-room' }],
        } satisfies Room;
        expect(profileOfRoom(room, roles)?.id).toBe('p-room');
    });

    it('没有成员（无 bot 的容器）才退回类型模板', () => {
        const room = { id: 'r', type: 'task', data: {}, members: [] } satisfies Room;
        expect(profileOfRoom(room, roles)?.id).toBe('p-other');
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
