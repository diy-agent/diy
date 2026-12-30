// tools/skills.ts —— 按名字取技能全文（#24 的第二步：索引可寻址之后，取全文也该有稳定入口）
//
// 为什么除了 `location` 还要一个工具：路径会漂 —— worktree 切换、同名技能多层覆盖、`~` 展开，
// 模型照着拼错一个字，`read` 只会回「文件不存在」，它还得自己找一圈。工具保证
// 「名字 → 唯一的那个文件」，并把正文与 location 一起给回去。
//
// `SkillLookup` / `skillLookupOf` 在核心（`@diy-agent/entity-runtime` 的 `skill-lookup`）：
// 那是上下文能力；本文件只负责把它包成模型能调的 `skill` 工具。

import { tool } from 'ai';
import { z } from 'zod';

import type { SkillLookup } from '@diy-agent/agent-tools-contracts';

export function skillTool(lookup: SkillLookup) {
    return tool({
        description:
            '**何时用**：要用某个技能（名字在 `vars.skills` 里）时**先调它**拿 SKILL.md 正文。' +
            '按名字读一个技能的全文（SKILL.md）。上下文 `vars.skills` 里列了有哪些技能、各自干什么' +
            '（技能名即 key）；要用某个技能时**先调这个工具**拿正文，不要自己拼路径。' +
            '名字不存在时返回候选清单。',
        inputSchema: z.object({
            name: z.string().min(1).describe('技能名（`vars.skills` 里列出的那个 name）'),
        }),
        execute: async ({ name }) => {
            const hit = lookup.find(name);
            if (hit === null) {
                return {
                    ok: false as const,
                    error: `没有这个技能：${name}`,
                    candidates: lookup.names().slice(0, 40),
                };
            }
            return { ok: true as const, ...hit };
        },
    });
}
