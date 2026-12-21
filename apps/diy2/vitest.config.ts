import { defineConfig } from 'vitest/config';

// diy2 的单测：只测**纯函数**（配置裁决 / 端口裁决 / 注册表解析）。
// 起真实服务 / 真模型的验证不在这里 —— 那是 `./sha.sh lab` 之后的事（见 tests/README 无，README 有「验证」节）。
//
// 2026-12-14（#73 批 2）：加了 `workspaceAliases`。原先这里不配别名、靠各包 package.json 的
// main 指回 src；而 `@diy-agent/model-runtime` 是新拆出来的**源码包**（像 protocol 一样不构建），
// 于是「按 main 解析」这条路对它也成立 —— 但显式 alias 让「改了源码立刻生效」对全部
// 工作区包都成立，不必逐个依赖 main 写没写对（测试期本来就不该依赖发布元数据）。
import { workspaceAliases } from '../../pkgs.ts/vitest.alias';

export default defineConfig({
    resolve: { alias: [...workspaceAliases] },
    test: {
        include: ['tests/**/*.test.{ts,tsx}'],
        environment: 'node',
    },
});
