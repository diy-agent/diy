import { defineConfig } from 'vitest/config';

import { workspaceAliases } from '../../vitest.alias';

export default defineConfig({
    // 单测要把 workspace 能力包解析回 src（见 `../../vitest.alias.ts`）：go-usage 读
    // `@diy-agent/model-catalog`，不接 alias 会因未构建的 dist 解析失败。
    resolve: { alias: workspaceAliases },
    test: {
        include: ['tests/**/*.test.ts'],
        environment: 'node',
        // 首个失败即停（与其它包同口径）
        bail: 1,
    },
});
