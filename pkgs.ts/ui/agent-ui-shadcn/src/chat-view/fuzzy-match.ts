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
//
// 2026-12-22 用户：「增加词汇查询高亮」—— Fuse `includeMatches` 拿命中字符区间，
// 映射回 `name` / `desc` 原文（text 是拼接的，得记每段偏移），给 UI 画 <mark>。

import Fuse from 'fuse.js';
import { pinyin } from 'pinyin-pro';

import type { ChatSkill } from './shared';

/** Fuse 分数超过这个就当噪音丢（0 = 完美命中；实测 typo 约 0.5、无关项 ≥ 0.7） */
const SCORE_CUTOFF = 0.6;

/** 命中字符区间（闭区间，`[start, end]`，与 Fuse indices 同形；指向原文，不是搜索文本） */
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

/** 搜索文本里一段原文的偏移（闭区间） */
type Span = [start: number, end: number] | null;

interface SkillDoc {
    skill: ChatSkill;
    text: string;
    /** `name` 原样段 */
    nameSpan: Span;
    /** `name` 把 -/_ 换空格那段（与原文等长、索引 1:1，可当 name 的命中） */
    spacedNameSpan: Span;
    /** 拼音段（命中只标 pinyinHit，不映射字符） */
    pinyinSpan: Span;
    descSpan: Span;
}

const fuseCache = new WeakMap<readonly ChatSkill[], Fuse<SkillDoc>>();

function docOf(skill: ChatSkill): SkillDoc {
    let text = '';
    const append = (part: string): Span => {
        if (part === '') return null;
        if (text !== '') text += ' ';
        const start = text.length;
        text += part;
        return [start, text.length - 1];
    };
    // 名字摆两次不同形态（原样 / -_ 断词）+ 拼音 + 描述；Fuse 只搜这一个 text 字段
    // （多字段会因「其他字段没命中」拉高分数，实测单字段排序最干净）
    const nameSpan = append(skill.name);
    const spacedNameSpan = append(skill.name.replace(/[-_]/g, ' '));
    const pinyinSpan = append(pinyinVariantsOf(skill.name));
    const descSpan = append(skill.desc);
    return { skill, text, nameSpan, spacedNameSpan, pinyinSpan, descSpan };
}

function fuseOf(skills: readonly ChatSkill[]): Fuse<SkillDoc> {
    const cached = fuseCache.get(skills);
    if (cached !== undefined) return cached;
    const fuse = new Fuse(skills.map(docOf), {
        includeScore: true,
        includeMatches: true,
        ignoreLocation: true,
        threshold: 0.5,
        minMatchCharLength: 1,
        keys: ['text'],
    });
    fuseCache.set(skills, fuse);
    return fuse;
}

/** 把 [start,end]（doc.text 索引）与某个段的偏移求交，映射回该段原文索引 */
function clipToSpan(start: number, end: number, span: Span): MatchRange | null {
    if (span === null) return null;
    const [spanStart, spanEnd] = span;
    const from = Math.max(start, spanStart);
    const to = Math.min(end, spanEnd);
    if (from > to) return null;
    return [from - spanStart, to - spanStart];
}

/** 渲染用：拼音命中拼不回原字符 → 整个 name 高亮 */
export function displayNameRanges(hit: SkillSearchHit): MatchRange[] {
    if (hit.pinyinHit && hit.skill.name.length > 0) {
        return [[0, hit.skill.name.length - 1]];
    }
    return hit.nameRanges;
}

/** 合并重叠 / 相邻区间（渲染不重叠） */
function mergeRanges(ranges: MatchRange[]): MatchRange[] {
    if (ranges.length <= 1) return ranges;
    const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const merged: MatchRange[] = [[sorted[0]![0], sorted[0]![1]]];
    for (const [start, end] of sorted.slice(1)) {
        const last = merged[merged.length - 1]!;
        if (start <= last[1] + 1) last[1] = Math.max(last[1], end);
        else merged.push([start, end]);
    }
    return merged;
}

/**
 * 按查询搜技能 + 命中位置（u87）。
 * 空查询 / `/skill` 没写完 = 原样返回全部技能（无高亮）。
 */
export function searchSkillHits(
    skills: readonly ChatSkill[],
    rawQuery: string,
): SkillSearchHit[] {
    const query = skillQueryOf(rawQuery);
    if (query === '') {
        return skills.map((skill) => ({ skill, nameRanges: [], descRanges: [], pinyinHit: false }));
    }
    const hits: SkillSearchHit[] = [];
    for (const hit of fuseOf(skills).search(query)) {
        if ((hit.score ?? 1) > SCORE_CUTOFF) continue;
        const doc = hit.item;
        const nameRanges: MatchRange[] = [];
        const descRanges: MatchRange[] = [];
        let pinyinHit = false;
        for (const match of hit.matches ?? []) {
            if (match.key !== 'text') continue;
            for (const [start, end] of match.indices) {
                const name = clipToSpan(start, end, doc.nameSpan);
                if (name !== null) nameRanges.push(name);
                const spaced = clipToSpan(start, end, doc.spacedNameSpan);
                if (spaced !== null) nameRanges.push(spaced);
                if (clipToSpan(start, end, doc.pinyinSpan) !== null) pinyinHit = true;
                const desc = clipToSpan(start, end, doc.descSpan);
                if (desc !== null) descRanges.push(desc);
            }
        }
        hits.push({
            skill: doc.skill,
            nameRanges: mergeRanges(nameRanges),
            descRanges: mergeRanges(descRanges),
            pinyinHit,
        });
    }
    return hits;
}

/**
 * 按查询搜技能，结果按相关度排序（Fuse 分数）。
 * 空查询 / `/skill` 没写完 = 原样返回全部技能。
 */
export function searchSkills(skills: readonly ChatSkill[], rawQuery: string): ChatSkill[] {
    return searchSkillHits(skills, rawQuery).map((hit) => hit.skill);
}
