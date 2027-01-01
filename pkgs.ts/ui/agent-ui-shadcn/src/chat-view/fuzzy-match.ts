// fuzzy-match.ts —— 技能 / slash 命令补全的搜索（统一搜索算法 + pinyin-pro 拼音）。
//
// 2026-12-22：引入 Fuse.js 做模糊搜索（带分数排序）。
// 2027-01-01（Work #312 u5）：「统一一下搜索算法：优先匹配 name 或 title，然后才是 desc；
// 现在 '/' skill 搜索的匹配有问题」。Fuse 单文本字段把 desc 命中排到了 name 命中的前面
// （`diy` 一搜，描述里提到 diy 的技能排在 `diy-ship` 前面）—— 改走 chat-core 的统一判据
// `matchTriggerFields`（与 `@` / `#` 的候选过滤同一套）：
//   · 主字段（name / 断词 name / 拼音变体）优先，其次才是次字段（desc）；
//   · 档位：整词全等 > 前缀 > 子串 > 拼写容错模糊；
//   · 命中区间仍映射回 name / desc 原文，给 UI 画 <mark> 高亮。
//
// 查询串来自 `slashTriggerOf`：`/skill:diy-spike` → `skill diy spike` —— 这里抹掉开头
// 的 `skill` 命令词再搜（用户敲的是 `/skill:` 命令，不是要搜 "skill" 这个词）。

import { matchTriggerFields, type TriggerSearchField } from '@diy-agent/chat-core';
import { pinyin } from 'pinyin-pro';

import type { ChatSkill } from './shared';

/** 命中字符区间（闭区间，`[start, end]`；指向原文，不是搜索文本） */
export type MatchRange = [start: number, end: number];

/** 一条技能搜索结果：技能 + 命中位置（u87 搜索词高亮用） */
export interface SkillSearchHit {
    skill: ChatSkill;
    /** `skill.name` 里命中的字符 */
    nameRanges: MatchRange[];
    /** `skill.desc` 里命中的字符 */
    descRanges: MatchRange[];
    /** 命中在拼音段（拼不回原字符）→ 整个 name 当命中高亮 */
    pinyinHit: boolean;
}

/**
 * 名字里中文的拼音变体（空格分隔）：全拼 / 首字母 / 带空格的音节 / 各音节「全拼或首字母」的混合。
 *
 * 例：`挖需求` → `waxuqiu wxq wa xu qiu waxq …`（混合只对 2–5 个音节展开）。
 */
export function pinyinVariantsOf(text: string): string {
    const syllables = pinyin(text, { toneType: 'none', type: 'array', nonZh: 'consecutive' })
        .map((part) => part.trim().toLowerCase())
        .filter(Boolean);
    if (syllables.length === 0) return '';
    const full = syllables.join('');
    const initials = syllables.map((part) => part[0] ?? '').join('');
    const spaced = syllables.join(' ');
    const variants = new Set([full, initials, spaced]);
    if (syllables.length >= 2 && syllables.length <= 5) {
        for (let mask = 0; mask < 1 << syllables.length; mask += 1) {
            variants.add(
                syllables.map((part, index) => ((mask >> index) & 1 ? part : (part[0] ?? ''))).join(''),
            );
        }
    }
    return [...variants].join(' ');
}

/** slash 查询串 → 真正喂给搜索的关键词（`/skill:diy-spike` 的 `skill diy spike` → `diy spike`） */
export function skillQueryOf(raw: string): string {
    const query = raw.trim().toLowerCase();
    // `/skill` 还没写完 → 列全部（不是搜 "skill" 这个词）
    if (query === 'skill') return '';
    return query.startsWith('skill ') ? query.slice('skill '.length).trim() : query;
}

/** 一条技能的搜索字段：主字段（name / 断词 name / 拼音变体）优先，desc 其次 */
function skillSearchFields(skill: ChatSkill): TriggerSearchField[] {
    const fields: TriggerSearchField[] = [
        { source: 'name', text: skill.name, role: 'primary' },
        // -/_ 换成空格（与原文等长、索引 1:1，可当 name 的命中）
        { source: 'spaced', text: skill.name.replace(/[-_]/g, ' '), role: 'primary' },
    ];
    const pinyinText = pinyinVariantsOf(skill.name);
    if (pinyinText !== '') fields.push({ source: 'pinyin', text: pinyinText, role: 'primary' });
    if (skill.desc !== '') fields.push({ source: 'desc', text: skill.desc, role: 'secondary' });
    return fields;
}

/** 渲染用：拼音命中拼不回原字符 → 整个 name 高亮 */
export function displayNameRanges(hit: SkillSearchHit): MatchRange[] {
    if (hit.pinyinHit && hit.skill.name.length > 0) {
        return [[0, hit.skill.name.length - 1]];
    }
    return hit.nameRanges;
}

/**
 * 按查询搜技能 + 命中位置（u87）。
 * 空查询 / `/skill` 没写完 = 原样返回全部技能（无高亮）。
 *
 * 排序走统一判据 `matchTriggerFields`（主字段优先于 desc）。
 */
export function searchSkillHits(skills: readonly ChatSkill[], rawQuery: string): SkillSearchHit[] {
    const query = skillQueryOf(rawQuery);
    if (query === '') {
        return skills.map((skill) => ({ skill, nameRanges: [], descRanges: [], pinyinHit: false }));
    }
    const hits: Array<{ hit: SkillSearchHit; score: number; index: number }> = [];
    for (let index = 0; index < skills.length; index += 1) {
        const skill = skills[index]!;
        const match = matchTriggerFields(query, skillSearchFields(skill));
        if (match === undefined) continue;
        const nameRanges: MatchRange[] = [];
        const descRanges: MatchRange[] = [];
        let pinyinHit = false;
        for (const field of match.matches) {
            for (const [start, end] of field.ranges) {
                if (field.source === 'name' || field.source === 'spaced') nameRanges.push([start, end]);
                else if (field.source === 'desc') descRanges.push([start, end]);
                else if (field.source === 'pinyin') pinyinHit = true;
            }
        }
        hits.push({
            hit: { skill, nameRanges, descRanges, pinyinHit },
            score: match.score,
            index,
        });
    }
    hits.sort((left, right) => left.score - right.score || left.index - right.index);
    return hits.map((entry) => entry.hit);
}

/**
 * 按查询搜技能，结果按相关度排序（统一判据：name / 拼音优先，desc 其次）。
 * 空查询 / `/skill` 没写完 = 原样返回全部技能。
 */
export function searchSkills(skills: readonly ChatSkill[], rawQuery: string): ChatSkill[] {
    return searchSkillHits(skills, rawQuery).map((hit) => hit.skill);
}
