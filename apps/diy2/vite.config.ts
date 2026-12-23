import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

/** 浏览器构建时 `fs` / `path` 的占位模块（见 src/shims/node-builtin-stub.ts 头注） */
const NODE_BUILTIN_STUB = fileURLToPath(new URL('./src/shims/node-builtin-stub.ts', import.meta.url));

// 端口与代理**都不在这里**（##dev-app 构建对齐）：
// dev 是单端口 —— `server/dev.ts` 把 vite 以 middleware 挂进 diy2 自己的 HTTP server，
// UI 与 /api 同源。所以不存在「vite 端口」和「/api 代理目标」两处硬编码可写错，
// 也就不需要 `server.proxy`。端口 / 数据根 / 变体只有 `server/config.ts` 一处真源。
//
// 产物目录**固定** `build/prod/web`（一个包目录一份产物）：变体目录已废 ——
// lab / staging 与生产跑的是同一份代码，差别只有数据根与端口（见 server/config.ts）。
// 多份并存靠 worktree（每个 worktree 有自己的 build/），不靠 `<variant>/` 子目录。

export default defineConfig({
    plugins: [
        // React Compiler（React 19 的自动 memo 是**编译期**能力，默认不开）
        // v6 的原生入口走 oxc-transform-react；logDiagnostics 把"跳过优化"打出来
        //
        // exclude：**pkgs.ts 的 dist 产物不许再进 react 插件**。workspace 包（entity-chat 等）的
        // `main` 指 `dist/*.js`（tsc 产物、已编译完，不是 JSX 源）—— 默认 exclude 只挡
        // `/node_modules/`，而实路径解析到 `pkgs.ts/<组>/<包>/dist/`，plugin-react v6 的
        // react-compiler 会对着这些编译产物再跑一遍，每次 build 吐 56 条
        // 「Cannot access refs during render」诊断（build 日志多出 ~1000 行，烧 token 且盖住真问题）。
        react({
            compiler: { target: '19', logDiagnostics: true },
            exclude: [/\/node_modules\//, /\/pkgs\.ts\/[^/]+\/[^/]+\/dist\//],
        }),
        tailwindcss(),
    ],
    resolve: {
        // @a2ui/agent 包根带着 Node-only 模块（fs / path）；浏览器里用不到 → 指到占位模块，
        // 消掉 rolldown 的「Module "fs"/"path" has been externalized」warning。
        alias: {
            fs: NODE_BUILTIN_STUB,
            path: NODE_BUILTIN_STUB,
        },
    },
    build: {
        // 和 server / cli 产物同一个根：build/prod/{web,server,cli}（全局命令 diy2 一起发）
        outDir: 'build/prod/web',
        emptyOutDir: true,
        // 500 kB 是「浏览器从网上下一个页面」的经验值；这里的主包是**本地盘上的 Electron 壳**
        // 自己读的（5.0 MB，gzip 1.5 MB），既不过网也不阻塞首屏渲染 —— 那条阈值在本形态下不成立。
        // 真要按网络形态优化（拆 vendor / 动态 import）是另一件事；在此之前把阈值调到实测水位，
        // 让 `build prod` 的输出里只剩**真问题**（2026-11-29 用户：构建 warning 要清干净；
        // 2026-12-20 实测主包涨到 4.6 MB，阈值 2000 → 5000；2026-12-23 实测 5.00 MB（去 DEV 门控后
        // 混沌面板进 prod 包，+15 KB），阈值 5000 → 6000）。
        chunkSizeWarningLimit: 6000,
        rollupOptions: {
            // 只有主应用（`/` → src/main.tsx → 工作台）。
            // 其余 lab 页（/stops.html、/perf.html、/astryx-lab.html）dev 下按文件直接可访问，
            // 不在这里列 —— 列了就是要随产物发，那得先想清楚谁在用。
            input: {
                main: 'index.html',
            },
            // 第三方 page-agent 里有一处 direct eval（改不了）；它是 node_modules 里的，
            // 不是我们代码里的问题 —— 只吞这一种（自己源码里的 eval 照报）。
            onwarn(warning, defaultHandler) {
                if (warning.code === 'EVAL' && warning.id?.includes('/node_modules/')) return;
                defaultHandler(warning);
            },
        },
    },
});
