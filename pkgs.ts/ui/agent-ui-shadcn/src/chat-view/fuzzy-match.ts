// fuzzy-match.ts —— 命令 / 技能补全的模糊匹配（子序列 + 拼音）。
//
// 形状照旧是「query 是 target 的子序列」；在此之上补拼音（u80）：
//   · 全拼：`waxuqiu` 命中 `挖需求`
//   · 首字母：`wxq` 命中 `挖需求`
//   · 混合：`waxq` 命中 `挖需求`
// 用 pinyin-pro 的 match（它按目标文本的拼音做同样的子序列匹配，英文部分照常比）。

import { match } from 'pinyin-pro';

function subsequenceMatch(query: string, target: string): boolean {
    let i = 0;
    for (const ch of target) {
        if (ch === query[i]) i += 1;
        if (i === query.length) return true;
    }
    return false;
}

export function fuzzyMatch(query: string, target: string): boolean {
    const q = query.trim().toLowerCase();
    if (q === '') return true;
    if (subsequenceMatch(q, target.toLowerCase())) return true;
    // pinyin-pro 的 match 在没命中时返回 null（类型声明是数组，但运行时是 null）
    return (match(target, q)?.length ?? 0) > 0;
}
