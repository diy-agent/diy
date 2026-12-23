---
desc: 知识库的读法（vars.docs 挂载树 + fd / rg / read）与写侧（直接改 md + writeIndex）
updated: 2026-12-22
---

## read

知识库真源 = `.diy/knowledge/**/*.md`（项目库；设备库 `~/.diy2/knowledge` 要挂载才进上下文）。

- 索引：`vars.docs` 里挂载根目录 key（从家目录算的路径，如 `git/diy/diy/docs`）→ 相对路径 → `{ size, desc? }`（desc 只取 frontmatter，截 60 字；没写 desc 就不输出该字段）
- 列目录：`fd .diy/knowledge -e md`
- 搜：`rg <词> .diy/knowledge`
- 看正文：`read .diy/knowledge/<目录>/<文件>.md`

旧的 `diy2 facts brief|get|find|status` 已退役（2026-12-22 批 10）；挂载配置走 `diy2 docs list|add|remove`（真源 `.diy/mounts.yaml`，默认只挂项目 `docs`）。

## write

**没有 CLI 写入口**（旧 `diy kb` 随 `diy` 客户端删除）：直接编辑 `.diy/knowledge/<目录>/<文件>.md`，改完用 `@diy-agent/kb` 的 `writeIndex` 重生成 `INDEX.md`（`npx tsx -e "import {writeIndex} from './pkgs.ts/core/kb/src/index.ts'; writeIndex('.diy/knowledge','项目 diy')"`）。yaml 事实库（`diy facts submit` / `knowledge/facts/*.yaml`）已于 2026-11-19 退役，别再用。
