# 执行内容清理策略（#15，2026-12-17）

> 状态：候选（批 5 之后 / #15）
> 用户口径（2026-12-16 / 12-17）：
> · reasoning 保留到会话归档即清；只为提交给 LLM 历史消息时不破坏缓存，无保留价值且量大；
> · tool 调用保留到会话完成后 1 个月，清理 tool 行与 toolout 文件；
> · 策略可配置；
> · 归档 = **closed 或 无活动 N 天**（closed-or-idle）；
> · **当前会话（压缩前）不要清**—— 即使任务聊天已关闭，也可能被转回来继续沟通；当前 context 要保护（防御测试钉住）。

## 策略（可配置：`<home>/retention.json`）

```json
{
  "archiveIdleDays": 30,
  "toolKeepDays": 30,
  "sweepIntervalHours": 24
}
```

缺省值如上；缺文件 / 非法值回缺省。`resolveConfig` 读进 `config.retention`。

## 什么算「会话完成（归档）」

- `work_tasks.status = 'closed'` ⇒ 归档；完成时刻 = `closed_at`（缺列则退最后活动时刻）。
- 无活动 `archiveIdleDays` 天（`chat_entries` / `agent_session_messages` 最后 `at` 距今，任务/项目无记录时退 `updated_at` / `created_at`）⇒ 归档；完成时刻 = 最后活动时刻。
- 两者任一命中（closed-or-idle）。

## 清理什么

### reasoning（归档即清；当前会话永不清）

- 归档 chat 的 `chat_entries` 行：`type='reasoning'` 行删除（UI 时间线预览；不是模型上下文）。
- 会话上下文 `agent_session_messages`：**只剥退休历史** `retired_at IS NOT NULL` 行里的 `content` 数组中 `type='reasoning'` part（与顶层 `reasoning_content` 键）。
  - `retired_at IS NULL` 的**当前会话行永远不动**（即使任务 `closed`；即使已关闭 30 天+）—— 避免破坏 prompt 缓存 / 续聊重放对不上。防御测试：`pkgs.ts/agent/entity-runtime/tests/execution-retention.test.ts`。
  - 不递归对象内部（工具入参里恰好叫 `reasoning_content` 的键不会误删）。

### tool 调用（会话完成后保留 `toolKeepDays`）

- 到达 `完成时刻 + toolKeepDays` 后：
  - 删该 chat 的 `chat_entries` `type='tool'` 行；
  - 删盘上 `runs/tool/<每个日期>/<chatId>/` 目录；
  - 删历史 `<home>/toolout/*.txt` 中 mtime 超过同一保留期的文件（旧路径无房间归属，按时间）。
- 未到保留期 / 活跃会话的 tool 行与文件不动。

## 跑在哪

- `pkgs.ts/agent/entity-runtime/src/execution-retention.ts`：`pruneExecutionContent(db, { now, archiveIdleMs, toolKeepMs })`（DB，同步、幂等；返回 `toolPurgedChatIds` 等计数）。
- `apps/diy2/server/retention.ts`：`sweepExecutionRetention({ home, store, policy })` 做 DB + 盘上文件清理；`startRetentionSweep` 启动即跑一次 + 按 `sweepIntervalHours` 定时（timer unref）。
- 入口（`server/index.ts` / `server/dev.ts`）在 listen 后启动 sweep、关服/重启时停掉；**不在 `createDiy2App` 内自动跑**（避免测试装配时删掉夹具里的旧数据）。
