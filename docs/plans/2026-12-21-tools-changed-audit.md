# 「工具定义变了」触发自动压缩 5 连发：排查与诊断修复（u14，2026-12-21）

> 状态：候选（批 5 / u14）
> 出处：`docs/plans/2026-12-21-compaction-audit.md` §2.2 隐患 ③ —— 08:16–08:37 跨 4 个聊天 5 次
> 「自动（工具定义变了）」强制换段（keepTurns=0，整段历史清零）。

## 1. 结论（一句话）

**不是 `canonicalToolsOf` 非确定性**，是**一次部署真的换了工具定义**：08:15:46 重启加载了
12-20 06:40 之后累计合并的提交（#1146 / #1166 / #1171 / #1173 / #1174 / #1176 / #1179 … 都动过
工具定义），`toolsHash` 从旧值变成新值 `7161c201a550`；**每个活跃房间在部署后第一次被叫醒时各触发
一次「不可控换段」**（所以是跨多个房间、分散在 08:16–10:52，不是同一 bot 连发）。

## 2. 证据（只读查生产库 `~/.diy2` + app log）

| 事实 | 证据 |
|---|---|
| 08:15:46 一次重启（新构建） | `~/.diy2/log/app/2026-12-21.log` `SIGTERM → 关闭` 08:15:46.435 → boot 08:15:46.967；此前自 12-20 06:40 连续运行（期间无重启） |
| 新构建换了一堆提交 | `git log 12-20 06:40..12-21 08:15`：#1146 工具输出流 / #1166 工具包分层 / #1171 批状态派生 / #1173 批注 / #1174 chat.send / #1176 ledger 事件 / #1179 工具顺序规范化 … 多笔改到 `chat-tools` / `work-tools` 的描述或 schema |
| 各房间各触发一次（不是重发） | `agent_session_state.context_state.resets`：12-21 `tools-changed` 共 7 条（08:16×2 / 08:19 / 08:27 / 08:37 / 08:42 / 10:52），**每个 bot 只一条**；之后直到 16:05 再无 |
| 指纹是确定的、按工具集分桶 | 同型房间同一 hash（`7161c201a550` = 任务房；`bdd5949976b2` / `71a93a60de98` 等 = 别的房间类型），跨所有样本 bot、跨重启稳定；不同装配顺序 → `canonicalToolsOf` 排序后同一指纹（`entity-runtime/tests/tools.test.ts` 已钉） |
| 重启后第二种换段原因 | 11:17 那几次重启是 `help-changed`（help 段 schema 描述变了、tools 没变）—— 说明指纹比对本身没误报 |

## 3. 问题（为什么这事还是要修）

1. **归因黑盒**：换段记录 / 压缩结论卡只有 `tools-changed` 四个字（`detail`），事后分不清是
   代码非确定（bug）还是部署换了定义（正常）——本轮就是靠猜、翻 app log 才查清。
2. **多因被覆盖**：`syncTools` 无条件 `pendingResetKind.set(botId, {kind:'uncontrolled-change', detail:'tools-changed'})`
   —— 同一次重启里 `help-changed` / `strategy-changed` 先记的原因会被它覆盖掉（只剩最后写的那个）。
3. **代价问题（未改，交用户定）**：`tools-changed` 走 `keepTurns=0` 全清历史（设计注释：旧前缀已不命中，
   留轮次只是全价重发）。一次部署 = 所有活跃房间各清一次上下文 + 各走一轮自查 —— 这是既定取舍，
   改不改是产品决定（见 §5）。

## 4. 本轮修复（诊断，不动判据）

- `pkgs.ts/agent/agent/src/turn-engine.ts`：
  - 拆出 `toolFunctionOf()`（原 `toolDefsOf` 的取值口径，**逐字节不变** —— `toolsFingerprintOf` 的值不受影响，
    不制造新一轮「工具定义变了」）；
  - 新增 `toolsDigestOf(tools)`（工具名 → 该工具定义指纹）、`diffToolsDigest(prev, next)`（added / removed / changed）、
    `describeToolsDiff(diff)`（`新增 run_code；删了 job；改了 bash、history`）；
  - `TurnEngine.toolsDigest()` 暴露当前逐工具摘要。
- `pkgs.ts/agent/agent/src/session-journal.ts`：`PersistedContextState.toolsDigest`（随 `context_state` 落盘；
  只诊断，不参与判据）。
- `pkgs.ts/agent/entity-runtime/src/bot-runtime.ts`：
  - `knownToolsDigest` 随 `knownToolsHash` 存取（持久化恢复 / 首建 / `persistContextState`）；
  - `syncTools` 失配时：`detail = tools-changed（新增 X；改了 Y）`（没有上次摘要的老盘退回裸 `tools-changed`），
    `noteUncontrolledChange('工具定义变了（…）…')` 带上同一句 diff；
  - 已有 pending（help-changed / strategy-changed）时**不再覆盖**：`detail = 旧 + 新`（原因并列，不丢）。
- 测试：`entity-runtime/tests/tools.test.ts` 新增 `toolsDigestOf / diffToolsDigest / describeToolsDiff` 四条断言。

**合 main 前自审补的两处**：
- `TurnEngine.noteUncontrolledChange` 由 first-wins 改成「后续不同原因并列」（同一句判重）—— 之前
  `syncTools` 先记了 tools 那句，`applyPendingDrift` 的合并 detail 就会被默默丢掉；
  `tests/session.test.ts` 补一条用例锁住（重复调不重复拼）。
- `turn-engine.ts` 里被新函数挤掉位的注释归位（token 估算注释移到 `estimateToolsTokens` 上）。

## 5. 没做（待用户定）

- **`tools-changed` 的换段是否保留历史**：目前 `keepTurns=0`（全清 + 自查，省 token 但丢上下文）。
  备选：只换段（重建 system + cursor）不压 transcript（保留历史、下一轮全价一次）。改动就一行判据，
  但它是计费取舍 —— 等拍板。
- 把 `toolsDigest` 回填到已有 `context_state`（下次 `persistContextState` 自然写入，无需迁移）。

## 6. 验证

- `./sha.sh check all` → 0 违规（tsc / oxlint / 护栏）。
- `entity-runtime`：`tests/tools.test.ts` 16 passed；`tests/context-scenarios.test.ts` 13 passed；`tests/session.test.ts` 46 passed（含新用例）。
- `apps/diy2`：`tests/context-chaos.test.ts` 2 passed。
