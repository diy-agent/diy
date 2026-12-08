// executor.ts —— 阶段的「谁执行」在界面上的**一份**说法（2026-12-08，u211/u212）。
//
// 为什么要单独成文件：工作流页（`FlowPage`）与定义页（`SpecPage`）都要说「这一段谁干」，
// 各写一份就必然漂（本仓已经漂过一次：状态词漂成 `waiting / blocked / paused`，见 flowStatus.ts）。
//
// 判据全是 `executor.type`，**没有 `actor` 这个字了**（那个字段已删）：
//   · bot   —— 机器人干，干完自动进下一段；`data.use` 说清是**哪个 bot**；
//   · human —— 人审批（提交 / 打回），没有可指令的东西；
//   · end   —— 终态：虚拟节点，不建 bot、不执行，只是「走完了」的落点。

/**
 * 阶段执行者的类型**直接复用** `@diy-agent/entity-runtime` 的 `StageExecutor`。
 *
 * 原先这里手写了一份「同一形状」的副本，合并时立刻炸了：两份类型不兼容（TS2345），
 * 而且界面这份把 `data` 写成可选，于是渲染处全要 `?.`。同形状的两份类型就是漂移源 ——
 * 这个仓已经在状态词上漂过一次（`waiting / blocked / paused`），不再重演。
 */
export type { StageExecutor } from '@diy-agent/entity-runtime';
import type { StageExecutor } from '@diy-agent/entity-runtime';

/** 谁执行这句人话（不带 bot id 时的版本：定义页用） */
export const EXECUTOR_TEXT: Record<StageExecutor['type'], string> = {
    bot: 'bot 执行',
    human: '人等确认',
    end: '终点',
};

/**
 * 「谁执行、用哪个 bot」的完整说法 —— 工作流页每个阶段都用它（验收项 a5）。
 *
 * `botId` 给了就把真实 bot 名带上（`run.bots[stageId]`）：界面上「这个阶段派了谁」不该只有一个
 * 类型词，得看得见是**哪个** bot —— 尤其 `use: owner` 时多个阶段共用同一个 bot（工作流助手），
 * 光看「bot 执行」分不出它和「专建一个」的区别。
 */
export function executorLabelOf(executor: StageExecutor, botId?: string, botName?: string): string {
    if (executor.type === 'human') return '人确认（通过 / 打回）';
    if (executor.type === 'end') return '终点（不建 bot、不执行）';
    const use = executor.data.use ?? 'owner';
    const who =
        botId === undefined
            ? use === 'owner'
                ? '工作流助手（owner bot）'
                : '专建 bot'
            : `${botName ?? botId}${use === 'owner' ? '（owner）' : '（专建）'}`;
    return `bot 执行 · ${who}`;
}

/** 阶段条上的一枚角标文本（短，塞得进一个 pill） */
export function executorChipOf(executor: StageExecutor): string {
    if (executor.type === 'human') return '人';
    if (executor.type === 'end') return '终点';
    return executor.data.use === 'new' ? 'bot·专建' : 'bot·owner';
}
