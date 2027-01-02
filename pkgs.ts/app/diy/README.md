# @diy-agent/diy

diy 的**统一命令行 + Electron 薄壳发布形态**：一个 `diy` 命令，既能起桌面窗口（`diy app`），
也能跑原来的 diy CLI（`diy web` / `stop` / `list` / `port` / `ops` / `traces` …）。

## 命令

```bash
diy app [options]          # 启动桌面应用（Electron 窗口；壳自己起/复用 diy server 子进程）
diy web [options]          # 起 web 服务（由 @diy-agent/app-diy 的 CLI 提供，含 stop/list/port/docs/ops/traces/sessions/usage/runs/service）
diy migrate-home           # 数据根改名迁移：旧 ~/.diy2 → 新 ~/.diy（停实例 → 归档旧 ~/.diy → 搬数据）
diy electron [--check]     # 准备 / 检查 Electron 二进制
diy --version | --help
```

- `diy app --home <dir> --port <n>`：换数据根 / 端口（与 `diy web` 同口径；缺省生产数据根 `~/.diy`）。
- `diy app` 壳只做三件事：
  1. **拉起/复用 server 子进程**（`resolveConfig` / `probeMine` 复用 `@diy-agent/diy-runtime`）：
     没有同数据根实例才 spawn —— `ELECTRON_RUN_AS_NODE=1` 用 Electron 二进制当 node 跑
     `@diy-agent/app-diy` 的 `build/prod/server/index.mjs`，argv = `--mode production --launch prod` + 配置项；
  2. **开窗口**：`BrowserWindow` 加载 `http://127.0.0.1:<port>`；单实例锁按数据根分（`<home>/electron_user_data`）；
  3. **关窗即退出**：`before-quit` 收掉**自己起的** server 子进程（SIGTERM → ≤2.5s → SIGKILL）；复用到的外部实例不杀。
- 不 import 任何 diy 业务代码（server / UI 都在 `apps/diy`）；preload 只经 contextBridge 暴露两层更新 API（`window.diyUpdater` / `window.diyContentUpdater`），业务仍走 HTTP/WS。

## 开发命令（本包 sha.sh）

```bash
./sha.sh check                # 类型 + lint
./sha.sh test                 # 单测（纯函数层：路径 / argv / 探活等待）
./sha.sh start --home /tmp/x  # 开发形态起窗口 = `diy app`（缺 apps/diy 产物会先 build）
./sha.sh bundle               # 主进程单文件 → build/prod/main/index.mjs + electron-bootstrap.mjs
./sha.sh dist --mac --dir     # electron-builder 出包（release/）
```

根入口：`./sha.sh dist --app diy`（根 `dist` 会扫到 pkgs.ts 里声明了 `dist()` 的包）。

## npm 安装使用

```bash
npm i -g @diy-agent/diy            # 正式版（dist-tag=latest）
npm i -g @diy-agent/diy@next       # 实验版（dist-tag=next）
npx @diy-agent/diy@next            # 不装全局、直接跑
diy app                            # 起窗口（首次自动准备 Electron 二进制）
diy web --home ~/.diy --mode production   # 起服务（浏览器访问 / 或给本机其它客户端用）；--home / --mode 必传
diy electron --check               # 只检查 Electron 二进制是否就绪
diy --version
```

- 需要 Node >= 22（`engines` 已声明）；`ELECTRON_RUN_AS_NODE` 跑 server 用的是 Electron 自带 Node。
- 首次启动：`bin/diy.mjs` 准备 Electron 二进制（并发探测镜像 + 进度 + sha256，全机共享 store
  `~/Library/Caches/diy/electron` / `~/.cache/diy/electron`）→ 起窗口 → 壳起/复用 diy server 子进程 →
  打开 `http://127.0.0.1:5192`（数据根缺省 `~/.diy`）。
