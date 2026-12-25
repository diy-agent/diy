import { builtinModules } from 'node:module';
import { defineConfig, type UserConfig } from 'vite';

import { buildIdentityOf } from '../../pkgs.ts/app/diy2-runtime/src/version';

// 服务端产物：把 server/index.ts（含 @diy-agent/* 工作区包）打成单个 ESM 文件，
// 给 `bin/cli.mjs` 用。node: 内建保持 external，其余依赖一律打进来 ——
// 工作区包都是 private，发布时不作为 dependency 存在，留着 import 就装不起来。
const builtins = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);

// 产物目录固定（与 vite.config.ts 同一条规则）：`build/prod/server`
//
// 构建期定下两个常量（见 server/version.ts，2026-12-20 用户裁——开发构建每次可区分）：
//   · `__DIY2_APP_VERSION__` = 构建身份 version `<base 核心三段>-dev.<stamp>.<commit>[.dirty]`（每次构建不同；非法 → 构建失败）
//   · `__DIY2_BUILD_COMMIT__` = 构建时的 git 短 commit（显示 / 排障；version 里也带着）
// 运行期 version.ts 直接读这两个常量；`agent_turn_requests.app_version` 记 version → 花费分析 bug 告警按它收敛。
export default defineConfig(async () => {
    const identity = await buildIdentityOf(import.meta.dirname);
    const config: UserConfig = {
        define: {
            __DIY2_APP_VERSION__: JSON.stringify(identity.version),
            __DIY2_BUILD_COMMIT__: JSON.stringify(identity.commit),
        },
        build: {
            outDir: 'build/prod/server',
            emptyOutDir: true,
            ssr: true,
            target: 'node22',
            minify: false,
            sourcemap: true,
            lib: {
                // 两个入口：服务端主体 + api.db.query 的 tinypool worker 模块（它必须是一个真的文件，
                // 因为 tinypool 用 `fork()` 起子进程去 `import()` 它）。
                entry: {
                    index: 'server/index.ts',
                    'db-query-worker': '../../pkgs.ts/app/diy2-storage/src/db-query-worker.ts',
                    // 异步 DB 端口（@diy-agent/sqlite isolated 模式）的 tinypool worker 模块
                    'sqlite-worker': '../../pkgs.ts/core/sqlite/src/worker-entry.ts',
                    // AsyncStore isolated 模式（u11）的 Store 工作进程（child_process.fork 的入口）
                    'store-worker': '../../pkgs.ts/agent/entity-runtime/src/store-worker.ts',
                },
                formats: ['es'],
            },
            rollupOptions: {
                // tinypool 不能打进 bundle：它按 `import.meta.url` 找自己的 `dist/entry/process.js`
                // （fork 的入口）—— 被内联后 `import.meta.url` 就变成 index.mjs，路径直接断。
                // 放 external，靠 apps/diy2/package.json 的 dependencies 在运行时装上。
                external: (id: string) => builtins.has(id) || id.startsWith('node:') || id === 'tinypool',
                output: { entryFileNames: '[name].mjs', chunkFileNames: 'chunks/[name]-[hash].mjs' },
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
