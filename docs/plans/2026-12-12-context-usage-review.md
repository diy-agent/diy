# 上下文使用的现状、缺陷与重新规划（2026-12-12）

> 状态：候选（数据来自 2026-12-12 lab 实例实测；结论指向的读端已可开工）

## 0. 一句话

**数据已经在（`content/` 正文仓存全文），但读端一半是坏的** ——
· 旧端点 `/api/traces/inspect` 只给 system 前 3984 B（真值 57902 B），且上下文树算不出；
· 新端点 `/api/traces/content`（##79）给了全文，但它把 `messages[0]` 的 system 当普通 message —— `system` 字段回空串，界面上「系统提示词」面板永远是空的（2026-12-12 实测）。
两者都已修：system 段识别兼容 `message:system`，并新增一轮概览端点 `/api/traces/turn`（分段 + 跨步 diff）。

## 1. 一条请求的实际构成（实测 `turn-mxk0tegz`，lab `/tmp/diy2-lab`）

| 段 | 字节 | 说明 |
|---|---|---|
| system | 57902 | 手写前缀（身份 / persona / 输出约定）+ `help:`（12.7 KB）+ `vars:`（全量树）+ AGENTS.md 链 |
| tools | 32825 | 20 个工具 |
| messages | 80 | 1 条（新会话第一步） |
| 合计 | 90807 | |

> 这轮是新会话首步，所以 `messages` 只有一条；第二步起会带 `vars:` 增量（含 `self`）。

## 2. 观测面清单：哪里能看到什么

| 面 | 入口 | 能看到 | 看不到 |
|---|---|---|---|
| **执行视图（trace）** | `TraceLedger` ← `/api/traces/recent`（span，内存环 4 KB/条） | 每请求三段字节、tools 名单、耗时 / token / 花费、`system_hash` | 正文（被 4 KB 预算裁掉；压过的键记在 `diy2.attrs.truncated`） |
| **执行视图详情** | `GET /api/traces/inspect?turn=<id>` → `inspectTurn()` | system **前 3984 B**、messages 全文、tools 名单、`deltas`（相对上一步） | system 全文；上下文树（`treeNote` 明说算不出）；`systemChunks` 为空 |
| trace 文件 | `log/trace/<day>.jsonl` | span 原始属性（`gen_ai.*` 受同一 4 KB 预算） | 同上 |
| **正文仓** | `content/blobs/<sha>.zst` + `content/requests/<day>.idx.jsonl`（##75，2026-12-12） | **全文不截断**：system / 每条消息 / tools 各一个内容寻址 blob；每请求一条 manifest（`segments: [{role, sha, bytes}]`） | **没有读端**（只有写，`recordContentRequest`） |
| 会话表 | `bot_messages`（u256） | 会话内容落表 | 不含请求的 system / tools 构成 |
| 会话文件 | ~~`sessions/<bot>.jsonl`~~ | 已退役（u256–u258，2026-12-12） | — |

## 3. 缺陷（都有实测证据）

- **D1 system 全文不可见（两层原因）** —— ①写侧 `llm-content.ts::fittedSystemOf()` 把 `gen_ai.system_instructions` 压到 4 KB；②读侧两个端点各缺一半：`inspectTurn()` 只读 trace 不读正文仓（3984 / 57902），`/api/traces/content` 读正文仓但只认 `role: system`、把真机的 `message:system` 当普通消息（`system: ""`）。
- **D2 上下文树算不出** —— `inspect` 返回 `treeNote`：「依赖这一轮当时的 transcript + 轮次号，日志文件已退役，上下文树待搬到 OTel 后恢复」。
- **D3 分节明细丢失** —— `systemChunks: []`；span 上只有 `diy2.request.system_chunks = 9`（一个数字），没有「每节 label / bytes / hash」。
- **D4 「这轮为什么这么大」只到三段粒度** —— 看不到 `help:` / `vars:` / 各 AGENTS 层各占多少（而这正是优化要动的对象）。
- **D5 跨步对比判据缺失** —— `deltas[i].system = "unknown"`：拿不到 system 的 sha 序列就没法说「上一步到这步 system 变没变」。
- **D6 高频单元在首步不可见** —— `self` 只走 user 增量，首步天然没有；视图里没有「本步没有 self」的标记，人容易以为坏了。

## 4. 重新规划：三件事（按性价比）

1. **读端接正文仓（零新存储）**：`content-store.ts` 已导出 `listSteps(home, turnId)` / `readManifest` / `readBlob` / `diffSegments` —— 把 `inspectTurn()` 改成「优先读 content 仓，trace 只做兜底」。一次改动同时修掉 D1 / D5（同 sha 即「没变」）。
2. **分节在写侧算好**：system 落 blob 时按 `help:` / `vars:` / AGENTS 各层切分，把 `[{label, bytes, sha}]` 写进 manifest（D3 / D4 的数据源；现在 `chunkCountOfSystem` 只数个数）。
3. **执行视图详情展示全文 + 分节 + 与上一步 diff**：UI 只要吃新字段，不加新概念（D1 / D2 的可见性）。

## 5. 要补的接口（可直接开工的粒度）

`GET /api/traces/content?turn=<turnId>[&seq=<n>]` →

```jsonc
{
  "source": "content",            // content | none —— 拿不到时明说，不静默给空
  "steps": [
    { "seq": 1, "at": "...", "model": "deepseek-v4.1-flash",
      "segments": [ { "role": "system", "sha": "...", "bytes": 57902,
                      "chunks": [ { "label": "help", "sha": "...", "bytes": 12709 },
                                  { "label": "vars", "sha": "...", "bytes": 442 } ] },
                    { "role": "message", "label": "user", "sha": "...", "bytes": 80 } ],
      "diffFromPrev": [ { "role": "message", "label": "user", "change": "added" } ] } ],
  "system": { "text": "<全文>", "bytes": 57902 }   // seq 指定时才带（按需点开）
}
```

已有的设施（`apps/diy2/server/content-store.ts`）全部现成：`listSteps` / `readManifest` / `readBlob` / `segmentsOfBody` / `diffSegments`。

**已实现（2026-12-12，分支 `74b-context-read`）**：
- `GET /api/traces/turn?turn=<id>[&seq=<n>]` → `apps/diy2/server/traces-content.ts::readTurnContent()`：一轮全部步、每步段与字节、system 的 `preamble / help / vars` 分节（不重不漏，字节之和 = system 正文）、与上一步的段级 diff。
- `/api/traces/content` 与它都兼容「system 在 `messages[0]`」（`systemTextOf()`）。
- 实测（`turn-mxk0tegz`，lab）：system 57902 B = preamble 127 + help 12911 + vars 44864 —— **vars 占 77%**，这就是「重新规划 context」要动的地方（`chain` 12 KB + `docs` 12.5 KB + `skills` 5.2 KB + `kb` 3.5 KB）。

## 6. 复跑（实测命令）

```bash
# 1) 找实例端口与数据根
cat <home>/app.port                  # lab：/tmp/diy2-lab/app.port
# 2) 某轮发了什么（现状：system 被截断）
curl -s "http://127.0.0.1:<port>/api/traces/inspect?turn=<turnId>" | jq '.requests[0].bytes, (.requests[0].system|length)'
# 3) 正文仓里其实有全文
head -1 <home>/content/requests/<day>.idx.jsonl | jq '{turnId, bytes, sha256}'
```
