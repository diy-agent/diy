---
'@diy-agent/diy': minor
'@diy-agent/app-shell': minor
'@diy-agent/app-diy2': patch
---

GitHub Releases 分发 + electron-updater 自动更新：electron-builder 三平台配置（win nsis / mac zip / publish github / 图标 res）、主进程 updater（检查→下载→等轮末空闲→安装重启）、preload 暴露 window.diyUpdater、server 新增 GET /api/idle、.github/workflows/release.yml 三平台发版、docs/toolchain.md 发版节
