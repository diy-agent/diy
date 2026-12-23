# @diy-agent/diy2-electron

diy2 的 Electron **薄壳**：把 `apps/diy2` 的生产产物（`build/prod/{server,web,cli}`）装配成最终发布形态（一个桌面 app）。

壳只做三件事：

1. **拉起/复用 server 子进程**：与 `diy2 web` 同口径（`resolveConfig` / `probeMine` 复用 `@diy-agent/diy2-runtime`）；
   没有同数据根实例才 spawn —— `ELECTRON_RUN_AS_NODE=1` 用 Electron 二进制当 node 跑 `server/index.mjs`，
   argv = `--mode production --launch prod` + 配置项（`--home` / `--port` / `--name` / `--web-dir`）。
2. **开窗口**：`BrowserWindow` 加载 `http://127.0.0.1:<port>`；单实例锁按数据根分（`<home>/electron_user_data`）。
3. **关窗即退出**：`before-quit` 收掉**自己起的** server 子进程（SIGTERM → ≤2.5s → SIGKILL）；复用到的外部实例不杀。

不 import 任何 diy2 业务代码（server / UI 都在 `apps/diy2`），没有 preload（UI 走 HTTP/WS）。

## 命令

```bash
./sha.sh check                # 类型 + lint
./sha.sh test                 # 单测（纯函数层：路径 / argv / 探活等待）
./sha.sh start --home /tmp/x  # 开发形态起窗口（缺 apps/diy2 产物会先 build）
./sha.sh bundle               # 主进程单文件 → build/prod/main/index.mjs
./sha.sh dist --mac --dir     # electron-builder 出包（release/）
```

根入口：`./sha.sh dist --app diy2-electron`（根 `dist` 会扫到 pkgs.ts 里声明了 `dist()` 的包）。

## 打包布局（electron-builder.yml）

- 壳：`app.asar/build/prod/main/index.mjs`（单文件 bundle，external 只有 `electron` + node 内建）
- diy2 产物：`Resources/diy2/build/prod/{server,web,cli}` + `Resources/diy2/package.json`（让 server 的
  `findAppRoot` 认出 appRoot）+ `Resources/diy2/node_modules/tinypool`（server 产物唯一的 external）
- 平台目标：mac dmg（arm64 / x64）、linux AppImage + deb、win portable

## npm 安装使用

```bash
npm i -g @diy-agent/diy2-electron@exp   # 实验版（dist-tag=exp；正式版发 latest）
diy2-electron                           # 起窗口（首次自动准备 Electron 二进制，并发探测镜像 + 共享 store）
diy2-electron electron --check          # 只检查二进制是否就绪
diy2-electron --version
```

- 运行依赖：`@diy-agent/app-diy2`（server/web/cli 产物）+ `electron`（二进制由 `bin/electron-bootstrap.mjs`
  按需下载到全机共享 store，不走 `require('electron')` 的无超时惰性下载）。
- 发布：`node scripts/npm-publish-app.mjs pkgs.ts/app/diy2-electron --version 0.0.2-exp.0 --tag exp`
  （`--version` 只改发行物；`--tag exp` 不碰 `latest`，正式版与实验版互不覆盖）。
