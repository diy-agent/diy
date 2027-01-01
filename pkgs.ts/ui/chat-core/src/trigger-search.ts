// trigger-search.ts —— 触发词候选（@ / # / 技能 `/`）统一的搜索与排序算法。
//
// 2027-01-01 用户（Work #312 u5）：「统一一下搜索算法：优先匹配 name 或 title，然后才是 desc；
// 现在 '/' skill 搜索的匹配有问题」。
//
// 三处触发词共用这一份判据（只写一次，别再各写一套）：
//   1. **主字段优先**：name / title / 编号 / 别名先匹配；主字段都匹配不上才轮到次字段（desc）。
//      只命中 desc 的候选永远排在任何主字段命中的候选后面
//      （Fuse 单字段文本会把 desc 命中排到 name 命中前面 —— 用户报的那个「/ 搜索匹配有问题」）。
//   2. **档位**：整词全等（0）> 前缀（1）> 子串（2）> 模糊（3，拼写错误容 1~2 个编辑距离）。
//      次字段档位 +4（4~7），整体排在主字段之后。
//   3. **多词**：每个查询词都得命中（先主字段、没有才次字段）；候选得分 = 最差档位，
//      同档用命中位置 / 词长打破平局；完全同分保持输入顺序（稳定排序）。
//
// 纯函数、无第三方依赖（chat-core 只依赖 protocol）；拼音变体由调用方作为主字段传进来
// （fuzzy-match 用 pinyin-pro 生成，本文件不认识拼音）。

/** 字段角色：primary = 名字 / 标题（优先匹配）；secondary = 描述（其次） */
export type TriggerFieldRole = 'primary' | 'secondary';

/** 一个参与搜索的字段；source 让调用方把命中区间映射回自己的原文（name / title / desc / pinyin…） */
export interface TriggerSearchField {
    readonly text: string;
    readonly source: string;
    readonly role: TriggerFieldRole;
}

/** 一次字段命中：区间是闭区间 [start, end]，指向该字段的 text 原文 */
export interface TriggerFieldMatch {
    readonly source: string;
    readonly ranges: readonly [number, number][];
    /** 该字段匹配档位（主字段 0~3；次字段 4~7） */
    readonly tier: number;
}

/** 一个候选的匹配结果 */
export interface TriggerSearchMatch {
    /** 最差档位（越小越好） */
    readonly tier: number;
    /** 排序分（越小越好） */
    readonly score: number;
    readonly matches: readonly TriggerFieldMatch[];
}

/** 次字段的档位偏移：保证「只命中 desc」一定排在「主字段命中」之后 */
const SECONDARY_OFFSET = 4;

/** 查询串 → 小写查询词：去掉整串开头的一个 @ / #（用户可能连触发符一起敲进来），按空白分词 */
export function triggerQueryTokens(raw: string): string[] {
    const stripped = raw.trim().toLowerCase().replace(/^[@#]/, '');
    if (stripped === '') return [];
    return stripped.split(/\s+/).filter((token) => token !== '');
}

/** 编辑距离（Optimal String Alignment，含相邻换位；拼写纠错用） */
export function editDistance(left: string, right: string): number {
    const a = [...left];
    const b = [...right];
    const rows = a.length + 1;
    const cols = b.length + 1;
    const dp: number[][] = Array.from({ length: rows }, () => Array.from({ length: cols }, () => 0));
    for (let i = 0; i < rows; i += 1) dp[i]![0] = i;
    for (let j = 0; j < cols; j += 1) dp[0]![j] = j;
    for (let i = 1; i < rows; i += 1) {
        for (let j = 1; j < cols; j += 1) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            let best = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + cost);
            if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
                best = Math.min(best, dp[i - 2]![j - 2]! + 1);
            }
            dp[i]![j] = best;
        }
    }
    return dp[a.length]![b.length]!;
}

/** 拼写容错阈值：短词不容错（避免噪音）；4~6 字符容 1 个编辑；更长容 2 个 */
function typoBudget(token: string): number {
    if (token.length <= 3) return 0;
    if (token.length <= 6) return 1;
    return 2;
}

/** 词边界（拉丁 / 数字词）：拼写纠错只对英文单词做，中文按子串匹配 */
const WORD_RE = /[A-Za-z0-9]+/g;

function isAsciiToken(token: string): boolean {
    return /^[a-z0-9]+$/.test(token);
}

interface TokenFieldMatch {
    tier: number;
    /** 用于同档平局的代价：命中位置越靠前 / 词越短越好 */
    cost: number;
    ranges: [number, number][];
}

