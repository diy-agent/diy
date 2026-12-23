// src/cli/prod-guard.ts —— 「禁止 agent 自动重启 / 停止生产实例」的机器判据（#119，2026-12-16）。
//
// 规则在 `rule/dev#instance-lifecycle`：prod（`~/.diy`）不动其数据根、不杀其进程，
// 重启留给用户手动。光有文字不管用 —— 2026-12-16 #108 的 bot 为了让新 build 的 UI 生效，
// 在回合里连着 7 次 `diy2 web --restart --detach`：它寄居的就是那个 prod 进程，重启把
// 页面 WS 掐断，也把它自己的轮 SIGTERM 掉。所以这里把它落成 CLI 侧的拒绝：
//
//   · 调用方是 agent（`isAgentHosted`：从 diy2 实例进程继承来的 `DIY_AGENT_HOSTED` 标记）
//     ＋
//   · 目标是生产根（`isProdHome`：`~/.diy`）
//
// 两条同时成立 ⇒ 抛错，一个进程都不动。人手动在终端敲的 CLI 没有标记 → 照常能重启；
// lab / test 数据根不受限（agent 自由起停）。

import { isAgentHosted } from '@diy-agent/diy2-runtime';

export function assertAgentProdLifecycleAllowed(opts: {
    /** 这条命令要干什么（`web` / `stop` / `migrate-home`），写进报错里给人看 */
    action: 'web' | 'stop' | 'migrate-home';
    /** 这次操作会不会动到生产根（`~/.diy`） */
    touchesProd: boolean;
    env?: NodeJS.ProcessEnv;
}): void {
    if (!opts.touchesProd) return;
    if (!isAgentHosted(opts.env)) return;
    throw new Error(
        `禁止 agent 对生产实例执行 diy ${opts.action}（目标是生产数据根 ~/.diy）。\n` +
            '  生产实例（prod，日常实跑的那份）的重启 / 停止留给用户手动——agent 不许自动重启它：\n' +
            '  重启会掐掉所有页面的 WS 连接，也会 SIGTERM 掉正在跑的本轮（回复永远发不出去）。\n' +
            '  agent 只能起停 lab / test 数据根（用 --home <沙箱数据根>）；要让新产物生效，\n' +
            '  请让用户来执行 `diy web --restart`。\n' +
            '  （判据：DIY_AGENT_HOSTED=1 = 本命令从 diy 实例 / agent 工具里长出来；见 #119）',
    );
}
