import { builtinModules } from 'node:module';
import { defineConfig } from 'vite';

// Electron 主进程产物：入口 src/index.ts（含 @diy-agent/* 工作区包）打成单个 ESM 文件，
// 给 electron-builder 的 files 用（打包形态不靠 node_modules）。
//
// 与旧 diy-app 的 vite.main.config.ts 同一条思路，但壳只剩这一份产物：
//   · `electron` 与 node 内建保持 external（运行时由 Electron 提供）；
//   · 其余依赖一律内联（工作区包 private，发布形态里不存在）。
const builtins = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);

export default defineConfig({
    build: {
        outDir: 'build/prod/main',
        emptyOutDir: true,
        ssr: true,
        target: 'node22',
        minify: false,
        sourcemap: false,
        lib: {
            entry: 'src/index.ts',
            formats: ['es'],
            fileName: () => 'index.mjs',
        },
        rollupOptions: {
            external: (id: string) => id === 'electron' || builtins.has(id) || id.startsWith('node:'),
            output: { entryFileNames: 'index.mjs', codeSplitting: false },
        },
    },
    ssr: { noExternal: true },
    resolve: { conditions: ['node'] },
});