/** 单个查询词在一个字段里的最佳匹配（不命中返回 undefined） */
function matchTokenInField(token: string, text: string): TokenFieldMatch | undefined {
    if (text === '') return undefined;
    const lower = text.toLowerCase();
    const at = lower.indexOf(token);
    if (at >= 0) {
        if (at === 0 && token.length === lower.length) return { tier: 0, cost: 0, ranges: [[0, lower.length - 1]] };
        if (at === 0) return { tier: 1, cost: 0, ranges: [[0, token.length - 1]] };
        return { tier: 2, cost: Math.min(at, 60), ranges: [[at, at + token.length - 1]] };
    }
    if (!isAsciiToken(token)) return undefined;
    const budget = typoBudget(token);
    if (budget === 0) return undefined;
    let best: TokenFieldMatch | undefined;
    for (const word of lower.matchAll(WORD_RE)) {
        const candidate = word[0];
        if (candidate === undefined) continue;
        const distance = editDistance(token, candidate);
        if (distance > budget) continue;
        const start = word.index ?? 0;
        const entry: TokenFieldMatch = {
            tier: 3,
            cost: distance * 20 + Math.min(start, 60),
            ranges: [[start, start + candidate.length - 1]],
        };
        if (best === undefined || entry.tier < best.tier || (entry.tier === best.tier && entry.cost < best.cost)) {
            best = entry;
        }
    }
    return best;
}

/** 合并重叠 / 相邻区间（渲染高亮不重叠） */
export function mergeTriggerRanges(ranges: readonly [number, number][]): [number, number][] {
    if (ranges.length <= 1) return [...ranges];
    const sorted = [...ranges].sort((left, right) => left[0] - right[0] || left[1] - right[1]);
    const merged: [number, number][] = [[sorted[0]![0], sorted[0]![1]]];
    for (const [start, end] of sorted.slice(1)) {
        const last = merged[merged.length - 1]!;
        if (start <= last[1] + 1) last[1] = Math.max(last[1], end);
        else merged.push([start, end]);
    }
    return merged;
}

/**
 * 拿查询去匹配一组字段（统一的搜索判据）。
 *
 * 空查询返回 `{ tier: 0, score: 0, matches: [] }`（调用方通常直接返回全部候选）。
 * 不命中返回 undefined。
 */
export function matchTriggerFields(
    query: string,
    fields: readonly TriggerSearchField[],
): TriggerSearchMatch | undefined {
    const tokens = triggerQueryTokens(query);
    if (tokens.length === 0) return { tier: 0, score: 0, matches: [] };
    const byField = new Map<number, TriggerFieldMatch>();
    let worstTier = 0;
    let score = 0;
    for (const token of tokens) {
        let best: { fieldIndex: number; field: TriggerSearchField; hit: TokenFieldMatch; tier: number } | undefined;
        for (const role of ['primary', 'secondary'] as const) {
            for (let index = 0; index < fields.length; index += 1) {
                const field = fields[index]!;
                if (field.role !== role) continue;
                const hit = matchTokenInField(token, field.text);
                if (hit === undefined) continue;
                const tier = hit.tier + (role === 'secondary' ? SECONDARY_OFFSET : 0);
                if (
                    best === undefined ||
                    tier < best.tier ||
                    (tier === best.tier && hit.cost < best.hit.cost)
                ) {
                    best = { fieldIndex: index, field, hit, tier };
                }
            }
            if (best !== undefined) break; // 主字段命中就不再看次字段
        }
        if (best === undefined) return undefined;
        worstTier = Math.max(worstTier, best.tier);
        score += best.tier * 1000 + best.hit.cost;
        const existing = byField.get(best.fieldIndex);
        if (existing === undefined) {
            byField.set(best.fieldIndex, {
                source: best.field.source,
                ranges: [...best.hit.ranges],
                tier: best.tier,
            });
        } else {
            byField.set(best.fieldIndex, {
                ...existing,
                ranges: [...existing.ranges, ...best.hit.ranges],
                tier: Math.max(existing.tier, best.tier),
            });
        }
    }
    const matches: TriggerFieldMatch[] = [];
    for (const entry of byField.values()) {
        matches.push({ ...entry, ranges: mergeTriggerRanges(entry.ranges) });
    }
    return { tier: worstTier, score, matches };
}

/** 排序后的命中（稳定：同分按输入顺序） */
export function rankTriggerMatches<T>(
    items: readonly T[],
    query: string,
    fieldsOf: (item: T) => readonly TriggerSearchField[],
): Array<{ item: T; match: TriggerSearchMatch; index: number }> {
    if (triggerQueryTokens(query).length === 0) {
        return items.map((item, index) => ({ item, index, match: { tier: 0, score: 0, matches: [] } }));
    }
    const hits: Array<{ item: T; match: TriggerSearchMatch; index: number }> = [];
    for (let index = 0; index < items.length; index += 1) {
        const item = items[index]!;
        const match = matchTriggerFields(query, fieldsOf(item));
        if (match !== undefined) hits.push({ item, match, index });
    }
    hits.sort((left, right) => left.match.score - right.match.score || left.index - right.index);
    return hits;
}
