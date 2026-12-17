// workModes.ts —— 输入框的「工作方式」：给消息附一份工作规范（持续工作 / step_next 循环）。
//
// 为什么在 UI 拼文本而不是加协议字段（2026-12-17 第一版）：
//   · 它只是**一段给模型读的规范**，与用户原话一起作为同一条人话发出去 —— 后端 / 协议 /
//     落库全都不动，选错方式、切回普通对话都没有任何副作用；
//   · 想换别的规范就加一条表项（`id` / 标题 / 一句话说明 / `instruction`）。
// 代价：用户气泡里也能看见这段规范（它就是发出去的正文），第一版接受。

export interface WorkMode {
    readonly id: string;
    /** 底栏 chip 上显示的名字 */
    readonly label: string;
    /** 菜单里的一行说明「这种工作方式是什么样的」 */
    readonly summary: string;
    /** 随消息附上的工作规范；缺省 = 普通对话，不加任何东西 */
    readonly instruction?: string;
}

export const WORK_MODES: readonly WorkMode[] = [
    {
        id: 'normal',
        label: '普通对话',
        summary: '照常对话；这一轮答完就等你接下句',
    },
    {
        id: 'dev-review',
        label: 'Agent 开发 / 自我复审',
        summary: '开发 → 自我复审 → 交付，每轮一步、做完自己安排下一轮',
        instruction: [
            '【工作方式：Agent 开发 / 自我复审】',
            '按这个规范分轮做，每次只做当前一步：',
            '1. 开发：按上面的用户要求实现。',
            '2. 自我复审：检查刚做的开发成果（读 diff、跑测试），找出 bug 与遗漏并修复；问题大就退回开发。',
            '3. 交付：复审没问题后创建 PR 或合并；有遗留问题回到上一步。',
            '每做完一步、整个要求还没完成时，调用 step_next 工具（instruction 写清下一轮具体要做什么），',
            '它会结束本轮并再激活你继续下一轮（同一个会话，上下文都在）。',
            '全部完成就直接汇报，不要再调用 step_next；需要用户决定时用 ask。',
        ].join('\n'),
    },
];

/** 按 id 取一种；未知 id 退回普通对话（不抛错：UI 状态可能是旧的） */
export function workModeOf(id: string): WorkMode {
    return WORK_MODES.find((mode) => mode.id === id) ?? WORK_MODES[0]!;
}

/**
 * 发送时的正文：有工作规范就把它接在**用户原文后面**（原文在前，人先读得懂自己说了什么）。
 * 普通对话原样返回（不动一个字节）。
 */
export function withWorkMode(mode: WorkMode, text: string): string {
    if (mode.instruction === undefined) return text;
    return `${text}\n\n${mode.instruction}`;
}
