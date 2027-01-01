// fuzzy-match.test.ts —— 技能搜索（u85：Fuse.js 模糊搜索 + pinyin-pro 拼音）。
//
// 判据：slash 输入的文本能正确匹配到 skill —— 精确名排第一、打错字能纠、
// 拼音（全拼 / 首字母 / 混合 / 带空格）能命中、按描述能搜、无关查询不给噪音。
import { describe, expect, it } from 'vitest';

import {
    displayNameRanges,
    pinyinVariantsOf,
    searchSkillHits,
    searchSkills,
    skillQueryOf,
    type MatchRange,
} from '../src/chat-view/fuzzy-match';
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

    it('#312 u5 统一搜索算法：name 命中永远排在 desc 命中前面', () => {
        const withDescHit: ChatSkill[] = [
            { name: 'dev-flow-dev', desc: '正式开发 diy 改动时用', source: 'global', path: '/s/a' },
            { name: 'diy-ship', desc: '要 PR / merge main', source: 'global', path: '/s/b' },
            { name: 'diy-spike', desc: '试探性开发', source: 'global', path: '/s/c' },
        ];
        // 旧 Fuse 单字段会把 dev-flow-dev（只是 desc 里提了 diy）排到 diy-ship（name 命中）前面
        const ranked = names(searchSkills(withDescHit, 'diy'));
        expect(ranked.slice(0, 2).sort()).toEqual(['diy-ship', 'diy-spike']);
        expect(ranked[2]).toBe('dev-flow-dev');
    });
});

const marked = (text: string, ranges: readonly MatchRange[]): string =>
    ranges.map(([start, end]) => text.slice(start, end + 1)).join('|');

describe('searchSkillHits（u87 搜索词高亮）', () => {
    it('名字命中：nameRanges 指向原文里的命中片段', () => {
        const hit = searchSkillHits(skills, 'skill diy spike')[0]!;
        expect(hit.skill.name).toBe('diy-spike');
        expect(marked(hit.skill.name, hit.nameRanges)).toContain('diy');
        expect(marked(hit.skill.name, hit.nameRanges)).toContain('spike');
        expect(hit.descRanges).toEqual([]);
    });

    it('中文名命中：nameRanges 指回中文原字符', () => {
        const hit = searchSkillHits(skills, '挖')[0]!;
        expect(hit.skill.name).toBe('挖需求');
        expect(marked(hit.skill.name, hit.nameRanges)).toContain('挖');
    });

    it('拼音命中：pinyinHit=true，displayNameRanges 整名高亮', () => {
        const hit = searchSkillHits(skills, 'waxuqiu')[0]!;
        expect(hit.skill.name).toBe('挖需求');
        expect(hit.pinyinHit).toBe(true);
        expect(displayNameRanges(hit)).toEqual([[0, 2]]);
    });

    it('描述命中：descRanges 指向 desc 原文', () => {
        const hit = searchSkillHits(skills, '理解需求')[0]!;
        expect(hit.skill.name).toBe('挖需求');
        expect(marked(hit.skill.desc, hit.descRanges)).toContain('理解需求');
    });

    it('空查询：列全部、无高亮区间', () => {
        const hits = searchSkillHits(skills, '');
        expect(hits).toHaveLength(3);
        for (const hit of hits) {
            expect(hit.nameRanges).toEqual([]);
            expect(hit.descRanges).toEqual([]);
            expect(hit.pinyinHit).toBe(false);
        }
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
