import { defineConfig } from 'vitest/config';

// workspace 能力包在测试期指回 src（包 main 指 dist/*.js：运行读 dist、单测读 src）。
// 本包 src/placement.ts 用了 `@diy-agent/os`（windowPlacement 能力位），
// 不 alias 的话单测会去解析未构建的 dist → 加载期失败。
import { workspaceAliases } from '../../vitest.alias';

export default defineConfig({
    resolve: { alias: [...workspaceAliases] },
    test: {
        include: ['tests/**/*.test.ts'],
        environment: 'node',
        bail: 1,
    },
});