- 旧版 diy 升上来（数据根 `~/.diy2` 搬回 `~/.diy`）：**不用手动搬** ——
  ① `diy app` 起之前自动侦测：需要迁移（旧 `~/.diy2` 有库 / `~/.diy` 有旧残留）→ **打开迁移页**（不弹框退出）：
  页面上列步骤，点「开始迁移」依次停旧实例 → `~/.diy` 整份改名 `~/.diy1.backup`（只改名，不拷贝）→ `~/.diy2` 全量搬进 `~/.diy`（`diy2.db`→`diy.db`）→ 自动重启进主界面；
  两份都有现行 `diy.db`（conflict）→ 页面让用户选保留哪份（另一份改名备份）；关闭迁移页不迁 = 不改数据、退出；
  ② `diy web --migrate-home` 起之前才迁（缺省不自动迁；没加 flag 时检测到可迁项就报错要求显式加）：旧家无活实例时迁，有活实例报错（`--restart` 先停旧实例再迁）；
  ③ 想显式跑 / 先看计划：`diy migrate-home`（停本机 diy 实例后搬；`--dry-run` 只打印）；
  ④ 旧家还有活实例 + 桌面端：迁移页里点开始会先停掉它们（整棵进程树）再迁。
- 其他机器：装完直接 `diy app`；数据与模型配置都在 `~/.diy`（`diy.db` / `sessions` / `model.yaml` /
  `providers.custom.yaml`），整目录拷过去即可（或直接跑 `diy migrate-home` 接旧 `~/.diy2`）；无桌面环境的机器用 `diy web --home ~/.diy --mode production` 跑服务端。
- 版本规则（SemVer 2.0.0）：正式版 `x.y.z` 发 `latest`；实验版 `<下一正式版>-next.<n>` 发 `next`
  —— `npm i pkg` 永远拿正式版，`npm i pkg@next` 才拿实验版；`--version` 只改发行物，不动仓内版本。

## 打包布局（electron-builder.yml）

- 壳：`app.asar/build/prod/main/index.mjs`（单文件 bundle，external 只有 `electron` + node 内建）
- 内嵌内容快照：`Resources/diy/build/prod/{server,web,cli}` + `Resources/diy/package.json`（让 server 的
  `findAppRoot` 认出 appRoot）+ `Resources/diy/node_modules/tinypool`（server 产物唯一的 external）
- 平台目标：mac dmg+zip（arm64 / x64）、linux AppImage + deb、win NSIS

## 两层更新（壳 vs 内容）

首次安装包里带着一份内容快照（`Resources/diy`：server + web + cli）做开箱兜底；之后两层分开更新：

| 层 | 包 | 源 | 频率 |
|---|---|---|---|
| 壳（Electron 主进程 + preload + updater） | `@diy-agent/diy` | GitHub Releases + electron-updater（`updater.ts`） | 低频（壳代码变才发） |
| 内容（server + web + cli） | `@diy-agent/app-diy` | npm registry（`content-updater.ts`） | 日常 |

内容更新落点（按数据根，lab 不串生产）：

- `<home>/runtime/app-<version>/`：解出来的内容包；`<home>/runtime/current.json`：指针 `{version, dir}`
- 解析顺序（`content-update.ts#resolveContent`）：指针指的有效版本 → 否则回退内嵌快照 `Resources/diy`
- 更新流：`window.diyContentUpdater.check()` 并发探测 registry（缺省 npmmirror → npmjs，`DIY_UPDATE_REGISTRY` 显式覆盖，取最快）
  → 有新版 → `install()` 下载 tarball（SRI 校验）→ 解到 runtime → 切指针 → 停 server → 新入口起 server → 窗口 `loadURL` 刷新（不重启壳）
  → 失败则把指针拨回去；旧版本目录留最近 2 份。
- 版本线：两端统一一个产品版本（release-please `linked-versions` 插件，components `diy` / `app-diy` 同步 bump）。
- UI 入口：页面经 `window.diyContentUpdater`（status / check / install / onStatus）触发。
