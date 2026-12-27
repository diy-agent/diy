---
title: 下载
description: 下载 diy 最新版安装包（macOS / Windows / Linux）
---

当前最新版本：**v0.1.2**（2026-12-26 发布）· [在 GitHub 查看全部发布版本](https://github.com/diy-agent/diy/releases)

## 选择安装包

| 平台 | 安装包 | 大小 | 说明 |
| --- | --- | --- | --- |
| macOS（Apple Silicon） | [diy-0.1.2-arm64.dmg](https://github.com/diy-agent/diy/releases/download/diy-v0.1.2/diy-0.1.2-arm64.dmg) | 130.9 MB | 推荐，安装镜像 |
| macOS（Apple Silicon） | [diy-0.1.2-arm64.zip](https://github.com/diy-agent/diy/releases/download/diy-v0.1.2/diy-0.1.2-arm64.zip) | 126.6 MB | 便携压缩包 |
| macOS（Intel） | [diy-0.1.2-x64.dmg](https://github.com/diy-agent/diy/releases/download/diy-v0.1.2/diy-0.1.2-x64.dmg) | 135.1 MB | 推荐，安装镜像 |
| macOS（Intel） | [diy-0.1.2-x64.zip](https://github.com/diy-agent/diy/releases/download/diy-v0.1.2/diy-0.1.2-x64.zip) | 130.8 MB | 便携压缩包 |
| Windows（x64） | [diy-0.1.2-x64.exe](https://github.com/diy-agent/diy/releases/download/diy-v0.1.2/diy-0.1.2-x64.exe) | 119.4 MB | 安装程序 |
| Linux（amd64） | [diy-0.1.2-amd64.deb](https://github.com/diy-agent/diy/releases/download/diy-v0.1.2/diy-0.1.2-amd64.deb) | 107.6 MB | Debian / Ubuntu 安装包 |
| Linux（x86_64） | [diy-0.1.2-x86_64.AppImage](https://github.com/diy-agent/diy/releases/download/diy-v0.1.2/diy-0.1.2-x86_64.AppImage) | 137.5 MB | 免安装，直接运行 |

## 安装说明

### macOS

1. 下载对应架构的 `.dmg` 并打开，把 **diy** 拖进「应用程序」（或解压 `.zip` 后把 `diy.app` 放进「应用程序」）。
2. 首次打开若提示来自未识别开发者：在「系统设置 → 隐私与安全性」点「仍要打开」，或右键应用图标选「打开」。

### Windows

1. 运行 `diy-0.1.2-x64.exe`，按向导完成安装。
2. 若出现 SmartScreen 提示：点「更多信息」→「仍要运行」。

### Linux（Debian / Ubuntu）

```sh
sudo apt install ./diy-0.1.2-amd64.deb
```

### Linux（AppImage）

```sh
chmod +x diy-0.1.2-x86_64.AppImage
./diy-0.1.2-x86_64.AppImage
```

## 说明

- 安装包签名与自动更新元数据（`latest*.yml`）附带在同一次 Release 里。
- 首次启动会创建一个本地数据根，所有任务、会话与配置都保存在那里面。
