---
'@diy-agent/os': patch
'@diy-agent/app-shell': patch
---

窗口落位 / 显示公共能力：

- `@diy-agent/os` 新增 `windowPlacement` 能力位（`multiDisplay` / `sidecarDisplay` / `virtualDesktopScoped`，平台差异只在这里声明），并纳入发布清单
- `@diy-agent/app-shell` 新增副屏选择与几何（`pickSecondaryDisplay` / `placementRectOf` / `secondaryDisplayRect` / `placementEnabledFromEnv`，按系统属性或显式 display id 选屏，不按显示器 label 猜）
- `@diy-agent/app-shell` 新增窗口强引用（`retainWindow`）与 ready-to-show + did-finish-load 兜底 show（`showWhenReady`）；`launchAppShell` 内部统一持有窗口引用并走兜底显示
