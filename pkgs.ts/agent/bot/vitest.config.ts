import { defineConfig } from 'vitest/config';
// 测试期把所有 @diy-agent/* 指回各自的 src（包 main 指向 lib/*.js，不 alias 会读到旧产物）
import { workspaceAliases } from '../../vitest.alias';

export default defineConfig({
    resolve: { alias: [...workspaceAliases] },
    test: {
        include: ['tests/**/*.test.ts'],
        environment: 'node',
        // 首个失败即停（与 diy-app / 根配置同口径，见 ##255 R6③）
        bail: 1,
    },
});
