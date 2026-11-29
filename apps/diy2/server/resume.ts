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
