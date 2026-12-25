import { defineConfig } from 'vitest/config';

// 注意（##453）：各包 package.json 的 main/exports 已指 lib/*.js（Electron 用 Node 直接加载），
// 单测必须解析回 src —— 故 alias 配在**各 project 自己的 config** 里（projects 模式下根
// resolve 不下发）：真源 `pkgs.ts/vitest.alias.ts`，各 project 自己的 config 已接。
export default defineConfig({
  test: {
    projects: [
        'pkgs.ts/core/time',
        'pkgs.ts/core/sqlite',
        'pkgs.ts/core/log',
        'apps/diy2',
        'apps/agent-demo',
        'pkgs.ts/core/rpc',
        'pkgs.ts/core/template',
        'pkgs.ts/agent/protocol',
        'pkgs.ts/agent/agent-protocol',
        'pkgs.ts/agent/agent-store',
        'pkgs.ts/agent/agent-runtime',
        'pkgs.ts/agent/agui-compat',
        'pkgs.ts/agent/agent-client',
        'pkgs.ts/agent/context',
        'pkgs.ts/agent/agents-chain',
        'pkgs.ts/agent/skills',
        'pkgs.ts/core/kb',
        'pkgs.ts/agent/attachment',
        'pkgs.ts/agent/tools',
        'pkgs.ts/ui/chat-core',
        'pkgs.ts/ui/agent-ui',
        'pkgs.ts/ui/agent-ui-shadcn',
        'pkgs.ts/ui/chat-transport-rpc',
        'pkgs.ts/ui/entity-chat',
        'pkgs.ts/agent/entity-runtime',
        'pkgs.ts/agent/subagent',
        'pkgs.ts/agent/delegation',
        'pkgs.ts/agent/flow-loop',
        'pkgs.ts/agent/orchestrator',
        'pkgs.ts/agent/code-runtime',
        'pkgs.ts/model/catalog',
        'pkgs.ts/app/diy',
    ],
    // 少数 project 做真实 IO（diy-rpc 的 transport-raw/http-raw、diy2 的集成测试）；
    // 并发跑时 setTimeout/
    // setImmediate 时序被挤兑会偶发挂起/超时。maxWorkers:1 强制全串行（跨 project
    // 也不并发），保证确定性——实测并发跑偶发 20-26 用例失败，串行稳定全绿。
    maxWorkers: 1,
    fileParallelism: false,
    // 首个失败即停：intent 是大头（串行起真实 Electron），红一条就没必要把剩下的跑完
    bail: 1,
  },
});
