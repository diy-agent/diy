---
desc: 工具治理与工具面预算：怎么量工具调用频次/失败率（./sha.sh tools-stats）、哪些能力走 api.* RPC、加/改工具前要守的预算与测试
updated: 2026-12-31
---

## 怎么量

- `./sha.sh tools-stats`（`scripts/tools-stats.mjs`，只读打开 `~/.diy/diy.db`）：近 N 天 + 全期对照的**调用数 / 失败数 / 失败率 / 失败原因分类**，窗口可 `--days` / `--top`，机器读 `--json`，分类函数自测 `--self-test`。
- 口径：失败 = `chat_entries.status='failed'`（工具级失败）；bash 的命令非零退出单列「命令非零退出」；只读直连活库，不用拷库。

## 工具面（2026-12-31 Work #327 起）

- **低频工具走 `api.*` RPC**（能力不丢，`run_code` 里 `apiHelp()` 可现查签名）：
  - `work_step_*`（7 个）→ `api.works.steps.{add,list,update,notify,receipt,complete,cancel}`
  - `flow_move` → `api.flows.{advance,skip,assess,reject}`（`{ id, actor }`；flow 模块已暂停）
  - `workitem_move` → `api.workItems.move({ id, workItemId, toWorkId })`
- **留着的是常用面**：`workitem_upsert/get/list/drop`、`journal`、`work_artifact`、`work_worker_write`、`bash` / `read` / `write` / `edit` / `run_code` / `ask` / `ask_cancel` / `post_message` / `job` / `skill` / `mount` / `mount_list` / `unmount` / `compress` / `read_image`。
- **预算机器判据**：`pkgs.ts/agent/entity-runtime/tests/tool-surface-budget.test.ts` —— 工具数 ≤ 23、全量 tools JSON ≤ 26KB、单工具描述 ≤ 1400 字符、参数描述 ≤ 60 字符。
  - 当前实测：22 工具 / ~23.1KB（不含提醒）/ ~24.8KB（含 C 档提醒）；治理前 31 工具 / 43.5KB。
- **加 / 改工具时**：① 先 `./sha.sh tools-stats` 看有没有人用；② 描述只写「必填 + 分工 + 1 个例子」，长解释写 `docs/tool-governance.md` 或本知识库；③ 动了 `workItems-remind.ts` 的提醒文案也会进出 `workitem_upsert` 描述（预算同一份）；④ 改完跑预算测试。

## 排查失败率

- 看分类占比（`./sha.sh tools-stats` 尾部）：入参-schema 校验（漏必填 / 类型错）、SQL/表列错（猜列名）、API/名字过时（`apiHelp()` 现查可避免）、edit 匹配失败（oldText 不逐字）、命令非零退出（命令本身失败，不是工具错）。
- 调研结论与遗留清单在 `docs/tool-governance.md`（含未做的分组 / 按需加载 schema 提案）。
