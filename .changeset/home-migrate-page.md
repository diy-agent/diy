---
'@diy-agent/diy': minor
'@diy-agent/app-diy': minor
---

**数据根迁移改成迁移页 + 旧 `~/.diy` 整份改名备份（#数据根迁移页）**：

- 桌面端启动遇到要迁移（旧 `~/.diy2` 有库 / `~/.diy` 是 diy1 旧残留）或两份都有 `diy.db` 时，**不再弹框退出**，而是打开迁移页：页面列出步骤（停旧实例 → 旧 `~/.diy` 改名 `~/.diy1.backup` → `~/.diy2` 搬进 `~/.diy` 且 `diy2.db`→`diy.db` → 重新打开 diy），用户点「开始迁移」后逐步执行并自动重启进主界面；两份都有现行 `diy.db` 时在页面上二选一（另一份改名备份）。
- 旧 `~/.diy` 不再归档进 `~/.diy2/migration/old-diy`（跨盘会拷贝 71GB 级别数据）：改成**同盘改名** `~/.diy1.backup`，是软链也只改软链本身；旧 `~/.diy2` 搬空后空壳目录删掉。
- 停旧实例走整棵进程树（Windows 用 `taskkill /T /F`），避免子进程（store-worker）握着库文件挡住改名。
- CLI：`diy migrate-home` 输出字段 `archived`/`linked` 改为 `backup`；`diy web` 自动迁移覆盖 `cleanup`（旧家没库、新家旧残留 → 改名备份腾空）。
- 启动早期若判定要迁移，Electron userData 临时放系统 temp 目录，不占着 `~/.diy` 让 Windows 改名失败。
