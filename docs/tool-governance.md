# 工具治理（Work #327 u1）

> 状态：定稿（2026-12-31）· 口径：工具调用失败率调研 → 精简低频工具（转 `api.*` RPC）→ 描述瘦身 → 文档更新。

## 一句话

**31 个工具的 tools 段（43.5KB）压到 22 个 / 24.8KB（含提醒文案）**：删掉 9 个低频工具（能力原样转 `api.*` RPC）、压缩全部工具描述与参数说明、把调研口径固化成可复跑的 `./sha.sh tools-stats`。

## 调研：怎么量、量到啥

```
./sha.sh tools-stats                 # 近 7 天窗口 + 全期对照
./sha.sh tools-stats --days 30 --top 20 --json
./sha.sh tools-stats --self-test     # 失败分类函数的正反例自测
```

- 数据源：只读打开 `~/.diy/diy.db`（不写库、不拷活库）的 `chat_entries`（`type='tool'` 一行一次调用：工具名 / status / error / exitCode）。
- 口径：**失败 = 工具级失败**（`status='failed'`）；失败率 = 失败 / 调用；失败原因按 error 文本特征归 11 类（`FAILURE_KINDS`）。
- `bash` 的非零退出（有错误输出时抛）**单列「命令非零退出」**——那是命令本身失败，不是模型用错工具。

### 关键数字（2027-01-01 快照）

全期：192,397 次调用 / 3,890 次失败（2%）；近 7 天：46,907 次 / 1,211 次（2.6%）。

| 工具 | 7 天调用 | 7 天失败 | 失败率 | 备注 |
| --- | ---: | ---: | ---: | --- |
| bash | 32,540 | 437 | 1.3% | 主力；历史入参错（漏 `description` / `cwd`）已压到描述首句 |
| run_code | 4,041 | 563 | 13.9% | 最高发的真问题：API 名字过时 / 参数名猜错（`no such column: uri` 等） |
| edit | 2,961 | 110 | 3.7% | oldText 不逐字 / 多命中 |
| read / write | 2,516 / 892 | 12 / 18 | 0.5% / 2% | — |
| journal | 704 | 13 | 1.8% | — |
| workitem_list / get | 51 / 66 | 6 / 3 | 11.8% / 4.5% | 多为 workId 缺失 / 入参错 |
| workitem_upsert | 316 | 8 | 2.5% | — |
| read_image | 63 | 9 | 14.3% | 外部视觉模型抖动（外部类） |
| work_step_list | 3 | 0 | — | 全期仅 3 次 |
| flow_move / workitem_move | 0 / 0 | — | — | 全期 0 次 |

失败原因分类（近 7 天，共 1,211 次）：**入参-schema 校验 33.4%** · 命令非零退出 24.5% · SQL/表列错 10% · 其他/无错误信息 9.4% · edit 匹配失败 8% · API/名字过时 5.9% · 权限/归属/租约 2.8% · 路径不存在 2.7% · 超时 1.5% · 入参-JSON 解析 1% · 外部 0.7%。

### 结论

1. 失败的大头是**入参不对**（schema 校验 + SQL 列错 + API 名字过时 ≈ 49%）：能被「描述里把必填与例子前置」「`apiHelp()` 现查签名」明显改善，而不是靠加工具。
2. **低频工具很扎眼**：`flow_move` / `workitem_move` 全期 0 次，`work_step_*` 7 个工具全期仅 3 次（还都是 `list`），而它们每轮随 schema 常驻（7 个 `work_step_*` ≈ 6KB）—— **删工具、能力走已有 RPC** 是最划算的一刀。
3. 常用工具（`workitem_*` / `journal` / `work_artifact` / `work_worker_write` / `bash` / `run_code` …）保留——删它们会把高频动作赶到 `run_code` 里，反而多一步。

## 改动

### 1) 低频工具 → `api.*` RPC（能力不丢）

| 删掉的工具 | 替代（`run_code` 里调） | 全期调用 |
| --- | --- | ---: |
| `work_step_{add,list,update,notify,receipt,complete,cancel}`（7 个） | `api.works.steps.{add,list,update,notify,receipt,complete,cancel}` | 3（仅 list） |
| `flow_move` | `api.flows.{advance,skip,assess,reject}`（`{ id, actor }`；flow 模块已暂停） | 0 |
| `workitem_move` | `api.workItems.move({ id, workItemId, toWorkId })` | 0 |

对应清理：`work-tools/src/{flow,steps}.ts` 删除、`buildWorkTools` 去掉 `steps` 选项、`WorkItemHost` 去掉 `catalog` / `workFlow` / `moveFlow` / `approvalMode` 端口、`bot-runtime` 去掉 steps / flow 注入、提醒文案里的 `flow_move` 改成 `api.flows.advance`。

**没删的**（在 PR 里标注请示过、本次保留）：`workitem_get` / `workitem_list` / `workitem_drop` / `work_artifact` / `journal` / `work_worker_write`——有真实调用，且 worker 房靠它们记账；`mount` / `unmount` / `mount_list` 很小且无 RPC 替代；`ask_cancel` 小且是提问闭环的一部分。

### 2) 描述瘦身

- 工具描述、参数描述都压到「必填 + 分工 + 1 个例子」；长解释归本文件与 `.diy/knowledge/`。
- 顺带压了提醒文案（`workItems-remind.ts` 的 `DECOMPOSE` / `LEDGER_SHAPE`——它挂在 `workitem_upsert` 描述里，每轮进 tools 段）。
- **机器判据**：`pkgs.ts/agent/entity-runtime/tests/tool-surface-budget.test.ts`——工具数 ≤ 23、全量 tools JSON ≤ 26KB、单工具描述 ≤ 1400 字符、任一参数描述 ≤ 60 字符；并确认 `work_step_*` / `flow_move` / `workitem_move` 不在工具面。
- 实测（不带 C 档提醒）：**31 工具 / 43,511B → 22 工具 / 23,095B**；带提醒：**24,818B**。

### 3) 调研口径可复跑

`scripts/tools-stats.mjs` + `./sha.sh tools-stats`（只读；`--days` / `--top` / `--db` / `--json` / `--self-test`）。改工具前后各跑一次，数字对得上。

## 已知遗留 / 下一步

- 更大的 P3 提案（工具分组、按需拉全 schema、低频工具只留一行签名）**未做**：属于协议面级改造，本次只做「删 + 转 + 压」。
- `api.*` 的 `apiHelp` 参数说明仍有旧措辞（如 `workItems.*` 的 `id` 写「任务房间 id」）——改它会影响 `apiHelp()` 文案与部分测试，单独一批做。
- `work_artifact` 的 `UNIQUE constraint failed` 失败（全期 5 次左右）未修：描述已写「attach 要传 workitem」，UNIQUE 的具体触发面待查。
- `ask` 的 schema 仍占 ~2.8KB（嵌套 options/fields 描述多），下一步可压到 ~1.5KB。
- 工具描述「≤100 字」目标在复杂工具（bash / run_code / workitem_upsert）上放宽到「保留必填与分工的短段」——硬压到 100 字会丢掉防漏必填的提示，改由预算测试守总账。
