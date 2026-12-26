import { defineConfig } from 'vitest/config';
// workspace 能力包在测试期指回 src：本包 src/win32.ts import 了 `@diy-agent/tools`（shell 探测），
// 新 worktree 里 tools 的 dist 还没产物 ⇒ 不 alias 会 `Failed to resolve entry`。
import { workspaceAliases } from '../../vitest.alias';

export default defineConfig({
    resolve: { alias: [...workspaceAliases] },
    test: { include: ['tests/**/*.test.ts'], environment: 'node' },
});
