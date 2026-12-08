// flowStageText.ts —— 阶段「谁在做、要不要等你」的人话（##46 a4，2026-12-07）。
//
// ── 为什么要有它 ──
// 用户报的原话：「review / verify 在界面上看不出是人还是 bot，以为是 bug」。
// 实际原因是 **spec 可以改**（`~/.diy2/flow/specs/<id>/<版本>/spec.yaml`），不同版本的
// `dev-review*` 真的把 review / verify 的 actor 换过 —— 于是「上一轮 review 要我点通过、
// 这一轮 review 自己就跑过去了」看着像 bug，其实是两份定义。
//
// 所以界面上必须**说清这一版到底是谁在做**。话不能写死成「评审等人」（换回 bot 就骗人），
// 只能从 `actor` + `advance` 两个事实派生 —— 这也是它做成纯函数的原因：能单测每一条。
//
// 两个事实各说一件事，别混：
//   · `actor`   谁干活：bot（跑一轮）/ human（人自己看）/ action（人执行一个动作，如开 PR）；
//   · `advance` 要不要人点：auto（干完自己往下走）/ human（停下等人点）。

export type StageActor = 'bot' | 'human' | 'action';
export type StageAdvance = 'auto' | 'human';

export interface StageSemantics {
    /** 谁在做（界面左栏那行加粗的前缀）：「bot 自动」「等你动手」 */
    readonly who: string;
    /** 会不会自己往下走：「干完自己进下一段」「你不点就不动」 */
    readonly advanceText: string;
    /** 一整句（阶段条的 title / 提示行用） */
    readonly sentence: string;
}

/** `actor` + `advance` → 人话。**唯一一处**这么派生（阶段条 / 提示行 / 测试共用）。 */
export function stageSemantics(actor: StageActor, advance: StageAdvance): StageSemantics {
    const who =
        actor === 'bot' ? 'bot 自动' : actor === 'human' ? '等你动手' : '等你执行动作';
    const advanceText =
        advance === 'auto' ? '干完自己进下一段' : '你不点它就不动';
    return { who, advanceText, sentence: `${who} · ${advanceText}` };
}

/**
 * 一句话说清「这一步现在在等什么」—— 只对**当前阶段**用。
 *
 * 与 `stageSemantics` 分开的理由：语义是静态的（对每个阶段都对），而这句话要回答
 * 「我现在该做什么」，所以要看状态（在跑 / 等你 / 失败）。写在一处才不会两处各说一句。
 */
export function stageNowText(input: {
    readonly name: string;
    readonly actor: StageActor;
    readonly advance: StageAdvance;
    /** 当前阶段这一步的最新执行状态（没跑过 = undefined） */
    readonly latestStatus?: string;
    /** 整条 run 的状态 */
    readonly status: string;
}): string {
    const { who, advanceText } = stageSemantics(input.actor, input.advance);
    if (input.status === 'completed') return `「${input.name}」已完成`;
    if (input.status === 'cancelled') return `「${input.name}」已取消`;
    if (input.latestStatus === 'failed') return `「${input.name}」失败了 —— ${who}，${advanceText}`;
    if (input.latestStatus === 'rejected') return `「${input.name}」被打回 —— 处理完才能往下走`;
    if (input.actor !== 'bot') {
        // 人 / 动作阶段：无论 advance 是什么，此刻都停在这里等人
        return `「${input.name}」${who} —— ${input.actor === 'human' ? '看完点「通过并继续」或者打回' : '执行完点「通过并继续」'}`;
    }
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
