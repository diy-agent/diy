---
title: 开源说明
description: diy 的许可证、仓库地址、贡献方式与本地构建
---

diy 以 **MIT 许可证**开源，源码托管在 GitHub：

<https://github.com/diy-agent/diy>

## 许可证

MIT License，Copyright (c) 2026 diy-agent。

你可以自由地使用、复制、修改、合并、发布、分发、再许可和销售本软件的副本，只需保留版权声明与许可声明。软件按「原样」提供，不附带任何明示或暗示的担保。完整条文见仓库根目录的 [`LICENSE`](https://github.com/diy-agent/diy/blob/main/LICENSE)。

## 参与贡献

- **报告问题 / 提需求**：在 [Issues](https://github.com/diy-agent/diy/issues) 描述复现步骤与期望行为。
- **提交改动**：Fork → 建分支 → 提交 → 开 Pull Request，PR 会跑一遍仓库检查（`./sha.sh check all`）。
- 改代码前先看仓库里的 `AGENTS.md` 与 `docs/standards/`（代码与 UI 规范）；`docs/` 下是设计文档与专题说明。

## 本地构建

需要 Node.js 24 与 [bun](https://bun.sh)（没有 bun 时会回落用 npm）。

```sh
git clone https://github.com/diy-agent/diy.git
cd diy

./sha.sh sync        # 安装依赖
./sha.sh dev         # 本地开发（vite HMR）
./sha.sh check all   # 提交前全量检查
./sha.sh test all    # 跑测试
./sha.sh build prod  # 构建生产产物
```

更多工具链细节见仓库的 [`docs/toolchain.md`](https://github.com/diy-agent/diy/blob/main/docs/toolchain.md)。
