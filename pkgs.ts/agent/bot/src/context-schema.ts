// src/context-schema.ts
// 🎯 bot（轻量 agent）自己的上下文契约 —— 只声明它**真正提供**的那几节。
//
// 为什么在 bot 里而不是 `@diy-agent/context`（2026-12-13，`#18`）：
//   机制包不该知道业务的形状。这份是 **宠物级实现**的契约（diy / cwd / chain / kb / skills
//   五节，见 `chat.ts` 的 providers 列表），谁提供谁声明，改一节不用去动核心。
//
// 与 entity-runtime 的 `globals-schema` 的关系：两份**故意不共用** —— bot 的 chat 是
// 独立的小实现（chain 仍按数组给），把它俩绑成一份会让"哪边该改"重新变模糊。

import { z } from 'zod';

/** AGENTS.md 链的一层（bot 的 chat 实现仍用数组寻址） */
const ChainEntrySchema = z.object({
    path: z.string(),
    scope: z.string(),
    content: z.string(),
});

const SkillItemSchema = z.object({
    name: z.string(),
    desc: z.string(),
});

const KbEntrySchema = z.object({
    path: z.string(),
    desc: z.string(),
    sections: z.number(),
    scope: z.string(),
});

export const BotContextSchema = z.object({
    diy: z.object({ cli: z.string(), home: z.string() }),
    cwd: z.object({
        path: z.string(),
        note: z.string(),
        isFallback: z.boolean(),
        isTaskDir: z.boolean(),
        isAppDir: z.boolean(),
    }),
    chain: z.array(ChainEntrySchema),
    /** 知识库：没有库时整节缺席 */
    kb: z.object({ entries: z.array(KbEntrySchema) }).optional(),
    skills: z.array(SkillItemSchema),
});
