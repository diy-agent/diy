import { defineConfig } from 'vitest/config';
// workspace 能力包在测试期指回 src（包 main 指 dist/*.js：运行读 dist、单测读 src）：
// 新 worktree 里依赖包的 dist 还没产物时，不 alias 会 `Failed to resolve entry`。
import { workspaceAliases } from '../../vitest.alias';

export default defineConfig({
    resolve: { alias: [...workspaceAliases] },
    test: { include: ['tests/**/*.test.ts'], environment: 'node' },
});
