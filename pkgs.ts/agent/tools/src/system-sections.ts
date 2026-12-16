// system-sections.ts —— 系统上下文的**模版节** `guard` 正文 + provider。
//
// 为什么在这包（2026-12-16，u28）：`guard` 与 `shell/guard.ts` 是同一份契约（shell 层拦的是
// 命令文本，拦不住的所有情形靠这一段先说清）。放这里 = 依赖倒置：本包只导出**结构形**的
// provider，context 机制与 entity-runtime 都不认识正文（与 `@diy-agent/skills` 的 provider 同形）。
//
// 原文来自 #73 删掉的 diy-app 模版 `prompts/defaults.ts` 的 `_guard.md`
// （2026-12-16 找回来，按 diy2 现状改写：数据根 ~/.diy2、不再提 diy-app / Electron）。
//
// 原来的 `rules.md`（对话 ≤5 行 / 汇报骨架 / 工具纪律……）按 2026-12-16 u21 用户裁分流：
// 风格类归用户 `~/AGENTS.md`（已搬），工具纪律已在 `tools:` map / `guard` / kb / skill 里 ——
// diy2 不再单独投一节 `rules`（重复文本不投）。

/** 与 `@diy-agent/context` 的 `ContextProvider` 同形（只声明本包用得到的部分） */
export interface SystemSectionProvider {
    readonly key: 'guard';
    provide(): string;
}

/** 保命契约（原 _guard.md）：diy2 界面与本地 agent 同机，生产实例绝不可杀 */
export const GUARD_SECTION = [
    'diy2 的界面与服务进程和本地 agent 跑在同一台机器上。生产实例（数据根 ~/.diy2）等于宿主，绝不可杀 —— 杀了就是自杀：界面白屏、进程被 SIGKILL 不留日志。',
    '你自己 agent 起的实例（dev / 测试，数据根指向 worktree 或 /tmp）尽管收 —— 按精确 pid 杀，连它的子进程一起；别的 agent 起的实例不归你动。',
    "判据看数据根（`ps eww -p <pid> | grep -o 'DIY_HOME=[^ ]*'`），别按命令行 / 路径判（同一个 build/lab 既可能是生产也可能是自建）。",
    '禁 pkill -9 -f electron / killall 这类无差别指令（会捎带生产实例）；需重启生产 diy2 时交用户手动操作。',
].join('\n');

export function guardProvider(): SystemSectionProvider {
    return { key: 'guard', provide: () => GUARD_SECTION };
}
