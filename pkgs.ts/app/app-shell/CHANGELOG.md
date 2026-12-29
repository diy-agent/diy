# @diy-agent/app-shell

## [0.2.2-dev.1](https://github.com/diy-agent/diy/compare/app-shell-v0.2.2-dev...app-shell-v0.2.2-dev.1) (2026-12-29)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @diy-agent/os bumped from 0.2.0-dev to 0.2.0-dev.1

## [0.2.2-dev](https://github.com/diy-agent/diy/compare/app-shell-v0.2.1...app-shell-v0.2.2-dev) (2026-12-28)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @diy-agent/os bumped from * to 0.2.0-dev

## 0.2.1

### Patch Changes

- **启动去阻断（批 16 / #1341 · #1342）**：数据根迁移改为自动执行（不再停在迁移页等点击）、旧实例按实时端口/进程探测并自动杀进程树；DB schema 迁移自动开始 + 失败自动重试，迁移屏不再等「开始迁移」点击；启动失败改为可恢复窗口（重试 / 杀占用进程 / 换端口 / 开日志 / 复制诊断），不再弹框退出；迁移态 finalSnapshot 补齐 autoStart / attempt / maxAttempts 状态字段。

## 0.2.0

### Minor Changes

- a0ce5b5: GitHub Releases 分发 + electron-updater 自动更新：electron-builder 三平台配置（win nsis / mac zip / publish github / 图标 res）、主进程 updater（检查→下载→等轮末空闲→安装重启）、preload 暴露 window.diyUpdater、server 新增 GET /api/idle、.github/workflows/release.yml 三平台发版、docs/toolchain.md 发版节

### Patch Changes

- fb7923f: 平台调用收口到 `@diy-agent/os` + OS 边界护栏（批 7 u24 / u25）：

    - 新增 `scripts/check-os-boundary.mjs`（接 `./sha.sh check all`，规范 `docs/standards/runtime-boundaries.md#os-boundary`）：`pkgs.ts` / `apps` 源码里出现 `process.platform` / `process.arch` / `process.versions.electron` / `node:os` 的 `platform()`/`arch()`/`type()` 即红（`pkgs.ts/core/os/` 与测试豁免，逃生口 `// os-boundary-ok: <理由>`）
    - `@diy-agent/os`：新增能力位 `sips` / `launchd`、策略方法 `openUrlCommand` / `openDirCommand` 与 `nodeChildEnv(env)`（Electron 里 fork Node 子进程要带 `ELECTRON_RUN_AS_NODE=1`）；shell 探测（`detectShells` / `discoverShellSpecs` 等）与 `noShellHint`、`ShellSpec`/`Invocation` 类型从 `@diy-agent/tools` 上移进 os（tools 重导出，出口不变）；os 不再依赖 tools（依赖方向改为 tools → os）
    - `@diy-agent/tools`：`defaultShellRuntime` 改取 `os.caps.processGroups` + `os.killOwned`（不读平台）
    - `@diy-agent/jobs`：`defaultJobCaps` 改取 `os.caps.*` + `os.killOwned` / `os.jobAlive`
    - `@diy-agent/chat-tools`：`read_image` 的 sips 判定走 `os.caps.sips`
    - `@diy-agent/app-shell`：`stayAliveOnClose` 的 macOS 语义判定走 `os.caps.keepRunningOnWindowClose`
    - `@diy-agent/entity-runtime` / `@diy-agent/sqlite`：fork 子进程的 env 走 `nodeChildEnv(env)`（不再各自读 `process.versions.electron`）
    - `@diy-agent/workbench-shell`：swipe 的手势结束判定改为「观察到的浏览器行为」（是否真的补零 delta wheel 结束事件），不再读 `navigator.platform`

- bda951b: 窗口落位 / 显示公共能力：

    - `@diy-agent/os` 新增 `windowPlacement` 能力位（`multiDisplay` / `sidecarDisplay` / `virtualDesktopScoped`，平台差异只在这里声明），并纳入发布清单
    - `@diy-agent/app-shell` 新增副屏选择与几何（`pickSecondaryDisplay` / `placementRectOf` / `secondaryDisplayRect` / `placementEnabledFromEnv`，按系统属性或显式 display id 选屏，不按显示器 label 猜）
    - `@diy-agent/app-shell` 新增窗口强引用（`retainWindow`）与 ready-to-show + did-finish-load 兜底 show（`showWhenReady`）；`launchAppShell` 内部统一持有窗口引用并走兜底显示

- Updated dependencies [fb7923f]
- Updated dependencies [bda951b]
    - @diy-agent/os@0.1.1
