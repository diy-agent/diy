# @diy-agent/diy

diy 的**统一命令行 + Electron 薄壳发布形态**：一个 `diy` 命令，既能起桌面窗口（`diy app`），
也能跑原来的 diy2 CLI（`diy web` / `stop` / `list` / `port` / `ops` / `traces` …）。

## 命令

```bash
diy app [options]          # 启动桌面应用（Electron 窗口；壳自己起/复用 diy server 子进程）
diy web [options]          # 起 web 服务（由 @diy-agent/app-diy2 的 CLI 提供，含 stop/list/port/docs/ops/traces/sessions/usage/runs/service）
diy migrate-home           # 数据根改名迁移：旧 ~/.diy2 → 新 ~/.diy（停实例 → 归档旧 ~/.diy → 搬数据）
diy electron [--check]     # 准备 / 检查 Electron 二进制
diy --version | --help
```

- `diy app --home <dir> --port <n>`：换数据根 / 端口（与 `diy web` 同口径；缺省生产数据根 `~/.diy`）。
- `diy app` 壳只做三件事：
  1. **拉起/复用 server 子进程**（`resolveConfig` / `probeMine` 复用 `@diy-agent/diy2-runtime`）：
     没有同数据根实例才 spawn —— `ELECTRON_RUN_AS_NODE=1` 用 Electron 二进制当 node 跑
     `@diy-agent/app-diy2` 的 `build/prod/server/index.mjs`，argv = `--mode production --launch prod` + 配置项；
  2. **开窗口**：`BrowserWindow` 加载 `http://127.0.0.1:<port>`；单实例锁按数据根分（`<home>/electron_user_data`）；
  3. **关窗即退出**：`before-quit` 收掉**自己起的** server 子进程（SIGTERM → ≤2.5s → SIGKILL）；复用到的外部实例不杀。
- 不 import 任何 diy2 业务代码（server / UI 都在 `apps/diy2`），没有 preload（UI 走 HTTP/WS）。

## 开发命令（本包 sha.sh）

```bash
./sha.sh check                # 类型 + lint
./sha.sh test                 # 单测（纯函数层：路径 / argv / 探活等待）
./sha.sh start --home /tmp/x  # 开发形态起窗口 = `diy app`（缺 apps/diy2 产物会先 build）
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
diy web                            # 起服务（浏览器访问 / 或给本机其它客户端用）
diy electron --check               # 只检查 Electron 二进制是否就绪
diy --version
```

- 需要 Node >= 22（`engines` 已声明）；`ELECTRON_RUN_AS_NODE` 跑 server 用的是 Electron 自带 Node。
- 首次启动：`bin/diy.mjs` 准备 Electron 二进制（并发探测镜像 + 进度 + sha256，全机共享 store
  `~/Library/Caches/diy/electron` / `~/.cache/diy/electron`）→ 起窗口 → 壳起/复用 diy server 子进程 →
  打开 `http://127.0.0.1:5192`（数据根缺省 `~/.diy`）。
- 旧版 diy2 升上来（数据根改名 `~/.diy2` → `~/.diy`）：**不用手动搬** ——
  ① `diy app` / `diy web` 起之前自动侦测：旧 `~/.diy2` 有 `diy2.db`、新 `~/.diy` 没有，且旧家上没有活实例
  → 自动迁移（旧 `~/.diy` 的 diy1 内容归档到 `~/.diy2/migration/old-diy`，`~/.diy2` 除 `migration/` 外搬进 `~/.diy`）；
  ② 想显式跑 / 先看计划：`diy migrate-home`（停本机 diy 实例后搬；`--dry-run` 只打印）；
  ③ 两家都有 `diy2.db`（两份都像真数据）→ 不猜，报错让人先挪走一份；旧家还有活实例 → 不硬起：`diy web --restart` 会先停旧实例再迁，其余情况报错让人先 `diy migrate-home`。
- 其他机器：装完直接 `diy app`；数据与模型配置都在 `~/.diy`（`diy2.db` / `sessions` / `model.yaml` /
  `providers.custom.yaml`），整目录拷过去即可（或直接跑 `diy migrate-home` 接旧 `~/.diy2`）；无桌面环境的机器用 `diy web` 跑服务端。
- 版本规则（SemVer 2.0.0）：正式版 `x.y.z` 发 `latest`；实验版 `<下一正式版>-next.<n>` 发 `next`
  —— `npm i pkg` 永远拿正式版，`npm i pkg@next` 才拿实验版；`--version` 只改发行物，不动仓内版本。

## 打包布局（electron-builder.yml）

- 壳：`app.asar/build/prod/main/index.mjs`（单文件 bundle，external 只有 `electron` + node 内建）
- diy 产物：`Resources/diy/build/prod/{server,web,cli}` + `Resources/diy/package.json`（让 server 的
  `findAppRoot` 认出 appRoot）+ `Resources/diy/node_modules/tinypool`（server 产物唯一的 external）
- 平台目标：mac dmg（arm64 / x64）、linux AppImage + deb、win portable
