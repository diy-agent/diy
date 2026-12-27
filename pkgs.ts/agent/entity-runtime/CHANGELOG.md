# @diy-agent/entity-runtime

## 0.0.3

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

- Updated dependencies
- Updated dependencies [fb7923f]
- Updated dependencies [4afc227]
- Updated dependencies [bda951b]
    - @diy-agent/agent-tools-contracts@0.1.2
    - @diy-agent/code-runtime@0.1.2
    - @diy-agent/compaction@0.1.2
    - @diy-agent/kb@0.1.2
    - @diy-agent/migration@0.1.2
    - @diy-agent/protocol@0.0.3
    - @diy-agent/model-runtime@0.1.2
    - @diy-agent/work@0.1.2
    - @diy-agent/os@0.1.1
    - @diy-agent/tools@0.1.2
    - @diy-agent/jobs@0.1.2
    - @diy-agent/sqlite@0.1.2
    - @diy-agent/agent@0.0.3
    - @diy-agent/context@0.1.2
