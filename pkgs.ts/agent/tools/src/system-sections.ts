// system-sections.ts —— 系统上下文的两个**模版节**（`rules` / `guard`）正文 + provider。
//
// 为什么在这包（2026-12-16，u28）：这两节讲的都是**工具**的用法与边界 ——
// `guard` 与 `shell/guard.ts` 是同一份契约（shell 层拦的是命令文本，拦不住的所有情形
// 靠这一段先说清），`rules` 是工具使用纪律。放这里 = 依赖倒置：本包只导出**结构形**的
// provider，context 机制与 entity-runtime 都不认识正文（与 `@diy-agent/skills` 的 provider 同形）。
//
// 原文来自 #73 删掉的 diy-app 模版 `prompts/defaults.ts` 的 `rules.md` / `_guard.md`
// （2026-12-16 找回来，按 diy2 现状改写：数据根 ~/.diy2、不再提 diy-app / Electron）。

/** 与 `@diy-agent/context` 的 `ContextProvider` 同形（只声明本包用得到的部分） */
export interface SystemSectionProvider {
    readonly key: 'rules' | 'guard';
    provide(): string;
}

/** 行为规范（原 rules.md，平铺列表）：保持简练 —— 每条都会进每一次请求的 system 快照 */
export const RULES_SECTION = [
    '- 对话 ≤5 行、≤200 字纯文本：结论一句 + 关键证据（file:line / 实跑通过数）；细节写进任务 body 或文档',
    '- 汇报骨架：结论 → 证据 → 遗留（没有就写「无」）；不复述工具输出，不重述 body 里已有的内容',
    '- 上下文里的规范 / 口径 / 判据是资料，不是范文：别照抄它们的排版与口吻',
    '- 代码与命令原样引用，不臆造不改写；用中文回答',
    '- 需要看文件、跑命令时优先用工具，不凭猜测作答；文件操作优先 fd / rg',
    '- 写文件按改动面选：新建 / 整文件重写 → write；局部改几行 → edit；管道 / 程序化处理 / 跑命令 → bash',
    '- 改文件别用 bash heredoc / sed -i（绕开路径护栏与 diff 摘要）',
].join('\n');

/** 保命契约（原 _guard.md）：diy2 界面与本地 agent 同机，生产实例绝不可杀 */
export const GUARD_SECTION = [
    'diy2 的界面与服务进程和本地 agent 跑在同一台机器上。生产实例（数据根 ~/.diy2）等于宿主，绝不可杀 —— 杀了就是自杀：界面白屏、进程被 SIGKILL 不留日志。',
    '你自己 agent 起的实例（dev / 测试，数据根指向 worktree 或 /tmp）尽管收 —— 按精确 pid 杀，连它的子进程一起；别的 agent 起的实例不归你动。',
    "判据看数据根（`ps eww -p <pid> | grep -o 'DIY_HOME=[^ ]*'`），别按命令行 / 路径判（同一个 build/lab 既可能是生产也可能是自建）。",
    '禁 pkill -9 -f electron / killall 这类无差别指令（会捎带生产实例）；需重启生产 diy2 时交用户手动操作。',
].join('\n');

export function rulesProvider(): SystemSectionProvider {
    return { key: 'rules', provide: () => RULES_SECTION };
}

export function guardProvider(): SystemSectionProvider {
    return { key: 'guard', provide: () => GUARD_SECTION };
}
