// system-sections.ts —— 系统上下文的**模版节** `guard` 正文 + provider。
//
// 为什么在这包（2026-12-16，u28）：`guard` 与 `shell/guard.ts` 是同一份契约（shell 层拦的是
// 命令文本，拦不住的所有情形靠这一段先说清）。放这里 = 依赖倒置：本包只导出**结构形**的
// provider，context 机制与 entity-runtime 都不认识正文（与 `@diy-agent/skills` 的 provider 同形）。
//
// 原文来自 #73 删掉的 diy-app 模版 `prompts/defaults.ts` 的 `_guard.md`
// （2026-12-16 找回来，按 diy 现状改写：数据根 ~/.diy、不再提 diy-app / Electron）。
//
// 原来的 `rules.md`（对话 ≤5 行 / 汇报骨架 / 工具纪律……）按 2026-12-16 u21 用户裁分流：
// 风格类归用户 `~/AGENTS.md`（已搬），工具纪律已在 `tools:` map / `guard` / kb / skill 里 ——
// diy 不再单独投一节 `rules`（重复文本不投）。
//
// 2026-12-31（Work #325 u1）：**规则类文本不再常驻 system** —— 保命契约全文搬到内置 skill
// `diy-agent-guard/SKILL.md`（随包发布、启动时自动装到 `<diyhome>/.agents/skills/`）；
// 这里只留一句极短引用（告诉模型去哪读全文）。

/** 与 `@diy-agent/context` 的 `ContextProvider` 同形（只声明本包用得到的部分） */
export interface SystemSectionProvider {
    readonly key: 'guard';
    provide(): string;
}

/**
 * 保命契约的**极短引用**（全文在随包内置技能 `diy-agent-guard`，见 Work #325 u1）。
 *
 * 为什么不设 `guard` 节为空：模型得知道有这么一份契约、去哪读（skill 工具按名读全文）。
 */
export const GUARD_SECTION =
    '保命契约（diy 生产实例绝不可杀等）见内置技能 diy-agent-guard：用 skill 工具按名读全文；动进程 / 重启 / 清理前先读它。';

export function guardProvider(): SystemSectionProvider {
    return { key: 'guard', provide: () => GUARD_SECTION };
}
