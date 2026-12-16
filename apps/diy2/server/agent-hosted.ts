// agent-hosted.ts —— 「这条命令是从 diy2 实例 / agent 工具里长出来的」的标记（#119，2026-12-16）。
//
// 为什么要这个标记：2026-12-16 #108 的 bot 在回合里反复 `diy2 web --restart --detach`
// （为了让刚 build 的 UI 生效）—— 它寄居的正是那个 prod 进程：每次重启掐掉所有页面的
// WS（断连），也把它自己的轮 SIGTERM 掉（回复永远发不出去）。规则
// `rule/dev#instance-lifecycle` 早就写着「生产重启留给用户手动」，但没有机器判据，
// agent 照着 README 的 `diy2 web --restart` 就做了。
//
// 机制：diy2 服务进程一启动就往自己的 env 写 `DIY_AGENT_HOSTED=1`；它的全部子进程
// （bot 的 bash 工具 / 后台 job / 它们再派生的）都继承这个标记。CLI 见到
// 「标记 + 目标是生产根」⇒ 拒绝 `diy2 web` / `diy2 stop`（见 `src/cli/prod-guard.ts`）。
// 人手动在终端敲的 CLI 不是 diy2 的子进程 → 没有标记 → 照常能重启（「留给用户手动」）。
// lab / test 数据根不看标记（agent 自由起停）。
//
// ⚠️ `bin/diy2` 只清 `DIY2_*`（配置面）；这个标记必须活下来 —— 它不是配置，
// 而是「谁在调用我」。

export const AGENT_HOSTED_ENV = 'DIY_AGENT_HOSTED';

/** 入口（server/index.ts / dev.ts）启动时调用：本进程及其子进程都算「从实例里长出来的」。 */
export function markAgentHosted(env: NodeJS.ProcessEnv = process.env): void {
    env[AGENT_HOSTED_ENV] = '1';
}

export function isAgentHosted(env: NodeJS.ProcessEnv = process.env): boolean {
    return env[AGENT_HOSTED_ENV] === '1';
}
