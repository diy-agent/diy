// flowStageText.ts —— 阶段「谁在做、要不要等你」的人话（##46 a4，2026-12-07）。
//
// ── 为什么要有它 ──
// 用户报的原话：「review / verify 在界面上看不出是人还是 bot，以为是 bug」。
// 实际原因是 **spec 可以改**（`~/.diy2/flow/specs/<id>/<版本>/spec.yaml`），不同版本的
// `dev-review*` 真的把 review / verify 的执行者换过 —— 于是「上一轮 review 要我点通过、
// 这一轮 review 自己就跑过去了」看着像 bug，其实是两份定义。
//
// 所以界面上必须**说清这一版到底是谁在做**。话不能写死成「评审等人」（换回 bot 就骗人），
// 只能从 `executor` 这一个事实派生 —— 这也是它做成纯函数的原因：能单测每一条。
//
// ── 2026-12-08 改入参：actor + advance → executor ──
// 阶段形状收敛成判别式联合 `executor: { type: 'bot' | 'human' | 'end', data? }`，
// `advance` 这个字段被删掉了（它可由 `type` 完全推导：bot → 自动进下一段，
// 人 / 终点 → 等人点）。所以这里的入参也跟着变成一个 `executor`，不再是两个散字段。

import type { StageExecutor } from '@diy-agent/entity-runtime';

export interface StageSemantics {
    /** 谁在做（界面左栏那行加粗的前缀）：「bot 自动」「等你动手」 */
    readonly who: string;
    /** 会不会自己往下走：「干完自己进下一段」「你不点就不动」 */
    readonly advanceText: string;
    /** 一整句（阶段条的 title / 提示行用） */
    readonly sentence: string;
}

/** `executor` → 人话。**唯一一处**这么派生（阶段条 / 提示行 / 测试共用）。 */
export function stageSemantics(executor: StageExecutor): StageSemantics {
    if (executor.type === 'bot') {
        // `use: new` = 这个节点专建了一个 bot（独立 session，不知道前面节点干了什么）
        const who = executor.data.use === 'new' ? 'bot（专属）' : 'bot 自动';
        const advanceText = '干完自己进下一段';
        return { who, advanceText, sentence: `${who} · ${advanceText}` };
    }
    if (executor.type === 'human') {
        const who = '等你动手';
        const advanceText = '你不点它就不动';
        return { who, advanceText, sentence: `${who} · ${advanceText}` };
    }
    // 终点：虚拟节点，不执行、不建 bot，走到这里就算完成
    return { who: '终点', advanceText: '走到这里就完成', sentence: '终点 · 走到这里就完成' };
}

/**
 * 一句话说清「这一步现在在等什么」—— 只对**当前阶段**用。
 *
 * 与 `stageSemantics` 分开的理由：语义是静态的（对每个阶段都对），而这句话要回答
 * 「我现在该做什么」，所以要看状态（在跑 / 等你 / 失败）。写在一处才不会两处各说一句。
 */
export function stageNowText(input: {
    readonly name: string;
    readonly executor: StageExecutor;
    /** 当前阶段这一步的最新执行状态（没跑过 = undefined） */
    readonly latestStatus?: string;
    /** 整条 run 的状态 */
    readonly status: string;
}): string {
    const { who, advanceText } = stageSemantics(input.executor);
    if (input.status === 'completed') return `「${input.name}」已完成`;
    if (input.status === 'cancelled') return `「${input.name}」已取消`;
    if (input.latestStatus === 'failed') return `「${input.name}」失败了 —— ${who}，${advanceText}`;
    if (input.latestStatus === 'rejected') return `「${input.name}」被打回 —— 处理完才能往下走`;
    if (input.executor.type === 'human') {
        // 人阶段：无论什么时候都停在这里等人
        return `「${input.name}」${who} —— 看完点「通过并继续」或者打回`;
    }
    if (input.executor.type === 'end') return `「${input.name}」${who} —— ${advanceText}`;
    if (input.latestStatus === 'running') return `「${input.name}」${who} 正在做 —— ${advanceText}`;
    if (input.latestStatus === 'passed') return `「${input.name}」已通过，等你点下一步`;
    return `「${input.name}」${who} —— ${advanceText}`;
}

/**
 * 「多久没进展」的人话（界面那句「上次活动 N 分钟前」）。
 *
 * 服务端给的是毫秒数（`snap.activity.idleMs`），这里只负责换成话 —— 数字必须由服务端算，
 * 否则前后端两个时钟各说一套（轮询 3 秒 + 本地时钟偏差，两边会越差越远）。
 *
 * 分档刻意粗：60 秒以下说「不到 1 分钟」（秒级数字在 3 秒一次轮询下只会乱跳），
 * 一天以上说「N 天」。不到 5 秒说「刚刚」—— 那是「就在眼前」，不必给数。
 */
export function relativeTimeText(ms: number): string {
    const safe = Math.max(0, ms);
    if (safe < 5_000) return '刚刚';
    if (safe < 60_000) return '不到 1 分钟';
    const minutes = Math.floor(safe / 60_000);
    if (minutes < 60) return `${String(minutes)} 分钟`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${String(hours)} 小时`;
    return `${String(Math.floor(hours / 24))} 天`;
}
