// loopCommands.ts —— 宿主支持的循环策略（输入框 `/loop:<策略>` slash 补全用）。
//
// 真源在服务端装配的 `loopPolicies`（apps/diy2/server/app.ts；策略本身来自
// @diy-agent/orchestrator 的 devReviewPolicy）。这版只有 `dev-review` 一个，
// UI 先跟这份常亮表；等服务端下发策略清单了（`skills.list` 那样）再改成 RPC 拉。
// 敲 `/loo` 就命中（match 串里有 `loop`，模糊子序列匹配在 Surface 里做）。

export interface LoopCommand {
    /** 策略 id，= 服务端 `/loop:<策略>` 的冒号后那串 */
    readonly policy: string;
    readonly desc: string;
}

export const LOOP_COMMANDS: readonly LoopCommand[] = [
    { policy: 'dev-review', desc: '开发 → 复审（不通过打回）→ 交付（多轮自循环，每轮结束调 loop_report）' },
];

/** 一条循环策略对应的**命令文本**（插进输入框的那串；尾部留空格让人接着写任务） */
export function loopCommand(policy: string): string {
    return `/loop:${policy} `;
}

export interface LoopSlashItem {
    value: string;
    label: string;
    match: string;
    hint: string;
    kind: 'loop';
}

/** 由 slash 查询（`slashTriggerOf(...).query`）算出 loop 候选；匹配规则与技能候选共用同一个 fuzzy */
export function loopSlashItems(slashQuery: string, fuzzy: (query: string, target: string) => boolean): LoopSlashItem[] {
    return LOOP_COMMANDS.map((loop) => ({
        value: loopCommand(loop.policy),
        label: `/loop:${loop.policy}`,
        match: `loop ${loop.policy} ${loop.desc}`,
        hint: loop.desc,
        kind: 'loop' as const,
    })).filter((item) => fuzzy(slashQuery, item.match));
}
