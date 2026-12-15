// 技能查找（skillLookupOf）：模型按名字取技能全文的实现。
//
// 为什么在核心：`BotRuntimeDeps` 装配工具时要造 `SkillLookup`（`skills` 选项），
// 而「技能从哪来 / 怎么读」是上下文能力的一部分（与 `system-context` 的 skills 节同源）——
// 工具包（`chat-tools/skills.ts`）只负责把它包成模型能调的 `skill` 工具。

import { readFileSync } from 'node:fs';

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
