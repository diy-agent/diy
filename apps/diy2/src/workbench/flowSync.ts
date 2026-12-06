// flowSync.ts —— 「这条 run 该不该给同步按钮」的判据（2026-12-06，u167）。
//
// 为什么单独成文件：判据原先散在 `FlowPage` 的 JSX 里（`const hasNewer = …` 三条 &&），
// 而它有三个容易错的边角（版本未知 / 读不到最新版 / run 已结束）。写进 JSX 就只能靠
// 「打开浏览器点一遍」验，改一个条件要靠肉眼比对。抽成纯函数之后每条边角都是一个用例。
//
// 语义来自 u167（用户 2026-12-06 裁 manual）：
//   · run 起时拷快照，之后改 spec **不影响**它（快照隔离）；
//   · 要跟上新版本，必须在**这条 run 页上**点「同步到最新版」；
//   · 所以界面只在「确实有新版可同步」时出按钮 —— 平时不出，出了就得点得动。

/** 同步按钮该显示成什么样 */
export type SpecSyncView =
    /** 有更新的一版可同步：出按钮，并告诉人最新版是第几版 */
    | { kind: 'newer'; latest: number }
    /** 已经是最新（或读不到磁盘版本）—— 不出按钮，也不用解释 */
    | { kind: 'up-to-date' }
    /** 这条 run 没记版本（迁移 057 之前的存量）—— 不出按钮，但要说一句为什么 */
    | { kind: 'unknown' }
    /** run 已结束（完成 / 取消）：服务端会拒推送，出按钮等于骗人 */
    | { kind: 'terminal' };

export interface SpecSyncInput {
    /** 快照来自第几版；0 = 不知道 */
    readonly specVersion: number;
    /** 磁盘上这份 spec 的最新版本；0 / undefined = 读不到 */
    readonly latestSpecVersion?: number;
    /** run 状态（只关心终态两种） */
    readonly status: string;
}

/**
 * 判据。顺序有讲究：**先判终态**，否则一条已完成的旧 run 会既显示「有 v4」又点不动。
 */
export function specSyncView(input: SpecSyncInput): SpecSyncView {
    if (input.status === 'completed' || input.status === 'cancelled') return { kind: 'terminal' };
    // 版本未知（存量 run）：说不清「同步到哪」，不显示按钮，只在界面留一句说明
    if (input.specVersion <= 0) return { kind: 'unknown' };
    const latest = input.latestSpecVersion ?? 0;
    /*
     * 用 `>` 而不是 `!==`：理论上不会出现「run 比磁盘最新还新」（磁盘被回滚过一次就可能），
     * 那时提示「有新版」会把人往更旧的版本推。
     */
    if (latest > input.specVersion) return { kind: 'newer', latest };
    return { kind: 'up-to-date' };
}
