// resume.ts —— 启动续跑（把未投递消息重投）的**总闸**。
//
// 为什么要有闸（2026-11-29）：lab / test 的数据根经常是**生产库副本**，副本里带着
// `deliveries(state=pending|working)`。以前每个实例一起来就 `recover()`，于是同一件事
// 被两个实例各跑一遍 —— 而且 lab 那边**不知道自己和生产撞了**（各自一份会话副本、
// 各自一套 worktree 认知）。表现是「两个 bot 在动同一个分支」。
//
// 判据与缺省在 `config.ts::resolveResume`：真生产 auto，其余 off；`--resume auto|off` 可覆盖。
// 这里只负责两件小事：**执行**（off 就不点火）与**一行解释**（off 时告诉人怎么开）。
//
// 两者分开的理由：解释是「本实例的策略」，一个进程只说一次；执行可能被调多次
// （入口 listen 之后一次、迁移页迁完 onDone 再一次）。以前合在一起，迁移页那条路会
// 把同一句话打两遍。

import type { Diy2Config } from './config';

/** `off` 时的解释（`auto` 返回 null = 没什么好说的）。入口启动时打一次。 */
export function resumeNotice(config: Diy2Config): string | null {
    if (config.resume !== 'off') return null;
    return '不自动恢复未投递消息（沙箱缺省；要像生产那样续跑加 --resume auto）';
}

/**
 * 按配置决定要不要续跑（不打日志：日志走 `resumeNotice`，一个进程一次）。
 *
 * @param resume 续跑入口（`app.resume`；迁移态还没 app 时调用方传 undefined）
 */
export function resumeIfEnabled(config: Diy2Config, resume: (() => Promise<void>) | undefined): void {
    if (config.resume === 'off' || resume === undefined) return;
    void resume();
}

/**
 * 并发续跑一批房间，**一个卡住不堵后面的**。
 *
 * 为什么不是 `for (const …) await`（2026-12-06 实测）：`recover()` 的 Promise 要到
 * **整轮对话跑完**才 resolve（它 `await post()`，post 等 bot 把这一轮干完）。
 * 串行意味着第一个房间有待投递 → 真跑一轮几分钟 → 后面 12 个房间全排队等。
 * 实测 `fl-01a2457a-room` 重投时卡住，`fl-01a246dc-room` 那条 working 投递
 * 从头到尾没被碰过 —— 队列被前面堵死，永远轮不到。
 *
 * 「串行是为了避免同时向网关发请求导致 429」这条理由仍然成立，但不该用
 * 「一个房间卡住全部」来换 —— 并发度该交给 provider 侧限流。
 *
 * 单个房间抛错只记一行，不影响其余。
 */
export async function recoverAll(
    entries: Iterable<readonly [string, { recover: () => Promise<void> }]>,
    onError: (roomId: string, error: unknown) => void,
): Promise<void> {
    await Promise.all(
        [...entries].map(async ([roomId, actor]) => {
            try {
                await actor.recover();
            } catch (error) {
                onError(roomId, error);
            }
        }),
    );
}
