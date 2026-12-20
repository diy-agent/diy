---
desc: 知识库的读入口（diy2 facts）与写侧（直接改 md + writeIndex）
updated: 2026-12-20
---

## read

`diy2 facts brief <主题>` · `get <路径>#<小节>` · `find <词,...>` · `status` —— 真源 `.diy/knowledge/**/*.md`（项目库优先，`~/.diy2/knowledge` 兜底）；**只读投影**，不建索引、不引入 claim / evidence。实现：`pkgs.ts/core/kb/src/query.ts` + `apps/diy2/src/cli/facts.ts`。

## write

**没有 CLI 写入口**（旧 `diy kb` 随 `diy` 客户端删除）：直接编辑 `.diy/knowledge/<目录>/<文件>.md`，改完用 `@diy-agent/kb` 的 `writeIndex` 重生成 `INDEX.md`（`npx tsx -e "import {writeIndex} from './pkgs.ts/core/kb/src/index.ts'; writeIndex('.diy/knowledge','项目 diy')"`）。yaml 事实库（`diy facts submit` / `knowledge/facts/*.yaml`）已于 2026-11-19 退役，别再用。
