// fuzzy-match.test.ts —— 技能搜索（u85：Fuse.js 模糊搜索 + pinyin-pro 拼音）。
//
// 判据：slash 输入的文本能正确匹配到 skill —— 精确名排第一、打错字能纠、
// 拼音（全拼 / 首字母 / 混合 / 带空格）能命中、按描述能搜、无关查询不给噪音。
import { describe, expect, it } from 'vitest';

import { pinyinVariantsOf, searchSkills, skillQueryOf } from '../src/chat-view/fuzzy-match';
import type { ChatSkill } from '../src/chat-view/shared';

const craft = (name: string, desc: string): ChatSkill => ({
    name,
    desc,
    source: 'global',
    path: `/skills/${name}/SKILL.md`,
});

const skills: ChatSkill[] = [
    craft('diy-spike', '试探性开发（可选步骤）'),
    craft('diy-ship', '要 PR / merge main / 重启后验证时用'),
    craft('挖需求', '挖需求 / 理解需求 / 定方案时用'),
];
const names = (list: readonly ChatSkill[]): string[] => list.map((item) => item.name);

describe('searchSkills', () => {
    it('空查询 / 未写完的 /skill 列全部', () => {
        expect(names(searchSkills(skills, ''))).toEqual(['diy-spike', 'diy-ship', '挖需求']);
        expect(names(searchSkills(skills, '   '))).toEqual(['diy-spike', 'diy-ship', '挖需求']);
        expect(names(searchSkills(skills, 'skill'))).toEqual(['diy-spike', 'diy-ship', '挖需求']);
    });

    it('/skill:<名> 查询：去掉 skill 命令词，精确名排第一、且不带噪音', () => {
        expect(names(searchSkills(skills, 'skill diy spike'))).toEqual(['diy-spike']);
        expect(names(searchSkills(skills, 'skill diy ship'))[0]).toBe('diy-ship');
        expect(names(searchSkills(skills, 'skill waxuqiu'))[0]).toBe('挖需求');
    });

    it('打错字也能命中（Fuse 模糊匹配）', () => {
        expect(names(searchSkills(skills, 'skill diy spiek'))[0]).toBe('diy-spike');
        expect(names(searchSkills(skills, 'spiek'))[0]).toBe('diy-spike');
        expect(searchSkills(skills, 'zzzz')).toEqual([]);
    });

    it('拼音：全拼 / 首字母 / 混合 / 带空格都能命中中文技能', () => {
        for (const query of ['waxuqiu', 'wxq', 'waxq', 'wa xu qiu', '挖']) {
            expect(names(searchSkills(skills, query))[0]).toBe('挖需求');
        }
    });

    it('按描述也能搜（用户记得的是用途，不是 kebab 名）', () => {
        expect(names(searchSkills(skills, '理解需求'))[0]).toBe('挖需求');
        expect(names(searchSkills(skills, '重启后验证'))[0]).toBe('diy-ship');
    });
});

describe('pinyinVariantsOf / skillQueryOf', () => {
    it('拼音变体包含全拼、首字母、带空格、混合', () => {
        const variants = pinyinVariantsOf('挖需求');
        for (const part of ['waxuqiu', 'wxq', 'wa xu qiu', 'waxq']) expect(variants).toContain(part);
    });

    it('skillQueryOf 去掉开头 skill 命令词并小写化', () => {
        expect(skillQueryOf('Skill  DIY ')).toBe('diy');
        expect(skillQueryOf('skill')).toBe('');
        expect(skillQueryOf('诊断')).toBe('诊断');
    });
});
