// fuzzy-match.ts —— 技能 / slash 命令补全的搜索（Fuse.js 模糊搜索 + pinyin-pro 拼音）。
//
// 2026-12-22 用户：「现在输入的文本无法正确匹配到 skill，估计是匹配算法的问题，
// 换一个成熟、厉害的搜索 lib」。原实现是「query 是 target 的子序列」的纯布尔判定：
//   · 没有相关度排序（`/skill:diy` 一口气全中、谁在前全看清单顺序，`diy-spike` 不排第一）；
//   · 没有纠错（打错一个字母就 0 命中）；
//   · 子序列太松（几乎什么都中），噪音大。
// 换成 Fuse.js（成熟的模糊搜索库，带分数排序）：
//   · 每个技能建一条搜索文本：名字 + 名字（-/_ 换成空格）+ 拼音变体 + 描述；
//   · 拼音变体用 pinyin-pro：全拼 / 首字母 / 带空格 / 音节混合（waxq 这种）；
//   · 命中按 Fuse 分数排序，分数太差的裁掉。
//
// 查询串来自 `slashTriggerOf`：`/skill:diy-spike` → `skill diy spike` —— 这里抹掉开头
// 的 `skill` 命令词再搜（用户敲的是 `/skill:` 命令，不是要搜 "skill" 这个词）。

import Fuse from 'fuse.js';
import { pinyin } from 'pinyin-pro';

import type { ChatSkill } from './shared';

/** Fuse 分数超过这个就当噪音丢（0 = 完美命中；实测 typo 约 0.5、无关项 ≥ 0.7） */
const SCORE_CUTOFF = 0.6;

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
            variants.add(syllables.map((part, index) => ((mask >> index) & 1 ? part : (part[0] ?? ''))).join(''));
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

interface SkillDoc {
    skill: ChatSkill;
    text: string;
}

const fuseCache = new WeakMap<readonly ChatSkill[], Fuse<SkillDoc>>();

function docOf(skill: ChatSkill): SkillDoc {
    return {
        skill,
        // 名字摆三次不同形态（原样 / -_ 断词 / 拼音）+ 描述；Fuse 只搜这一个 text 字段
        // （多字段会因「其他字段没命中」拉高分数，实测单字段排序最干净）
        text: [
            skill.name,
            skill.name.replace(/[-_]/g, ' '),
            pinyinVariantsOf(skill.name),
            skill.desc,
        ]
            .filter((part) => part !== '')
            .join(' '),
    };
}

function fuseOf(skills: readonly ChatSkill[]): Fuse<SkillDoc> {
    const cached = fuseCache.get(skills);
    if (cached !== undefined) return cached;
    const fuse = new Fuse(skills.map(docOf), {
        includeScore: true,
        ignoreLocation: true,
        threshold: 0.5,
        minMatchCharLength: 1,
        keys: ['text'],
    });
    fuseCache.set(skills, fuse);
    return fuse;
}

/**
 * 按查询搜技能，结果按相关度排序（Fuse 分数）。
 * 空查询 / `/skill` 没写完 = 原样返回全部技能。
 */
export function searchSkills(skills: readonly ChatSkill[], rawQuery: string): ChatSkill[] {
    const query = skillQueryOf(rawQuery);
    if (query === '') return [...skills];
    return fuseOf(skills)
        .search(query)
        .filter((hit) => (hit.score ?? 1) <= SCORE_CUTOFF)
        .map((hit) => hit.item.skill);
}
