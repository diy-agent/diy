import { defineConfig } from 'vite';

// preload 产物（build/prod/main/preload.cjs，与主进程 index.mjs 同目录）。
//
// 为什么单独一份配置 + CJS：Electron 的 preload 跑在沙箱里，只认 CommonJS 的 require('electron')；
// 主进程那份是 ESM（index.mjs），不能混成一个 build（格式不同）。
// 必须 emptyOutDir:false —— 输出目录和主进程产物共用 build/prod/main，别把 index.mjs 清掉。
export default defineConfig({
    build: {
        outDir: 'build/prod/main',
        emptyOutDir: false,
        ssr: true,
        target: 'node22',
        minify: false,
        sourcemap: false,
        lib: {
            entry: 'src/preload.ts',
            formats: ['cjs'],
            fileName: () => 'preload.cjs',
        },
        rollupOptions: {
            external: ['electron'],
            output: { entryFileNames: 'preload.cjs', codeSplitting: false },
        },
    },
    ssr: { noExternal: true },
});
