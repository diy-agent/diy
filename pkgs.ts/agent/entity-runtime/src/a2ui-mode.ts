// a2ui-mode.ts —— 「专门吐 A2UI」实验模式（仿 a2ui.open.bot 的 composer）。
//
// 为什么要有它：普通房间的 A2UI 只是 tools 里一段可选说明，且 AGENTS.md 的「图表优先」
// 表把「流程 / 分层 / 结构图」明确分给了 mermaid —— 于是问架构时模型规规矩矩画 mermaid。
// a2ui.open.bot 能稳定出 UI，是因为它整条链路只做一件事：router 强制每轮调 UI 工具，
// composer 的系统提示写着「只回一个 a2ui block，不要别的」，并附完整组件表 + 构图规则。
//
// 这里先复现它的提示词侧最小版本，用环境变量切换（不改默认产品行为）：
//   DIY_A2UI_MODE=off（缺省）  原样
//   DIY_A2UI_MODE=hint         只把 system.tools.a2ui 换成 composer 提示
//   DIY_A2UI_MODE=composer|1   换成 composer 提示 + 顶层 context 硬覆盖 mermaid 分派
//
// 组件清单以 pkgs.ts/ui/a2ui（Basic 18 + 富组件）为准，避免提示里写不存在的组件。
//
// 2026-12-31（Work #325 u1）：composer 的长规则文本搬到内置技能 `diy-agent-a2ui-composer/SKILL.md`
// （随包发布、启动时自动装到 `<diyhome>/.agents/skills/`）；system 里只留极短引用。
// 顶层 context 的 A2UI_COMPOSER_SYSTEM_NOTE 是模式情境说明（短），保留在 context 单元。

export type A2uiMode = 'off' | 'hint' | 'composer';

/** 读环境变量；无法识别的值按 off（默认行为不变）。 */
export function a2uiModeFromEnv(env: Record<string, string | undefined> = process.env): A2uiMode {
    const raw = (env['DIY_A2UI_MODE'] ?? '').trim().toLowerCase();
    if (raw === '' || raw === 'off' || raw === '0' || raw === 'false') return 'off';
    if (raw === 'hint') return 'hint';
    if (raw === 'composer' || raw === 'on' || raw === '1' || raw === 'true') return 'composer';
    return 'off';
}

/** 顶层 context：硬覆盖 AGENTS.md 的图表分派（composer 模式才挂）。 */
export const A2UI_COMPOSER_SYSTEM_NOTE = [
    'A2UI 专用模式（仿 a2ui.open.bot 的 composer）：',
    '- 本房间每一轮回答的主体必须是一个 A2UI 围栏（默认 `a2ui-express`；Chart/Sparkline/Heatmap/DataTable/ComparisonTable/Callout/Quote/SegmentedControl/Heading/Caption 等富组件用 `a2ui` JSON 围栏）。',
    '- 最终回复 = 一句结论（≤80 字）+ 恰好一个 A2UI 围栏。禁止只写文字 / 列表 / 表格；禁止 mermaid（除非用户明确要流程图或节点关系图）。',
    '- 需要事实 / 数字时先用工具查（read / bash / diy facts），再把结果画进 UI；不要编造。',
    '- 本条优先于 vars 里 AGENTS.md 的「图表优先」表：架构 / 流程 / 分层 / 计划 / 对比 也做成 A2UI，不要转 mermaid。',
].join('\n');

/**
 * system.tools.a2ui（composer 模式）的极短引用：硬规范全文搬到内置技能 `diy-agent-a2ui-composer/SKILL.md`
 * （Work #325 u1）。这里只告诉模型去哪读全文。
 */
export const A2UI_COMPOSER_HINT =
    '本房间是 A2UI 专用模式（composer，每轮主体是一个 A2UI 围栏、默认 a2ui-express）：' +
    '格式硬要求 / 构图规则 / Express 与 JSON 速查与例子见内置技能 diy-agent-a2ui-composer（skill 工具按名读全文）。';
