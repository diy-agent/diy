// tools/skills.ts —— 按名字取技能全文（#24 的第二步：索引可寻址之后，取全文也该有稳定入口）
//
// 为什么除了 `location` 还要一个工具：路径会漂 —— worktree 切换、三源同名、`~` 展开，
// 模型照着拼错一个字，`read` 只会回「文件不存在」，它还得自己找一圈。工具保证
// 「名字 → 唯一的那个文件」，并把正文与 location 一起给回去。

import { readFileSync } from 'node:fs';

import { tool } from 'ai';
import { z } from 'zod';

import { readBody, type SkillCatalog } from '@diy-agent/skills';

export interface SkillHit {
    readonly name: string;
    readonly desc: string;
    readonly location: string;
    readonly content: string;
}

export interface SkillLookup {
    /** 没这个技能返回 null（调用方给候选清单） */
    find(name: string): SkillHit | null;
    names(): readonly string[];
}

/** 用现成的 catalog 造查找器（三源 + 同名优先级去重已在 catalog 里） */
export function skillLookupOf(catalog: SkillCatalog): SkillLookup {
    /** 只算「模型能调」的那些（`disable-model-invocation: true` 一律排除，#26） */
    const visible = () => catalog.list().filter((row) => row.invocation.modelInvocable);
    return {
        find(name) {
            // 走 30s 缓存 + 脏标记；`refresh()` 会强制全量扫盘（工具每次调用都扫不划算）
            const item = visible().find((row) => row.name === name);
            if (item === undefined) return null;
            try {
                return {
                    name: item.name,
                    desc: item.desc,
                    location: item.path,
                    content: readBody(readFileSync(item.path, 'utf8')),
                };
            } catch (cause) {
                return {
                    name: item.name,
                    desc: item.desc,
                    location: item.path,
                    content: `（技能文件读不了：${item.path} —— ${cause instanceof Error ? cause.message : String(cause)}）`,
                };
            }
        },
        names: () => visible().map((row) => row.name),
    };
}

export function skillTool(lookup: SkillLookup) {
    return tool({
        description:
            '按名字读一个技能的全文（SKILL.md）。上下文 `vars.skills` 里列了有哪些技能、各自干什么、' +
            '以及 location（文件路径）；要用某个技能时**先调这个工具**拿正文，不要自己拼路径。' +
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
