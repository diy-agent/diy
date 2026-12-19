import { builtinModules } from 'node:module';
import { defineConfig, type UserConfig } from 'vite';

import { computeBuildAppVersion } from './server/version';

// 服务端产物：把 server/index.ts（含 @diy-agent/* 工作区包）打成单个 ESM 文件，
// 给 `bin/diy2` 用。node: 内建保持 external，其余依赖一律打进来 ——
// 工作区包都是 private，发布时不作为 dependency 存在，留着 import 就装不起来。
const builtins = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);

// 产物目录固定（与 vite.config.ts 同一条规则）：`build/prod/server`
//
// 构建期定下 app 版本（`<pkg.version>+<短 commit>`）：运行期 version.ts 读它；
// `agent_turn_requests.app_version` 记下来 → 花费分析 bug 告警按版本收敛（2026-12-19 用户）。
export default defineConfig(async () => {
    const appVersion = await computeBuildAppVersion(import.meta.dirname);
    const config: UserConfig = {
        define: { __DIY2_APP_VERSION__: JSON.stringify(appVersion) },
        build: {
            outDir: 'build/prod/server',
            emptyOutDir: true,
            ssr: true,
            target: 'node22',
            minify: false,
            sourcemap: true,
            lib: {
                entry: 'server/index.ts',
                formats: ['es'],
                fileName: () => 'index.mjs',
            },
            rollupOptions: {
                external: (id: string) => builtins.has(id) || id.startsWith('node:'),
                // 单文件产物：`diy2 web` 只认 build/prod/server/index.mjs。
                // 依赖内部有动态 import（token 工具等），不关掉代码分割就会在旁边多出几个 chunk 文件
                // —— 发布形态的 `files` 只带整个 build/prod/，技术上也能跑，但「一个入口文件」更省心。
                output: { entryFileNames: 'index.mjs', codeSplitting: false },
            },
        },
        // 第三方依赖也打进来：发布形态里只留 bin/ + build/prod/，运行时不需要 npm install
        // （工作区包是 private，本来也只能内联）
        ssr: { noExternal: true },
        resolve: {
            conditions: ['node'],
        },
    };
    return config;
});
