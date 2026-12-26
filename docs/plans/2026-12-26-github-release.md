# GitHub Releases 分发 + 自动更新（可行性核对 + 方案）

> 状态：**候选**（2026-12-26，批 11）。目标：先把「GitHub Releases 整包分发 + electron-updater 自更新」这一条路走通，
> npm（npmmirror）路线留作后续日常更新源。

## 0. 实测核对（2026-12-26）

| 项 | 结果 | 依据 |
|---|---|---|
| 仓库可见性 | **public**（`diy-agent/diy`），viewer = ADMIN | `gh repo view --json visibility,viewerPermission` |
| Release 下载 | public 仓 Release 免 token 下载 | GitHub 公开资产 |
| Actions | enabled（`allowed_actions: all`），最近 check 跑通（ubuntu，约 1.5 分钟） | `gh api .../actions/permissions`；`gh run list` |
| Actions 配额 | public 仓 Actions 分钟数免费（含 macOS runner），macOS runner 排队久 | `.github/workflows/check.yml` 注释（2026-12-09 换 ubuntu 的原因） |
| gh token scopes | `repo` / `write:packages` / `gist` / `read:org` / `admin:public_key` —— **缺 `workflow`** | `gh auth status` —— 只影响用 OAuth token 走 HTTPS 推 workflow 文件；本仓 git 走 **SSH**，不受限。如需 `gh api` 改 workflow：`gh auth refresh -s workflow`（交互） |
| 既有 Release / tag | 旧 lineage：`diy-v0.1.24`（2026-09-10，最后一个），tag 形如 `diy-v0.1.x` / `diyui-v0.1.x` | `gh release list` · `git tag` |
| 构建机 | 本机 macOS x86_64，能出 mac dmg/zip；win/linux 产物靠 Actions | `uname -m` |
| electron-builder | 已在 `pkgs.ts/app/diy` devDependencies（^26.15.3），当前 `electron-builder.yml` 只出 mac dmg / linux AppImage+deb / win **portable** | `electron-builder.yml` |
| electron-updater | **尚未安装** | `package.json` 无 |
| 图标资源 | 仓库里**没有**（`.ico/.icns/.png` 全无）；旧 `apps/diy-app/scripts/gen-icon.py`（几何环形图，sips + iconutil）在 git 历史 `96c60ae74^` 里可恢复 | `git ls-tree` |
| 旧 builder 配置参考 | `96c60ae74^:apps/diy-app/electron-builder.yml`（`buildResources: res`，dist 里已有 `res/` 目录习惯） | git show |

## 1. 要改的点

### 1.1 electron-builder（u31）

- `pkgs.ts/app/diy/electron-builder.yml`：
  - win `portable` → **`nsis`**（portable 不支持自更新）；
  - mac 加 **`zip`** target（dmg 给人装，zip 给 electron-updater 用）；
  - 加 `publish: { provider: github, owner: diy-agent, repo: diy }`（public 仓，客户端免 token）；
  - 图标：`directories.buildResources: res`（**不能**指回 `build/`，那是产物目录），`res/icon.icns` / `res/icon.ico` / `res/icon.png` —— 从旧 `gen-icon.py` 恢复生成脚本，补 `.ico` 输出；
  - `artifactName` 保持 `${productName}-${version}-${arch}.${ext}`。
- 本机先出 mac 产物验证（`electron-builder --mac --dir` 或 dmg+zip）。
- `electron-updater` 加进 `pkgs.ts/app/diy` **dependencies**（壳 bundle 会把它们打进 `build/prod/main`，或作为 extraResources 保留 node_modules？—— 实现时确认：updater 依赖 runtime 的 axios 等，直接打进 vite bundle 更省事，或保 external）。

### 1.2 自动更新（u32）

- 主进程：`autoUpdater`（electron-updater）—— 启动后延迟检查 + 每 24h；默认**只提示不自动装**。
- 路径：`checkForUpdates` → `update-available` → 用户点「更新并重启」→ `downloadUpdate` → `update-downloaded` →
  等当前轮结束（或用户点立即重启）→ `quitAndInstall`。
  - 退出前走现有 `stopOwnedChild` 优雅停 server 子进程（`before-quit` 已有）。
  - **不打断当前轮**：重启前等待 server 空闲（仿 `diy web --after` / restart-after 口径）。
- preload + `contextBridge` 暴露：`update.check()` / `update.download()` / `update.install()` / `update.onStatus(cb)`；
  同时 RPC 兜底 `update.status`（给 Web UI）。
- 安全：只认 https（GitHub 源）；拒绝降级；不碰全局 node_modules。

### 1.3 GitHub Actions 发版（u33）

- 新 workflow `.github/workflows/release.yml`：`on: push: tags: ['diy-v*']`（沿用旧 tag 前缀），
  matrix：`macos-latest` / `windows-latest` / `ubuntu-latest`，
  步骤：checkout → setup-node 24 → setup-bun → `./sha.sh sync-deps` → `./sha.sh build prod` →
  `npx electron-builder --publish always`（`GH_TOKEN: secrets.GITHUB_TOKEN`，workflow 需 `permissions: contents: write`）。
- 产出：三平台安装包 + `latest.yml` / `latest-mac.yml` / `latest-linux.yml` + `.blockmap` 上传 Release。
- 缓存：node_modules / bun / electron 缓存（避免每次 120MB）。

### 1.4 实跑验证（u34）

- 打 tag `diy-v0.1.3`（或当前版本的 tag）→ 看 Actions 三平台产物 → `gh release view` 确认资产齐 →
  `curl` 下 `latest.yml` 对得上 → 本机装 dmg / zip 验证「检查更新」能读到新版本。
- 文档：`docs/toolchain.md` 增「GitHub Releases 发版」节（tag 规则 / 手动或 CI / 产物清单 / 验证判据 / 回滚）。

## 2. 已知限制 / 风险

- **macOS 自更新需要签名**：Squirrel.Mac 要求 app 已代码签名（Developer ID + 公证）。
  未签名时 mac 只能手动下 dmg 覆盖；**Windows（NSIS）与 Linux（AppImage）不签名即可自更新**。
  → 分批接受：先 win/linux 自更新 + mac 手动下载（或给 mac 自更新单独申请签名）。
- **Windows 首次安装 SmartScreen 提示**（未签名，可接受）。
- **GitHub Releases 国内可达性不稳**：先走通 GitHub 原源；以后可把 `publish` 换 generic 指国内对象存储，
  客户端 `setFeedURL` 同步改。
- **electron-updater 在 asar 里的依赖**：需确认 `electron-updater` 的 CJS 依赖链能被 vite main bundle 内联，
  或单独放 `extraResources/node_modules/electron-updater`（实现时选一条并实测）。
- **shell 自己也要更新**：electron-updater 的 `quitAndInstall` 会整包替换 → 天然覆盖壳，无需额外 relaunch 逻辑。
- **不要两条分发各自宣布一套版本**：GitHub Release 版本沿用 `pkgs.ts/app/diy` 的版本号（Changesets），
  tag 统一 `diy-v<app-diy版本>`。
