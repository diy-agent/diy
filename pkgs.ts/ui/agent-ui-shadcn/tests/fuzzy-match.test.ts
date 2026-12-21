// fuzzy-match.test.ts —— slash 命令 / 技能补全的模糊匹配（u80）：
// 原样保留「query 是 target 的子序列」；再加拼音（全拼 / 首字母 / 混合）。
import { describe, expect, it } from 'vitest';

import { fuzzyMatch } from '../src/chat-view/fuzzy-match';

describe('fuzzyMatch', () => {
    it('空查询一律命中；普通子序列与原规则一致', () => {
        expect(fuzzyMatch('', 'skill diy-dev')).toBe(true);
        expect(fuzzyMatch('   ', 'skill diy-dev')).toBe(true);
        expect(fuzzyMatch('diydv', 'skill diy-dev')).toBe(true);
        expect(fuzzyMatch('SKILL DEV', 'skill diy-dev')).toBe(true);
        expect(fuzzyMatch('zzz', 'skill diy-dev')).toBe(false);
    });

    it('拼音：全拼 / 首字母 / 混合都能命中中文技能', () => {
        expect(fuzzyMatch('waxuqiu', '挖需求')).toBe(true);
        expect(fuzzyMatch('wxq', '挖需求')).toBe(true);
        expect(fuzzyMatch('waxq', '挖需求')).toBe(true);
        expect(fuzzyMatch('xuqiu', '挖需求')).toBe(true);
        // slash 查询串形如 `skill waxuqiu`（冒号/斜杠被 slashTriggerOf 归一回空格）
        expect(fuzzyMatch('skill waxuqiu', 'skill 挖需求 理解需求与方案')).toBe(true);
        expect(fuzzyMatch('skill wxq', 'skill 挖需求 理解需求与方案')).toBe(true);
        // 不匹配的拼音不该中
        expect(fuzzyMatch('waxuhou', '挖需求')).toBe(false);
    });
});
