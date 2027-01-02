# 时间口径规范（time-caliber）

> 主题：**「时间」在落盘 / 代码 / 界面三处只有一种说法：本地时区 + 偏移**（规则原文 `rule/rule#datetime`）。
> 总纲见 [`README.md`](./README.md)。
> 这一组规范防同一类事故：同一张表里两行时间差 8 小时、凌晨 0~8 点的日期写进昨天、
> 有 span 落进 `1970-01-01.jsonl` 又被按天清理删掉 —— 看的人都以为数据坏了，其实是口径混用。

## time-caliber：记录类时间一律本地时区 + 偏移

**判据**：`pkgs.ts/` 与 `apps/` 的生产源码（不含 tests）出现 `Date#toISOString()` 即违反 ——
它恒 UTC、串里没有偏移，人读要心算时区、跨机器也说不清是哪的时间。
调用 `@diy-agent/time` 包（`pkgs.ts/common/time`）即可：

| 用途 | 用 | 别用 |
|---|---|---|
| 记录 / 日志 / 事件的时间戳 | `localISOString(d)` → `2026-10-31T11:29:25.403+0800` | `toISOString()`（UTC Z） |
| 按天分桶 / 日期键 | `localDateKey(d)` → `2026-10-31` | `toISOString().slice(0, 10)`（UTC 日期，东八区 0~8 点差一天） |
| 比两个 ISO 串先后 | `compareInstant(a, b)` / `Date.parse` | `a < b` / `a.localeCompare(b)`（不同偏移时字典序 ≠ 时间序） |
| 当前偏移 | `localOffset(d)` → `+0800` | 手拼 `getTimezoneOffset()`（容易反号） |

**例外**（逃生口，逐行声明）：确实**必须 UTC** 的字段（跨机器排序、semver 构建戳…）——
字段名带 `utc` 后缀 + 注释写明原因，该行写 `// time-caliber-ok: <非空理由>`。

**数据库**：所有时间列统一**整数 epoch 毫秒**（SQLite `INTEGER`，如 `agent_session_messages.at`、
`chat_entries.at`、`agent_turn_requests.at`）—— 它是绝对时刻、不是 UTC 串；读出显示按当前本地时区
换算、按天分桶用 `localDateKey`、范围查询直接比整数。**不要**在库里写本地时间串或 ISO 串
（混两种偏移就没法比较）。

**用户时区口径（2026-12-21 用户裁）**：个人软件就用**用户本地时区**，不搞 UTC：
- **落盘记录（log / trace / journal / json）**：写入时就按**当时**的用户时区拼上偏移
  （`localISOString()`）—— 用户改了时区，**新写入**用新偏移，**老记录保留原偏移**、不迁移；
- **显示 / 查询**：一律按**时刻**换算（`Date.parse` / `compareInstant`；别拿两个不同偏移的串比字典序），
  按天/按段时间范围用 `localDateKey` 或把边界转成 epoch 毫秒再比；
- 唯一保留 UTC 的地方：`buildStampOf`（semver 预发布号）与 deepseek 峰谷表（官方就是 UTC），
  行内 `// time-caliber-ok:` 声明。

**为什么**（2026-12-21 现场，同日两处）：
- 执行表 `TraceLedger` 的「模型请求 / 工具」行是 `new Date(x).toISOString()`（UTC），
  span 行是 trace 文件里的 `+0800` 本地串；显示时都按 `slice(11,19)` 取时间 ⇒ **同一张表差 8 小时**。
- 慢查询 span 的 `startTime` 传的是 `performance.now()` 的**单调数**；`FileSpanExporter`
  拿它当墙钟换算 ⇒ `at` 变成 1970、文件名 `log/trace/1970-01-01.jsonl`，
  下一次跨天按天清理把它当过期日志删掉（那几条慢查询 span 就此消失）。

**正例**：
```ts
import { localISOString, localDateKey, compareInstant } from '@diy-agent/time';
record.at = localISOString(new Date(ms));          // 落盘记录
item.date = localDateKey(new Date(ms));            // 按天分桶
rows.sort((a, b) => compareInstant(a.at, b.at));   // 排序
```

**反例**：
```ts
record.at = new Date(ms).toISOString();            // ✗ UTC，表里跟 +0800 混着差 8 小时
item.date = new Date(ms).toISOString().slice(0, 10); // ✗ UTC 日期（凌晨差一天）
rows.sort((a, b) => a.at.localeCompare(b.at));     // ✗ 不同偏移时字典序不等于时间序
span startTime = performance.now() 的值 做起算点        // ✗ 单调数不是墙钟（落盘成 1970）
```

**怎么查**：`./sha.sh standards time-caliber`（`--list` 只列违规、`--self-test` 判据自检，透传即可；
已挂 `./sha.sh check` 护栏区）。文档 / 知识库与数据库列的口径自查：
`rg -n 'toISOString|UTC' docs .diy/knowledge`（`~/.diy/knowledge` 的 `rule/rule.md#datetime` 是原文）。
